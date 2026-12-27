import assert from 'node:assert/strict';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { open, readFile, unlink } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { identity } from '../resources.js';
import { allowed, claim, database, finish, intent, job } from './db.js';
import {
  composeArgs,
  docker,
  healthy,
  load,
  observe,
  requireCapacity,
  save,
} from './io.js';
import { artifactSchema, recoveryDecision } from './model.js';
const [root = '', id = '', mode = '', breakpoint = ''] = process.argv.slice(2);
async function checkpoint(name: string) {
  if (name !== breakpoint) return;
  process.send?.({ checkpoint: name, pid: process.pid });
  await new Promise<void>((resolve) =>
    process.once('message', () => resolve()),
  );
}
async function journal(value: unknown) {
  const f = await open(`${root}/${id}.calls`, 'a', 0o600);
  try {
    await f.writeFile(JSON.stringify(value) + '\n');
    await f.sync();
  } finally {
    await f.close();
  }
}
async function run() {
  z.string().uuid().parse(id);
  z.enum(['apply', 'recover']).parse(mode);
  z.enum([
    '',
    'before-intent',
    'after-intent',
    'partial-apply',
    'after-apply',
  ]).parse(breakpoint);
  const c = await load(root);
  const p = database(c);
  const d = docker(root);
  try {
    const baseline = JSON.parse(
      await readFile(`${root}/${id}.baseline`, 'utf8'),
    ) as Record<string, Awaited<ReturnType<typeof observe>>>;
    if (mode === 'recover') {
      const stopped = JSON.parse(
        await readFile(`${root}/${id}.stopped`, 'utf8'),
      ) as { pid: number; exited: boolean };
      let dead = false;
      try {
        process.kill(stopped.pid, 0);
      } catch (e) {
        if (e instanceof Error && 'code' in e && e.code === 'ESRCH')
          dead = true;
      }
      const calls = (
        await readFile(`${root}/${id}.calls`, 'utf8').catch((e: unknown) => {
          if (e instanceof Error && 'code' in e && e.code === 'ENOENT')
            return '';
          throw e;
        })
      )
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { phase: string; side: string });
      let j = await job(p, id);
      if (j.state === 'Running') {
        await p.query(
          "UPDATE jobs SET state='ReconciliationRequired',epoch=epoch+1,version=version+1 WHERE id=$1 AND state='Running' AND epoch=$2 AND version=$3",
          [id, j.epoch, j.version],
        );
        j = await job(p, id);
      }
      const manifest = artifactSchema.parse(j.input);
      const observations = await Promise.all(
        ['primary', 'peer'].map((s) => observe(root, c, s)),
      );
      const unchanged = observations.every((o, i) => {
        const b = baseline[['primary', 'peer'][i] ?? ''];
        return (
          b && isDeepStrictEqual(identity(o.inventory), identity(b.inventory))
        );
      });
      const dataProven = observations.every((o, i) => {
        const b = baseline[['primary', 'peer'][i] ?? ''];
        return (
          b &&
          isDeepStrictEqual(o.data, b.data) &&
          isDeepStrictEqual(
            identity(o.inventory).volume,
            identity(b.inventory).volume,
          ) &&
          isDeepStrictEqual(
            identity(o.inventory).network,
            identity(b.inventory).network,
          ) &&
          o.inventory.containers.find(
            (x) => x.labels['com.docker.compose.service'] === 'db',
          )?.id ===
            b.inventory.containers.find(
              (x) => x.labels['com.docker.compose.service'] === 'db',
            )?.id
        );
      });
      const starts = calls.filter((x) => x.phase === 'start');
      const completed = calls.filter((x) => x.phase === 'complete');
      const decision = recoveryDecision({
        executorStopped:
          dead && stopped.exited && starts.length === completed.length,
        calls: starts.length,
        intent: j.intent !== null,
        targetVerified: observations.every((o) => healthy(o, manifest)),
        unchanged,
        dataProven,
      });
      if (
        j.state === 'ReconciliationRequired' &&
        decision !== 'ReconciliationRequired'
      )
        assert.equal(await finish(p, j, decision, observations, true), true);
      await save(root, `${id}.recovery.json`, {
        decision,
        state: (await job(p, id)).state,
        executorStopped: dead,
        starts: starts.length,
        completed: completed.length,
        observations,
      });
      return;
    }
    const lock = await open(`${root}/executor.lock`, 'wx', 0o600);
    try {
      const j = await claim(p, id);
      const manifest = artifactSchema.parse(j.input);
      for (const side of ['primary', 'peer']) {
        assert.equal(
          createHash('sha256')
            .update(await readFile(`${root}/${side}-${manifest.version}.json`))
            .digest('hex'),
          manifest.configDigests[side === 'primary' ? 'primary' : 'peer'],
        );
        const b = baseline[side];
        assert.ok(b);
        await observe(root, c, side, identity(b.inventory));
      }
      await checkpoint('before-intent');
      await intent(
        p,
        j,
        Object.fromEntries(
          Object.entries(baseline).map(([s, o]) => [s, identity(o.inventory)]),
        ),
      );
      await checkpoint('after-intent');
      for (const side of ['primary', 'peer']) {
        assert.equal(
          createHash('sha256')
            .update(await readFile(`${root}/${side}-${manifest.version}.json`))
            .digest('hex'),
          manifest.configDigests[side === 'primary' ? 'primary' : 'peer'],
        );
        await requireCapacity(root);
        await allowed(p, j);
        const b = baseline[side];
        assert.ok(b);
        await observe(root, c, side, identity(b.inventory));
        await journal({
          phase: 'start',
          side,
          at: new Date().toISOString(),
          epoch: j.epoch,
          pid: process.pid,
        });
        await d.text(
          [
            ...composeArgs(root, c, side, manifest.version),
            'up',
            '-d',
            '--no-build',
            '--pull',
            'never',
            '--wait',
            '--wait-timeout',
            '40',
            'app',
          ],
          60000,
        );
        await journal({
          phase: 'complete',
          side,
          at: new Date().toISOString(),
        });
        if (side === 'primary') await checkpoint('partial-apply');
      }
      await checkpoint('after-apply');
      const observations = await Promise.all(
        ['primary', 'peer'].map((s) => observe(root, c, s)),
      );
      assert.ok(observations.every((o) => healthy(o, manifest)));
      await allowed(p, j);
      assert.equal(await finish(p, j, 'Succeeded', observations), true);
    } finally {
      await lock.close();
      await unlink(`${root}/executor.lock`);
    }
  } finally {
    await p.end();
  }
}
void run().then(
  () => {
    process.disconnect?.();
  },
  async (e: unknown) => {
    await save(root, `${id}.worker-error.json`, {
      name: e instanceof Error ? e.name : 'unknown',
      code: e instanceof Error && 'code' in e ? e.code : null,
      assertion:
        e instanceof assert.AssertionError
          ? { actual: e.actual, expected: e.expected }
          : null,
    });
    process.send?.({ error: 'WORKER_FAILED' });
    process.exitCode = 2;
    process.disconnect?.();
  },
);
