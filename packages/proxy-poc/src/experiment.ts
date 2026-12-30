import { createHash } from 'node:crypto';
import { writeFile, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { AuthStore } from '@deploydock/auth-poc/store';
import { check, config, hash, summary } from './model.js';
import { db, schema, append, session } from './db.js';
import { admin, validate, ProxyControl } from './proxy.js';
import { probe, probeSummary, type Probe } from './probe.js';
import { globalAgent } from 'node:http';
import { Client, http, until } from './client.js';
const pool = db();
const result: Record<string, unknown> = {
  startedAt: new Date().toISOString(),
  status: 'FAIL',
  phase: process.argv[2],
};
const phase = process.argv[2];
const clients: Client[] = [];
const backgroundCleanup: (() => Promise<void>)[] = [];
async function client(
  host: string,
  job: string,
  token: string,
  after = '0',
  paused = false,
) {
  const c = new Client(host, job, token, after, paused);
  clients.push(c);
  await c.open();
  return c;
}
async function rejection(fn: () => Promise<unknown>, expected?: string) {
  let error: unknown;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  check(
    error instanceof Error && (!expected || error.message === expected),
    'EXPECTED_REJECTION_MISSING',
  );
}
function eventDigest(events: { seq: number; text: string }[]) {
  const digest = createHash('sha256');
  for (const event of events)
    digest.update(JSON.stringify([event.seq, event.text]) + '\n');
  return digest.digest('hex');
}
async function persistedDigest(job: string) {
  const digest = createHash('sha256');
  let seq = 0;
  while (true) {
    const rows = (
      await pool.query<{ seq: number; text: string }>(
        'SELECT seq,text FROM events WHERE job=$1 AND seq>$2 ORDER BY seq LIMIT 128',
        [job, seq],
      )
    ).rows;
    if (!rows.length) break;
    for (const row of rows) {
      digest.update(JSON.stringify([row.seq, row.text]) + '\n');
      seq = row.seq;
    }
  }
  return digest.digest('hex');
}
async function routing() {
  await pool.query(schema);
  await pool.query(
    'INSERT INTO proxy_state(id,revision,config) VALUES(1,0,$1)',
    [config(0)],
  );
  const timeline: {
    event: string;
    at: string;
    revision: number;
    status?: number;
  }[] = [];
  result['configurationTimeline'] = timeline;
  const control = new ProxyControl(pool, (e) => timeline.push(e));
  await control.reconcile();
  check((await http('caddy', 'a.test')).text === 'A:a1', 'ROUTE_A');
  check((await http('caddy', 'b.test')).text === 'B', 'ROUTE_B');
  check((await http('caddy', 'unknown.test')).status === 421, 'UNKNOWN_HOST');
  const socket = await stat('/admin/caddy.sock');
  check(
    socket.isSocket() &&
      socket.uid === 1000 &&
      socket.gid === 1000 &&
      (socket.mode & 0o777) === 0o660,
    'SOCKET_PERMISSIONS',
  );
  result['socket'] = {
    uid: socket.uid,
    gid: socket.gid,
    mode: (socket.mode & 0o777).toString(8),
    authorizedGet: (await admin('GET', '/config/')).status,
  };
  await rejection(() => validate({ apps: { nonexistent_module: {} } }));
  check(
    hash((await admin('GET', '/config/')).body) === hash(config(0)),
    'INVALID_CONFIG_CHANGED',
  );
  let probing = true;
  const probes: Probe[] = [];
  const probingTask = (async () => {
    while (probing) {
      probes.push(await probe('caddy', globalAgent));
      await sleep(5);
    }
  })();
  const concurrent = await Promise.allSettled([
    control.apply(0, 'a2'),
    new ProxyControl(pool).apply(0, 'a2'),
  ]);
  await until(() => probes.length >= 50);
  probing = false;
  await probingTask;
  check(
    concurrent.filter((x) => x.status === 'fulfilled').length === 1,
    'CAS_WINNERS',
  );
  check(
    concurrent.some(
      (x) =>
        x.status === 'rejected' &&
        x.reason instanceof Error &&
        x.reason.message === 'REVISION_CONFLICT',
    ),
    'CAS_CONFLICT',
  );
  result['bProbeEvidence'] = probes;
  check(probeSummary(probes).wrongRoute === 0, 'B_ROUTE_MISROUTED');
  check((await http('caddy', 'b.test')).text === 'B', 'B_ROUTE_NOT_RECOVERED');
  check((await http('caddy', 'a.test')).text === 'A:a2', 'A_NOT_SWITCHED');
  result['routing'] = {
    initialA: 'A:a1',
    initialB: 'B',
    unknownHost: 421,
    concurrentWinners: 1,
    staleRejected: 1,
    bProbeSamples: probes.length,
    bInterruptions: probeSummary(probes).failures,
    bStatistics: probeSummary(probes),
  };
  await rejection(() => control.apply(1, 'a1', 'load'), 'LOAD_FAILED');
  check(
    hash((await admin('GET', '/config/')).body) === hash(config(1, 'a2')),
    'LAST_GOOD_LOST',
  );
  check((await control.reconcile()) === 'ConfirmedLastGood', 'LOAD_RECOVERY');
  await rejection(
    () => control.apply(1, 'a1', 'writeback'),
    'INJECTED_WRITEBACK_INTERRUPTION',
  );
  const state = (await pool.query('SELECT revision,status FROM proxy_state'))
    .rows[0];
  result['faultsBeforeRestart'] = {
    invalidCandidateRejected: true,
    loadFailurePreservedLastGood: true,
    loadedActualHash: hash((await admin('GET', '/config/')).body),
    database: state,
    expectedRecovery: 'revision 2 from durable pending',
  };
  check(
    state.revision === 1 && state.status === 'ReconciliationRequired',
    'INTENT_MISSING',
  );
  await rejection(() => control.apply(1, 'a2'), 'RECONCILIATION_REQUIRED');
}
async function streaming() {
  const control = new ProxyControl(pool);
  check((await control.reconcile()) === 'RecoveredApplied', 'RESTART_RECOVERY');
  check(
    (await control.reconcile()) === 'ConfirmedLastGood',
    'RECONCILE_NOT_IDEMPOTENT',
  );
  const actual = await admin('GET', '/config/');
  check(hash(actual.body) === hash(config(2, 'a1')), 'RESUMED_CONFIG');
  // Out-of-band drift is an explicit fault. Reconciliation reads but must not overwrite it.
  await admin('POST', '/load', config(77));
  await rejection(() => control.reconcile(), 'ACTUAL_UNKNOWN');
  await rejection(() => control.apply(2, 'a2'), 'RECONCILIATION_REQUIRED');
  check(
    hash((await admin('GET', '/config/')).body) === hash(config(77)),
    'BLIND_OVERWRITE',
  );
  await admin('POST', '/load', config(2, 'a1')); // harness-only repair of its own injected drift
  await control.reconcile();
  result['recovery'] = {
    restartRecoveredRevision: 2,
    repeatIdempotent: true,
    unknownActualBlocked: true,
    blindOverwrite: false,
  };
  for (const job of ['normal', 'order', 'gap', 'burst', 'private'])
    await pool.query('INSERT INTO jobs(id) VALUES($1)', [job]);
  const token = await session(pool, ['normal', 'order', 'gap', 'burst']);
  check(
    (await http('caddy', 'manage.test', '/jobs/normal/stream')).status === 401,
    'UNAUTHENTICATED',
  );
  check(
    (await http('caddy', 'manage.test', '/jobs/private/stream', token))
      .status === 403,
    'CROSS_TASK',
  );
  const invalid = await client('caddy', 'normal', token, 'other:1');
  check(invalid.status === 400, 'INVALID_CURSOR');
  const future = await client('caddy', 'normal', token, '9999');
  check(future.status === 400, 'FUTURE_CURSOR');
  const ordered = await client('caddy', 'order', token);
  const slowTx = append(pool, 'order', ['first-lock-holder'], 200);
  await sleep(30);
  const fastTx = append(pool, 'order', ['later-start-fast']);
  await Promise.all([slowTx, fastTx]);
  await rejection(
    () => append(pool, 'order', ['rolled-back'], 0, true),
    'INJECTED_ROLLBACK',
  );
  await append(pool, 'order', ['token=synthetic-marker secret=other-marker']);
  await ordered.count(3);
  check(
    ordered.events.map((x) => x.seq).join() === '1,2,3' &&
      ordered.events[0]?.text === 'first-lock-holder' &&
      ordered.events[2]?.text === '[REDACTED] [REDACTED]',
    'COMMIT_ORDER',
  );
  ordered.close();
  result['ordering'] = {
    heldTransactionMs: 200,
    laterWriterBlocked: true,
    seq: [1, 2, 3],
    rollbackNoHole: true,
    persistedRedaction: true,
  };
  const direct = await client('stream', 'normal', token);
  let proxied = await client('caddy', 'normal', token);
  const received: typeof proxied.events = [];
  const commitTimes = new Map<number, number>();
  const start = performance.now();
  let writerElapsedMs = 0;
  const writer = (async () => {
    for (let i = 0; i < 100; i++) {
      const row = await append(
        pool,
        'normal',
        Array.from({ length: 10 }, (_, k) => `line-${i}-${k}`),
      );
      for (let seq = row.end - 9; seq <= row.end; seq++)
        commitTimes.set(seq, row.committedMs);
      await sleep(100);
    }
    writerElapsedMs = performance.now() - start;
  })();
  await proxied.count(120);
  received.push(...proxied.events);
  proxied.close();
  await sleep(350);
  proxied = await client(
    'caddy',
    'normal',
    token,
    String(received.at(-1)?.seq),
  );
  await writer;
  await direct.count(1000);
  await proxied.count(1000 - received.length);
  received.push(...proxied.events);
  const committed = (
    await pool.query<{ seq: number }>(
      "SELECT seq FROM events WHERE job='normal' ORDER BY seq",
    )
  ).rows.map((x) => x.seq);
  check(
    received.map((x) => x.seq).join() === committed.join() &&
      direct.events.map((x) => x.seq).join() === committed.join(),
    'LOG_SEQUENCE_MISMATCH',
  );
  await sleep(300);
  check(proxied.heartbeats > 0 && direct.heartbeats > 0, 'HEARTBEAT');
  const latency = (events: typeof received) =>
    summary(events.map((x) => x.receivedMs - x.written_ms));
  const normalDigest = await persistedDigest('normal');
  check(
    eventDigest(received) === normalDigest &&
      eventDigest(direct.events) === normalDigest,
    'NORMAL_CONTENT_MISMATCH',
  );
  result['normal'] = {
    persistedContentSha256: normalDigest,
    proxyContentSha256: eventDigest(received),
    directContentSha256: eventDigest(direct.events),
    writerElapsedMs,
    measuredWriteRate: 1000 / (writerElapsedMs / 1000),
    events: 1000,
    payload: 'short lines',
    concurrentStreams: 2,
    batch: 10,
    delayBetweenBatchesMs: 100,
    measuredEventsPerSecond: 1000 / ((performance.now() - start) / 1000),
    writeStartToReceiveMs: {
      direct: latency(direct.events),
      proxyWithReconnect: latency(received),
    },
    commitAckToReceiveMs: {
      direct: summary(
        direct.events.map(
          (x) => x.receivedMs - (commitTimes.get(x.seq) ?? x.written_ms),
        ),
      ),
      proxy: summary(
        received.map(
          (x) => x.receivedMs - (commitTimes.get(x.seq) ?? x.written_ms),
        ),
      ),
    },
    missing: 0,
    duplicates: 0,
    ordered: true,
    disconnectedWhileWriterContinuedMs: 350,
    heartbeats: proxied.heartbeats,
  };
  check(
    received.every((x) => x.receivedMs - x.written_ms < 3000),
    'N04_SAMPLE_LIMIT',
  );
  direct.close();
  proxied.close();
  const admission: number[] = [];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let i = 0; i < 25; i++) {
        const r = await http('caddy', 'manage.test', '/admit', token, 'POST');
        check(r.status === 202, 'ADMISSION');
        admission.push(r.ms);
      }
    }),
  );
  result['admissionProxyOnly'] = {
    concurrency: 4,
    ms: summary(admission),
    actualDeploymentApi: 'NOT RUN',
  };
  await append(
    pool,
    'gap',
    Array.from({ length: 10 }, (_, i) => `g${i}`),
  );
  await pool.query(
    "BEGIN; DELETE FROM events WHERE job='gap' AND seq<6; UPDATE jobs SET oldest=6 WHERE id='gap'; COMMIT",
  );
  const gap = await client('caddy', 'gap', token, '2');
  await until(() => gap.ended);
  check(gap.gaps.length === 1 && gap.events.length === 0, 'GAP_MISSING');
  const resume = await client('caddy', 'gap', token, '5');
  await resume.count(5);
  check(resume.events[0]?.seq === 6, 'GAP_RESUME');
  resume.close();
  result['retention'] = {
    status: 'PASS',
    gap: gap.gaps[0],
    resumedSeq: [6, 7, 8, 9, 10],
  };
  const expiring = await session(pool, ['normal'], 800);
  const expiry = await client('caddy', 'normal', expiring, '1000');
  const expiresStart = Date.now();
  let authOutput = true;
  const authWriter = (async () => {
    while (authOutput) {
      await append(pool, 'normal', ['session-live-output']);
      await sleep(25);
    }
  })();
  backgroundCleanup.push(async () => {
    authOutput = false;
    await authWriter;
  });
  await until(() => expiry.ended, 3000);
  const expiryCount = expiry.events.length;
  check(expiryCount > 0, 'EXPIRY_NO_LIVE_OUTPUT');
  check(
    (await http('caddy', 'manage.test', '/jobs/normal/stream', expiring))
      .status === 401,
    'EXPIRY_RECONNECT',
  );
  const latest = (
    await pool.query<{ next_seq: number }>(
      "SELECT next_seq FROM jobs WHERE id='normal'",
    )
  ).rows[0]?.next_seq;
  const revoked = await session(pool, ['normal']);
  const rev = await client('caddy', 'normal', revoked, String(latest));
  await rev.count(2);
  const revokedStart = Date.now();
  await new AuthStore(pool).revoke(revoked);
  await until(() => rev.ended, 3000);
  const revokeCount = rev.events.length;
  await sleep(150);
  authOutput = false;
  await authWriter;
  check(
    expiry.events.length === expiryCount && rev.events.length === revokeCount,
    'PUSH_AFTER_SESSION_CLOSE',
  );
  check(
    (await http('caddy', 'manage.test', '/jobs/normal/stream', revoked))
      .status === 401,
    'REVOKE_RECONNECT',
  );
  result['session'] = {
    unauthenticated: 401,
    unauthorizedTask: 403,
    illegalCursor: 400,
    futureCursor: 400,
    expiryFromOpenMs: expiry.closedAt - expiresStart,
    revokeFromRequestMs: rev.closedAt - revokedStart,
    reconnectAfterBoth: 401,
    liveEventsBeforeExpiry: expiryCount,
    liveEventsBeforeRevoke: revokeCount,
    eventsAfterClosedWhileWriterContinued: 0,
  };
  const slowDirect = await client('stream', 'burst', token, '0', true);
  const slowProxy = await client('caddy', 'burst', token, '0', true);
  const normalBurst = await client('caddy', 'burst', token);
  const burstStart = performance.now();
  for (let i = 0; i < 1000; i++) {
    await append(
      pool,
      'burst',
      Array.from({ length: 8 }, (_, k) => `${i}-${k}:` + 'x'.repeat(3900)),
    );
    if (i % 50 === 0) {
      const m = JSON.parse(
        (await http('stream', 'manage.test', '/metrics')).text,
      );
      check(m.rss < 256 * 1024 * 1024, 'MEMORY_STOP_THRESHOLD');
      check(performance.now() - burstStart < 60000, 'LOAD_DURATION_STOP');
    }
  }
  const burstWriterMs = performance.now() - burstStart;
  await normalBurst.count(8000, 30000);
  await until(
    async () =>
      JSON.parse((await http('stream', 'manage.test', '/metrics')).text)
        .slowClosed >= 2,
    15000,
  );
  const peak = JSON.parse(
    (await http('stream', 'manage.test', '/metrics')).text,
  );
  slowDirect.close();
  slowProxy.close();
  normalBurst.close();
  // Both stopped readers consumed no complete event. Replay from their true cursor 0.
  const replay = await client('caddy', 'burst', token, '0');
  await replay.count(8000, 30000);
  check(
    replay.events.every((x, i) => x.seq === i + 1) &&
      replay.events.length === 8000,
    'BURST_RESUME',
  );
  replay.close();
  check(
    normalBurst.events.every((x, i) => x.seq === i + 1),
    'BURST_INTEGRITY',
  );
  check(
    peak.peakWritable <= 65536 && peak.peakBatchBytes < 65536,
    'BUFFER_BOUND',
  );
  const burstDigest = await persistedDigest('burst');
  check(
    eventDigest(normalBurst.events) === burstDigest &&
      eventDigest(replay.events) === burstDigest,
    'BURST_CONTENT_MISMATCH',
  );
  result['burst'] = {
    persistedContentSha256: burstDigest,
    normalContentSha256: eventDigest(normalBurst.events),
    replayContentSha256: eventDigest(replay.events),
    writerElapsedMs: burstWriterMs,
    measuredWriteRate: 8000 / (burstWriterMs / 1000),
    events: 8000,
    payloadBytesApprox: 3906,
    concurrentStreams: 3,
    stoppedReaders: 2,
    measuredEventsPerSecond: 8000 / ((performance.now() - burstStart) / 1000),
    normalClientLatencyMs: latency(normalBurst.events),
    metrics: peak,
    resumeFrom: 0,
    replayed: 8000,
    missing: 0,
    duplicates: 0,
  };
  await until(
    async () =>
      JSON.parse((await http('stream', 'manage.test', '/metrics')).text)
        .active === 0,
  );
  result['released'] = JSON.parse(
    (await http('stream', 'manage.test', '/metrics')).text,
  );
  result['postgres'] = (
    await pool.query(
      "SELECT pg_table_size('events')::text AS table_bytes, pg_indexes_size('events')::text AS index_bytes, pg_total_relation_size('events')::text AS total_bytes, (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database()) AS connections",
    )
  ).rows[0];
  check(
    (
      await pool.query(
        "SELECT count(*)::int AS count FROM events WHERE text LIKE '%synthetic-marker%' OR text LIKE '%other-marker%'",
      )
    ).rows[0]?.count === 0,
    'PERSISTED_SECRET',
  );
}
try {
  if (phase === 'routing') await routing();
  else {
    check(phase === 'streaming', 'PHASE');
    await streaming();
  }
  result['status'] = 'PASS';
} catch (error) {
  result['failure'] =
    error instanceof Error
      ? error.message.replace(/[^A-Z0-9_]/g, '').slice(0, 100)
      : 'UNKNOWN';
  process.exitCode = 1;
} finally {
  for (const c of clients) c.close();
  for (const stop of backgroundCleanup) await stop();
  await pool.end();
  result['finishedAt'] = new Date().toISOString();
  await writeFile(
    `/evidence/${phase}.json`,
    JSON.stringify(result, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' },
  );
  console.log(JSON.stringify(result));
}
