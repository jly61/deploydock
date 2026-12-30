import { Agent } from 'node:http';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { db, schema, append, session } from './db.js';
import { config, check } from './model.js';
import { ProxyControl } from './proxy.js';
import { Client, http } from './client.js';
import { probe, probeSummary, errorEvidence, type Probe } from './probe.js';

const pool = db();
const timeline: {
  event: string;
  at: string;
  revision: number;
  status?: number;
}[] = [];
const control = new ProxyControl(pool, (e) => timeline.push(e));
let revision = 0;
const result: Record<string, unknown> = {
  startedAt: new Date().toISOString(),
  status: 'FAIL',
  timeline,
};
const cells: Record<string, unknown>[] = [];
result['cells'] = cells;
const digest = (rows: { seq: number; text: string }[]) =>
  createHash('sha256')
    .update(rows.map((x) => JSON.stringify([x.seq, x.text]) + '\n').join(''))
    .digest('hex');
async function cell(switching: boolean, reuse: boolean, concurrency: number) {
  const id = `${switching ? 'switch' : 'baseline'}-${reuse ? 'reuse' : 'new'}-${concurrency}`;
  const rows: (Probe & { client: number; request: number })[] = [];
  const report: Record<string, unknown> = {
    id,
    switching,
    expectedSwitches: switching ? 20 : 0,
    reuse,
    concurrency,
    startedAt: new Date().toISOString(),
    probes: rows,
    status: 'FAIL',
  };
  cells.push(report);
  const agents = Array.from({ length: concurrency }, () =>
    reuse
      ? new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 })
      : (false as const),
  );
  await pool.query('INSERT INTO jobs(id) VALUES($1)', [id]);
  const token = await session(pool, [id]);
  const streams: Client[] = [];
  let streaming = new Client('caddy', id, token);
  streams.push(streaming);
  let running = true;
  let switchingDone = false;
  const events: typeof streaming.events = [];
  const reconnects: { at: string; cursor: number; reason: string }[] = [];
  let written = 0;
  const backgroundErrors: unknown[] = [];
  const observe = (task: Promise<void>) =>
    task.catch((error) => {
      backgroundErrors.push(error);
      running = false;
    });
  let writer: Promise<void> = Promise.resolve();
  let receiver: Promise<void> = Promise.resolve();
  try {
    await streaming.open();
    check(streaming.status === 200, 'SSE_OPEN');
    writer = observe(
      (async () => {
        while (running) {
          await append(pool, id, [`reload-line-${++written}`]);
          await sleep(20);
        }
      })(),
    );
    receiver = observe(
      (async () => {
        while (running) {
          if (streaming.ended) {
            events.push(...streaming.events);
            const cursor = events.at(-1)?.seq ?? 0;
            reconnects.push({
              at: new Date().toISOString(),
              cursor,
              reason: 'observed stream termination',
            });
            check(reconnects.length <= 50, 'RECONNECT_LIMIT');
            streaming = new Client('caddy', id, token, String(cursor));
            streams.push(streaming);
            // Reconnection is explicit SSE recovery, never an HTTP B-probe retry.
            await streaming.open();
            check(streaming.status === 200, 'SSE_RECONNECT');
          }
          await sleep(5);
        }
      })(),
    );
    const switchingTask = (async () => {
      try {
        for (let i = 0; i < 20; i++) {
          await sleep(100);
          if (switching) {
            revision = await control.apply(
              revision,
              revision % 2 === 0 ? 'a2' : 'a1',
            );
            check(
              (await http('caddy', 'a.test')).text ===
                `A:${revision % 2 === 1 ? 'a2' : 'a1'}`,
              'A_NOT_SWITCHED',
            );
          }
        }
      } finally {
        switchingDone = true;
      }
    })();
    const sampling = agents.map(async (agent, client) => {
      let request = 0;
      const start = performance.now();
      while (!switchingDone || request < 500 / concurrency) {
        check(
          request < 3000 && performance.now() - start < 60000,
          'PROBE_STOP_THRESHOLD',
        );
        rows.push({
          ...(await probe('caddy', agent)),
          client,
          request: ++request,
        });
        await sleep(10);
      }
    });
    const tasks = await Promise.allSettled([switchingTask, ...sampling]);
    for (const task of tasks) if (task.status === 'rejected') throw task.reason;
    running = false;
    await Promise.all([writer, receiver]);
    if (backgroundErrors.length) throw backgroundErrors[0];
    // A final termination can occur at the boundary; record it and resume explicitly.
    if (streaming.ended) {
      events.push(...streaming.events);
      const cursor = events.at(-1)?.seq ?? 0;
      reconnects.push({
        at: new Date().toISOString(),
        cursor,
        reason: 'final drain after termination',
      });
      streaming = new Client('caddy', id, token, String(cursor));
      streams.push(streaming);
      await streaming.open();
      check(streaming.status === 200, 'SSE_FINAL_OPEN');
    }
    await streaming.count(written - events.length);
    events.push(...streaming.events);
    const persisted = (
      await pool.query<{ seq: number; text: string }>(
        'SELECT seq,text FROM events WHERE job=$1 ORDER BY seq',
        [id],
      )
    ).rows;
    report['sse'] = {
      written,
      received: events.length,
      reconnects,
      streams: streams.map((s) => ({
        lifecycle: s.lifecycle,
        received: s.events.length,
        first: s.events[0]?.seq,
        last: s.events.at(-1)?.seq,
      })),
      persistedSha256: digest(persisted),
      receivedSha256: digest(events),
      observedDisconnects: reconnects.length,
      complete: digest(persisted) === digest(events),
      duplicates: events.length - new Set(events.map((x) => x.seq)).size,
    };
    check(
      events.length === persisted.length &&
        digest(events) === digest(persisted),
      'SSE_INTEGRITY',
    );
    check(rows.length >= 500, 'INSUFFICIENT_REQUESTS');
    check(probeSummary(rows).wrongRoute === 0, 'WRONG_ROUTE');
    report['status'] = 'PASS'; // Experiment completion, not a zero-failure assertion.
  } finally {
    running = false;
    await Promise.allSettled([writer, receiver]);
    report['summary'] = probeSummary(rows);
    report['firstAttemptAvailability'] = probeSummary(rows).failures
      ? 'FAIL'
      : 'PASS';
    report['finishedAt'] = new Date().toISOString();
    for (const s of streams) s.close();
    for (const a of agents) if (a) a.destroy();
  }
}
try {
  await pool.query(schema);
  await pool.query(
    'INSERT INTO proxy_state(id,revision,config) VALUES(1,0,$1)',
    [config(0)],
  );
  await control.reconcile();
  for (const concurrency of [1, 4])
    for (const reuse of [true, false]) {
      await cell(false, reuse, concurrency);
      await cell(true, reuse, concurrency);
    }
  result['finalRevision'] = revision;
  check(revision === 80, 'SWITCH_COUNT');
  result['status'] = 'PASS';
} catch (error) {
  result['error'] = errorEvidence(error);
  process.exitCode = 1;
} finally {
  await pool.end();
  result['finishedAt'] = new Date().toISOString();
  await writeFile(
    '/evidence/reload.json',
    JSON.stringify(result, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' },
  );
  console.log(
    JSON.stringify({
      status: result['status'],
      cells: cells.map((x) => ({ id: x['id'], summary: x['summary'] })),
      error: result['error'],
    }),
  );
}
