import { randomUUID } from 'node:crypto';
import { loadConfig, payloadSchema } from './config.js';
import {
  orm,
  pool,
  verifyDatabase,
  claim,
  intent,
  succeed,
} from './database.js';
import { queue, queueName } from './queue.js';
import { simulate } from './simulator.js';

async function checkpoint(name: string, detail: object = {}) {
  if (process.env.M003_BREAKPOINT !== name) return;
  const resumed = new Promise<void>((resolve) =>
    process.once('message', () => resolve()),
  );
  process.send?.({ checkpoint: name, ...detail });
  await resumed;
}
let stage = 'target-check';
async function main() {
  const config = loadConfig();
  await verifyDatabase(config, 'poc_runtime');
  const db = orm(config);
  const sql = pool(config);
  stage = 'queue-start';
  const boss = await queue(config);
  try {
    if (process.argv[2] === 'publish') {
      const id = payloadSchema.shape.jobId.parse(process.argv[3]);
      const row = await db.outbox.findUniqueOrThrow({ where: { jobId: id } });
      if (row.sentAt) return;
      await checkpoint('before-send');
      const messageId = await boss.send(queueName, {
        jobId: row.jobId,
        schemaVersion: row.schemaVersion,
      });
      if (!messageId) throw new Error('SEND_NOT_ACCEPTED');
      await checkpoint('after-send', { messageId });
      await db.outbox.update({
        where: { jobId: id },
        data: { sentAt: new Date() },
      });
    } else if (process.argv[2] === 'consume') {
      stage = 'fetch';
      const messages = await boss.fetch<unknown>(queueName, {
        includeMetadata: true,
      });
      const message = messages[0];
      if (!message) throw new Error('NO_MESSAGE');
      const payload = payloadSchema.parse(message.data);
      const current = await db.job.findUniqueOrThrow({
        where: { id: payload.jobId },
      });
      await checkpoint('before-claim', {
        messageId: message.id,
        jobId: current.id,
        version: current.version,
      });
      stage = 'claim';
      const token = await claim(
        db,
        current.id,
        randomUUID(),
        current.version,
        Number(process.env.M003_LEASE_SECONDS ?? 30),
      );
      await sql.query(
        'INSERT INTO deliveries(job_id,message_id,process_id,claimed,observed_state) VALUES($1,$2,$3,$4,$5)',
        [current.id, message.id, process.pid, Boolean(token), current.state],
      );
      if (token) {
        stage = 'intent';
        await checkpoint('before-intent', { token });
        if ((await intent(db, token)) !== 1) throw new Error('INTENT_REJECTED');
        // Re-read the immutable input. No external operation inside a DB transaction.
        const snapshot = await db.job.findUniqueOrThrow({
          where: { id: current.id },
        });
        stage = 'effect';
        simulate(config, token, snapshot.input);
        await checkpoint('after-effect', { token });
        if ((await succeed(db, token)) !== 1)
          throw new Error('RESULT_REJECTED');
      }
      stage = 'ack';
      await checkpoint('before-ack', {
        messageId: message.id,
        retryCount: message.retryCount,
      });
      const acknowledgement = await boss.complete(queueName, {
        id: message.id,
        retryCount: message.retryCount,
      });
      if (acknowledgement.affected !== 1) throw new Error('ACK_REJECTED');
      process.send?.({
        completed: true,
        messageId: message.id,
        retryCount: message.retryCount,
        claimed: Boolean(token),
      });
    } else {
      throw new Error('INVALID_MODE');
    }
  } finally {
    await boss.stop();
    await sql.end();
    await db.$disconnect();
  }
}
main().catch((error: unknown) => {
  // Never emit database URLs, credentials or raw driver errors.
  process.send?.({
    error: 'CHILD_OPERATION_FAILED',
    stage,
    reason:
      error instanceof Error &&
      [
        'NO_MESSAGE',
        'INTENT_REJECTED',
        'RESULT_REJECTED',
        'ACK_REJECTED',
      ].includes(error.message)
        ? error.message
        : 'REDACTED',
    code:
      error instanceof Error && 'code' in error
        ? String(error.code)
        : 'OPERATION_FAILED',
  });
  process.exitCode = 2;
});
