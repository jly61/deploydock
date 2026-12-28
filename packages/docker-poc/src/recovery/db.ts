import assert from 'node:assert/strict';
import { Pool } from 'pg';
import type { Config } from './io.js';
import type { Artifact } from './model.js';
export function database(c: Config) {
  const p = new Pool({
    host: '127.0.0.1',
    port: c.port,
    user: 'postgres',
    password: c.password,
    database: `ddm004_${c.runId}`,
    max: 1,
    connectionTimeoutMillis: 1500,
    query_timeout: 2000,
    statement_timeout: 1500,
    idleTimeoutMillis: 100,
  });
  p.on('error', () => {});
  return p;
}
export interface Job {
  id: string;
  state: string;
  epoch: number;
  version: number;
  owner: string | null;
  input: Artifact;
  intent: unknown;
  execution_epoch: number;
  dispatch_count: number;
}
export async function job(p: Pool, id: string) {
  const r = await p.query<Job>('SELECT * FROM jobs WHERE id=$1', [id]);
  assert.ok(r.rows[0]);
  return r.rows[0];
}
export async function claim(p: Pool, id: string) {
  const r = await p.query<Job>(
    "UPDATE jobs SET state='Running',epoch=epoch+1,execution_epoch=epoch+1,version=version+1,owner=$2,lease_until=clock_timestamp()+interval '5 minutes' WHERE id=$1 AND state='Queued' AND version=0 RETURNING *",
    [id, String(process.pid)],
  );
  assert.equal(r.rowCount, 1);
  assert.ok(r.rows[0]);
  return r.rows[0];
}
export async function allowed(p: Pool, j: Job) {
  const r = await p.query(
    "SELECT id FROM jobs WHERE id=$1 AND state='Running' AND epoch=$2 AND owner=$3 AND version=$4 AND lease_until>clock_timestamp()",
    [j.id, j.epoch, j.owner, j.version],
  );
  assert.equal(r.rowCount, 1);
}
export async function dispatch(p: Pool, j: Job, index: number) {
  const r = await p.query(
    "UPDATE jobs SET dispatch_count=dispatch_count+1 WHERE id=$1 AND state='Running' AND epoch=$2 AND owner=$3 AND version=$4 AND lease_until>clock_timestamp() AND intent IS NOT NULL AND dispatch_count=$5",
    [j.id, j.epoch, j.owner, j.version, index],
  );
  assert.equal(r.rowCount, 1);
}
export async function intent(p: Pool, j: Job, targets: unknown) {
  const r = await p.query(
    "UPDATE jobs SET intent=jsonb_build_object('job',$1::text,'epoch',$2::integer,'operation','compose-up','targets',$5::jsonb,'artifact',input,'at',clock_timestamp()) WHERE id=$1::uuid AND epoch=$2 AND owner=$3 AND version=$4 AND state='Running' AND lease_until>clock_timestamp() AND intent IS NULL",
    [j.id, j.epoch, j.owner, j.version, JSON.stringify(targets)],
  );
  assert.equal(r.rowCount, 1);
}
export async function finish(
  p: Pool,
  j: Job,
  state: string,
  evidence: unknown,
  recovery = false,
) {
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      'UPDATE jobs SET state=$5,version=version+1 WHERE id=$1 AND epoch=$2 AND owner IS NOT DISTINCT FROM $3 AND version=$4 AND state=$6 AND ($7::boolean OR lease_until>clock_timestamp()) RETURNING input',
      [
        j.id,
        j.epoch,
        j.owner,
        j.version,
        state,
        recovery ? 'ReconciliationRequired' : 'Running',
        recovery,
      ],
    );
    if (r.rowCount !== 1) {
      await client.query('ROLLBACK');
      return false;
    }
    if (state === 'Succeeded')
      await client.query(
        'INSERT INTO releases(job_id,manifest,evidence) VALUES($1,$2,$3)',
        [j.id, JSON.stringify(j.input), JSON.stringify(evidence)],
      );
    await client.query('INSERT INTO audit(job_id,outcome) VALUES($1,$2)', [
      j.id,
      state,
    ]);
    await client.query('COMMIT');
    return true;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
