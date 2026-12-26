import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync, openSync, closeSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig, connection } from './config.js';
import {
  orm,
  pool,
  verifyDatabase,
  createJob,
  claim,
  heartbeat,
  progress,
  intent,
  succeed,
  reconcileExpired,
} from './database.js';
import { queue, queueName } from './queue.js';
import { attempts } from './simulator.js';
import { launch, resume } from './processes.js';

async function main() {
  const config = loadConfig();
  const evidence: Record<string, unknown> = {
    runId: config.runId,
    startedAt: new Date().toISOString(),
    checks: {},
    status: 'FAIL',
  };
  const checks: Record<string, unknown> = {};
  evidence.checks = checks;
  const save = () =>
    writeFileSync(
      `${config.root}/evidence.json`,
      JSON.stringify(evidence, null, 2) + '\n',
      { mode: 0o600 },
    );
  closeSync(openSync(`${config.root}/experiment.started`, 'wx', 0o600));
  await verifyDatabase(config);
  const admin = pool(config, 'postgres');
  const db = orm(config);
  let boss: Awaited<ReturnType<typeof queue>> | undefined;
  async function runChild(mode: 'publish' | 'consume', id = '') {
    const proc = launch(mode, id);
    const exit = await proc.exit;
    evidence.lastChild = { mode, id, exit, events: proc.events };
    assert.deepEqual(exit, { code: 0, signal: null });
    return proc.events;
  }
  async function killAt(
    mode: 'publish' | 'consume',
    id: string,
    point: string,
    lease = 30,
  ) {
    const proc = launch(mode, id, point, lease);
    const event = await proc.stoppedAt();
    assert.equal(proc.child.kill('SIGKILL'), true);
    assert.deepEqual(await proc.exit, { code: null, signal: 'SIGKILL' });
    return { pid: proc.child.pid, point, signal: 'SIGKILL', event };
  }
  async function counts(id: string) {
    const job = await db.job.findUniqueOrThrow({ where: { id } });
    const deliveries = await admin.query(
      'SELECT message_id,process_id,claimed,observed_state FROM deliveries WHERE job_id=$1 ORDER BY seq',
      [id],
    );
    const messages = await admin.query(
      "SELECT id,state,retry_count,data FROM m003_queue.job WHERE name=$1 AND data->>'jobId'=$2 ORDER BY created_on",
      [queueName, id],
    );
    return {
      jobId: id,
      state: job.state,
      intent: job.intent,
      epoch: job.epoch,
      deliveries: deliveries.rows,
      deliveryCount: deliveries.rowCount,
      claimCount: deliveries.rows.filter((row) => row.claimed).length,
      attempts: attempts(config).filter((a) => a.jobId === id),
      messages: messages.rows,
    };
  }
  function docker(action: 'stop' | 'start') {
    const identity = execFileSync(
      'sudo',
      [
        '-n',
        'docker',
        'inspect',
        '--format',
        '{{.Name}} {{index .Config.Labels "io.deploydock.m003.run"}}',
        config.containerId,
      ],
      { encoding: 'utf8' },
    ).trim();
    assert.equal(identity, `/ddm003-${config.runId}-pg ${config.runId}`);
    execFileSync('sudo', ['-n', 'docker', action, config.containerId], {
      stdio: 'pipe',
      timeout: 15000,
    });
  }
  try {
    evidence.stage = 'migration';
    assert.equal(
      (
        await admin.query(
          "SELECT count(*)::int n FROM pg_tables WHERE schemaname='public'",
        )
      ).rows[0].n,
      0,
    );
    execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      cwd: new URL('..', import.meta.url),
      env: {
        ...process.env,
        M003_MIGRATION_URL: connection(config, 'postgres'),
      },
      stdio: 'pipe',
      timeout: 60000,
    });
    await admin.query(`CREATE ROLE poc_runtime LOGIN PASSWORD '${config.password}'; CREATE ROLE poc_queue LOGIN PASSWORD '${config.password}';
      GRANT CONNECT ON DATABASE ${config.database} TO poc_runtime,poc_queue;
      GRANT USAGE ON SCHEMA public TO poc_runtime;
      GRANT SELECT,INSERT,UPDATE ON jobs,outbox,deliveries TO poc_runtime;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO poc_runtime;
      `);
    boss = await queue(config, true);
    await boss.createQueue(queueName, {
      retryLimit: 3,
      retryDelay: 0,
      expireInSeconds: 2,
      deleteAfterSeconds: 86400,
    });
    await admin.query(`GRANT USAGE ON SCHEMA m003_queue TO poc_queue;
      GRANT SELECT ON ALL TABLES IN SCHEMA m003_queue TO poc_queue;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA m003_queue TO poc_queue;
      GRANT UPDATE(cron_on,flow_on,reindex_on,monitor_backoff_on) ON m003_queue.version TO poc_queue;`);
    const queueTables = await admin.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname='m003_queue' AND tablename NOT IN ('bam','version')",
    );
    for (const { tablename } of queueTables.rows) {
      await admin.query(
        `GRANT INSERT,UPDATE,DELETE ON m003_queue."${tablename.replaceAll('"', '""')}" TO poc_queue`,
      );
    }
    await boss.stop();
    boss = await queue(config);
    const index = (
      await admin.query(
        "SELECT indexdef FROM pg_indexes WHERE indexname='jobs_one_active'",
      )
    ).rows;
    const versions = (
      await admin.query(
        "SELECT version(),current_database(),current_setting('cluster_name') AS cluster",
      )
    ).rows;
    checks.migration = {
      status: 'PASS',
      versions,
      index,
      migrations: (
        await admin.query(
          'SELECT migration_name,finished_at FROM _prisma_migrations',
        )
      ).rows,
      roles: (
        await admin.query(
          "SELECT rolname,rolsuper,rolcreatedb FROM pg_roles WHERE rolname IN ('poc_runtime','poc_queue')",
        )
      ).rows,
    };
    evidence.stage = 'transaction';
    const rollbackId = randomUUID();
    await assert.rejects(
      createJob(db, rollbackId, 'rollback', true),
      /INJECTED_ROLLBACK/,
    );
    assert.equal(await db.job.count({ where: { id: rollbackId } }), 0);
    assert.equal(await db.outbox.count({ where: { jobId: rollbackId } }), 0);
    const committed = randomUUID();
    await createJob(db, committed, 'committed');
    assert.equal(await db.job.count({ where: { id: committed } }), 1);
    assert.equal(await db.outbox.count({ where: { jobId: committed } }), 1);
    await assert.rejects(
      db.job.update({
        where: { id: committed },
        data: { input: { revision: 'changed' } },
      }),
    );
    checks.transaction = {
      status: 'PASS',
      rollbackJobCount: 0,
      rollbackOutboxCount: 0,
      committedJobCount: 1,
      committedOutboxCount: 1,
      immutableUpdateRejected: true,
    };

    evidence.stage = 'concurrency';
    const clients = Array.from({ length: 10 }, () => orm(config));
    try {
      const backendIds = await Promise.all(
        clients.map(
          (c) => c.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`,
        ),
      );
      assert.equal(new Set(backendIds.flat().map((r) => r.pid)).size, 10);
      // All ten dedicated connections are open before this common start gate.
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const requests = clients.map(async (c) => {
        await gate;
        try {
          const id = randomUUID();
          await createJob(c, id, 'same-key');
          return { result: 'created', id };
        } catch (error) {
          if (
            error instanceof Error &&
            'code' in error &&
            error.code === 'P2002'
          )
            return { result: 'CONFLICT', code: error.code };
          throw error;
        }
      });
      release?.();
      const results = await Promise.all(requests);
      assert.equal(results.filter((r) => r.result === 'created').length, 1);
      assert.equal(results.filter((r) => r.result === 'CONFLICT').length, 9);
      const active = await db.job.findMany({
        where: { conflictKey: 'same-key' },
      });
      assert.equal(active.length, 1);
      const different = await Promise.all(
        clients.map((c, i) =>
          c.$transaction(async (tx) => {
            const id = randomUUID();
            const started = await tx.$queryRaw<
              { at: Date; pid: number }[]
            >`SELECT clock_timestamp() AS at,pg_backend_pid() AS pid`;
            await tx.job.create({
              data: {
                id,
                conflictKey: `different-${i}`,
                input: { fixture: 'counted-write', revision: 'fixed-v1' },
              },
            });
            await tx.outbox.create({ data: { jobId: id } });
            await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.2)`;
            const ended = await tx.$queryRaw<
              { at: Date }[]
            >`SELECT clock_timestamp() AS at`;
            assert.ok(started[0]);
            assert.ok(ended[0]);
            return {
              id,
              pid: started[0].pid,
              start: started[0].at,
              end: ended[0].at,
            };
          }),
        ),
      );
      assert.ok(
        Math.max(...different.map((r) => r.start.getTime())) <
          Math.min(...different.map((r) => r.end.getTime())),
        'Different-key transactions did not overlap',
      );
      assert.equal(different.length, 10);
      await db.job.updateMany({
        where: { conflictKey: 'same-key' },
        data: { state: 'Cancelled' },
      });
      const replacement = randomUUID();
      await createJob(db, replacement, 'same-key');
      checks.concurrency = {
        status: 'PASS',
        backendIds,
        results,
        differentKeyCreated: different.length,
        differentKeyIntervals: different,
        activeBeforeRelease: active.length,
        replacement,
      };
    } finally {
      await Promise.all(clients.map((c) => c.$disconnect()));
    }

    evidence.stage = 'fencing';
    const fenceId = randomUUID();
    await createJob(db, fenceId, 'fencing');
    const token = await claim(db, fenceId, 'owner-a', 0);
    assert.ok(token);
    assert.equal(await heartbeat(db, token), 1);
    assert.equal(await progress(db, token), 1);
    assert.equal(await heartbeat(db, { ...token, owner: 'owner-b' }), 0);
    assert.equal(
      await progress(db, { ...token, version: token.version - 1 }),
      0,
    );
    assert.equal(await intent(db, token), 1);
    // Controlled administrative epoch rotation while still Running: tests epoch independently from state.
    await admin.query('UPDATE jobs SET epoch=epoch+1 WHERE id=$1', [fenceId]);
    assert.equal(await heartbeat(db, token), 0);
    assert.equal(await progress(db, token), 0);
    assert.equal(await succeed(db, token), 0);
    assert.equal(await intent(db, token), 0);
    const newToken = { ...token, epoch: token.epoch + 1 };
    assert.equal(await heartbeat(db, newToken), 1);
    await admin.query(
      "UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [fenceId],
    );
    assert.equal(await heartbeat(db, newToken), 0);
    assert.equal(await progress(db, newToken), 0);
    assert.equal(await intent(db, newToken), 0);
    assert.equal(await reconcileExpired(db), 1);
    assert.equal(await claim(db, fenceId, 'owner-c', 2), undefined);
    const reconciled = await db.job.findUniqueOrThrow({
      where: { id: fenceId },
    });
    const stateToken = {
      ...token,
      epoch: reconciled.epoch,
      version: reconciled.version,
    };
    // Restore only the lease for an isolated state-predicate test; job remains locked.
    await admin.query(
      "UPDATE jobs SET lease_until=clock_timestamp()+interval '30 seconds' WHERE id=$1",
      [fenceId],
    );
    assert.equal(await heartbeat(db, stateToken), 0);
    assert.equal(await progress(db, stateToken), 0);
    assert.equal(await succeed(db, stateToken), 0);
    await assert.rejects(createJob(db, randomUUID(), 'fencing'));
    checks.fencing = {
      status: 'PASS',
      jobId: fenceId,
      oldEpochWrites: [0, 0, 0, 0],
      wrongOwner: 0,
      wrongVersion: 0,
      expiredLeaseWrites: [0, 0, 0],
      state: 'ReconciliationRequired',
      conflictRetained: true,
    };

    evidence.stage = 'outbox';
    for (const point of ['before-send', 'after-send']) {
      const id = randomUUID();
      await createJob(db, id, point);
      const killed = await killAt('publish', id, point);
      assert.equal(
        (await db.outbox.findUniqueOrThrow({ where: { jobId: id } })).sentAt,
        null,
      );
      const before = (await counts(id)).messages.length;
      assert.equal(before, point === 'before-send' ? 0 : 1);
      await runChild('publish', id);
      const expected = point === 'before-send' ? 1 : 2;
      assert.equal((await counts(id)).messages.length, expected);
      for (let i = 0; i < expected; i++) await runChild('consume');
      const result = await counts(id);
      assert.equal(result.state, 'Succeeded');
      assert.equal(result.claimCount, 1);
      assert.equal(result.attempts.length, 1);
      checks[point] = {
        status: 'PASS',
        killed,
        messagesBeforeRestart: before,
        ...result,
      };
    }
    evidence.stage = 'duplicate-race';
    const duplicateId = randomUUID();
    await createJob(db, duplicateId, 'duplicate-race');
    await runChild('publish', duplicateId);
    await boss.send(queueName, { jobId: duplicateId, schemaVersion: 1 });
    const contenders = [
      launch('consume', '', 'before-claim'),
      launch('consume', '', 'before-claim'),
    ];
    const barriers = await Promise.all(contenders.map((p) => p.stoppedAt()));
    contenders.forEach((p) => resume(p.child));
    for (const proc of contenders)
      assert.deepEqual(await proc.exit, { code: 0, signal: null });
    const raced = await counts(duplicateId);
    assert.equal(raced.deliveryCount, 2);
    assert.equal(raced.claimCount, 1);
    assert.equal(raced.attempts.length, 1);
    checks.duplicateRace = { status: 'PASS', barriers, ...raced };

    evidence.stage = 'ack-crash';
    const ackId = randomUUID();
    await createJob(db, ackId, 'ack-crash');
    await runChild('publish', ackId);
    const ackKilled = await killAt('consume', '', 'before-ack');
    assert.equal((await counts(ackId)).state, 'Succeeded');
    await delay(2200);
    await boss.supervise(queueName);
    const retried = await runChild('consume');
    assert.ok(
      retried.some(
        (e) => e.completed && e.retryCount === 1 && e.claimed === false,
      ),
    );
    const ackResult = await counts(ackId);
    assert.equal(ackResult.deliveryCount, 2);
    assert.equal(ackResult.claimCount, 1);
    assert.equal(ackResult.attempts.length, 1);
    checks.ackCrash = {
      status: 'PASS',
      killed: ackKilled,
      retried,
      ...ackResult,
    };

    evidence.stage = 'unknown';
    const unknownId = randomUUID();
    await createJob(db, unknownId, 'unknown');
    await runChild('publish', unknownId);
    const unknownKilled = await killAt('consume', '', 'after-effect', 2);
    const beforeUnknown = await counts(unknownId);
    assert.equal(beforeUnknown.state, 'Running');
    assert.equal(beforeUnknown.intent, true);
    assert.equal(beforeUnknown.attempts.length, 1);
    await delay(2200);
    assert.equal(await reconcileExpired(db), 1);
    await boss.supervise(queueName);
    await runChild('consume');
    await assert.rejects(createJob(db, randomUUID(), 'unknown'));
    const unknownResult = await counts(unknownId);
    assert.equal(unknownResult.state, 'ReconciliationRequired');
    assert.equal(unknownResult.attempts.length, 1);
    assert.equal(unknownResult.claimCount, 1);
    checks.unknown = {
      status: 'PASS',
      killed: unknownKilled,
      ...unknownResult,
      conflictRetained: true,
    };

    evidence.stage = 'database-outage';
    const outageId = randomUUID();
    await createJob(db, outageId, 'db-outage');
    await runChild('publish', outageId);
    const paused = launch('consume', '', 'before-intent', 2);
    await paused.stoppedAt();
    const countBefore = attempts(config).length;
    docker('stop');
    try {
      resume(paused.child);
      const failure = await paused.exit;
      assert.equal(failure.code, 2);
      const fresh = launch('consume');
      const freshFailure = await fresh.exit;
      assert.equal(freshFailure.code, 2);
      assert.equal(attempts(config).length, countBefore);
      checks.databaseOutage = {
        status: 'PASS',
        existingConsumer: failure,
        newConsumer: freshFailure,
        effectsBefore: countBefore,
        effectsAfter: attempts(config).length,
      };
    } finally {
      docker('start');
      const mapping = execFileSync(
        'sudo',
        ['-n', 'docker', 'port', config.containerId, '5432/tcp'],
        { encoding: 'utf8' },
      ).trim();
      assert.equal(mapping, `127.0.0.1:${config.port}`);
      evidence.restartPortMapping = mapping;
      let ready = false;
      for (let i = 0; i < 40; i++) {
        try {
          await verifyDatabase(config);
          ready = true;
          break;
        } catch {
          await delay(250);
        }
      }
      assert.ok(ready, 'PG did not recover');
    }
    await delay(2200); // Wait for actual lease/message expiry even after a fast restart.
    await reconcileExpired(db);
    await boss.supervise(queueName);
    await runChild('consume');
    const outageResult = await counts(outageId);
    assert.equal(outageResult.state, 'ReconciliationRequired');
    assert.equal(outageResult.attempts.length, 0);
    checks.databaseRecovery = { status: 'PASS', ...outageResult };
    evidence.simulator = attempts(config);
    evidence.businessInventory = await db.job.findMany({
      select: {
        id: true,
        conflictKey: true,
        state: true,
        epoch: true,
        intent: true,
      },
    });
    evidence.queueInventory = (
      await admin.query(
        'SELECT state,count(*)::int FROM m003_queue.job GROUP BY state ORDER BY state',
      )
    ).rows;
    evidence.status = 'PASS';
    evidence.finishedAt = new Date().toISOString();
  } catch (error) {
    evidence.failure = {
      name: error instanceof Error ? error.name : 'Unknown',
      assertion:
        error instanceof assert.AssertionError
          ? {
              operator: error.operator,
              actual: error.actual,
              expected: error.expected,
            }
          : undefined,
      code:
        error instanceof Error && 'code' in error
          ? String(error.code)
          : 'ASSERTION_OR_OPERATION_FAILED',
    };
    throw error;
  } finally {
    save();
    await boss?.stop();
    await db.$disconnect();
    await admin.end();
  }
}
main()
  .then(() => console.log('M0-03 PASS'))
  .catch(() => {
    console.error('M0-03 FAIL: inspect sanitized evidence.json');
    process.exitCode = 1;
  });
