import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import { z } from 'zod';
import { identity } from '../resources.js';
import { artifactSchema, rollbackPreflight } from './model.js';
import { docker, observe, save, type Config } from './io.js';
import { job } from './db.js';
import { launch } from './process.js';

// The only ROLLBACK entry: load historical evidence, validate, then create and run.
// Refusal returns before a job, Worker or mutating Docker invocation is created.
export async function executeRollback(
  root: string,
  c: Config,
  p: Pool,
  releaseId: string,
) {
  z.string().uuid().parse(releaseId);
  const history = await p.query<{ manifest: unknown; evidence: unknown }>(
    "SELECT r.manifest,r.evidence FROM releases r JOIN jobs j ON j.id=r.job_id WHERE r.job_id=$1 AND j.state='Succeeded'",
    [releaseId],
  );
  const row = history.rows[0];
  if (!row) return { rejection: 'HISTORY_UNVERIFIED' };
  const artifact = artifactSchema.parse(row.manifest);
  const evidence = z
    .array(
      z.object({
        inventory: z.object({
          volume: z.object({ name: z.string(), created: z.string() }),
        }),
      }),
    )
    .length(2)
    .parse(row.evidence);
  const policy = z
    .object({
      credentialVersion: z.string(),
      active: z.boolean(),
      compatibility: z.string(),
    })
    .strict()
    .parse(JSON.parse(await readFile(`${root}/rollback-policy.json`, 'utf8')));
  const sides = ['primary', 'peer'] as const;
  const observations = await Promise.all(sides.map((s) => observe(root, c, s)));
  const configPresent = (
    await Promise.all(
      sides.map(async (side) => {
        const bytes = await readFile(
          `${root}/${side}-${artifact.version}.json`,
        );
        return (
          createHash('sha256').update(bytes).digest('hex') ===
          artifact.configDigests[side]
        );
      }),
    )
  ).every(Boolean);
  const checked = {
    historicalVerified: true,
    artifactPresent:
      (await docker(root).call(['image', 'inspect', artifact.image])).code ===
      0,
    configPresent,
    credentialActive:
      policy.active && policy.credentialVersion === artifact.credentialVersion,
    compatibility: policy.compatibility,
    volumeMatches: observations.every((o, i) =>
      isDeepStrictEqual(
        identity(o.inventory).volume,
        evidence[i]?.inventory.volume,
      ),
    ),
  };
  const rejection = rollbackPreflight(checked);
  if (rejection) return { rejection, checked };
  const id = randomUUID();
  await p.query(
    'INSERT INTO jobs(id,conflict_key,input,kind) VALUES($1,$2,$3,$4)',
    [id, 'fixture-environment', JSON.stringify(artifact), 'ROLLBACK'],
  );
  await save(
    root,
    `${id}.baseline`,
    Object.fromEntries(sides.map((side, i) => [side, observations[i]])),
  );
  const worker = launch(root, id);
  assert.equal((await worker.exit).code, 0);
  assert.equal((await job(p, id)).state, 'Succeeded');
  return { id, checked };
}
