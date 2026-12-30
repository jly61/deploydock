import pg from 'pg';
import { schema as authSchema, AuthStore } from '@deploydock/auth-poc/store';
import { digest, randomToken } from '@deploydock/auth-poc/security';
import { check, redact } from './model.js';
export const db = () =>
  new pg.Pool({
    host: 'postgres',
    user: 'poc',
    database: 'poc',
    password: process.env['PGPASSWORD'],
    max: 8,
    statement_timeout: 5000,
    connectionTimeoutMillis: 3000,
  });
export const schema = `${authSchema}
CREATE TABLE jobs(id text PRIMARY KEY, next_seq integer NOT NULL DEFAULT 0, oldest integer NOT NULL DEFAULT 1);
CREATE TABLE grants(token_hash text REFERENCES sessions(token_hash), job text REFERENCES jobs(id), PRIMARY KEY(token_hash,job));
CREATE TABLE events(job text REFERENCES jobs(id), seq integer, written_ms double precision NOT NULL, text text NOT NULL, PRIMARY KEY(job,seq));
CREATE TABLE proxy_state(id integer PRIMARY KEY CHECK(id=1), revision integer NOT NULL, config jsonb NOT NULL, pending jsonb, status text NOT NULL DEFAULT 'Ready');
CREATE TABLE admissions(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
`;
export async function session(db: pg.Pool, jobs: string[], ttl = 600000) {
  const token = randomToken();
  await db.query(
    "INSERT INTO sessions VALUES($1,$2,now()+$3*interval '1 millisecond',false)",
    [digest(token), digest(randomToken()), ttl],
  );
  for (const job of jobs)
    await db.query('INSERT INTO grants VALUES($1,$2)', [digest(token), job]);
  return token;
}
export async function allowed(db: pg.Pool, token: string, job: string) {
  if (!(await new AuthStore(db).session(token))) return 401;
  const result = await db.query(
    'SELECT 1 FROM grants WHERE token_hash=$1 AND job=$2',
    [digest(token), job],
  );
  return result.rowCount === 1 ? 200 : 403;
}
export async function append(
  db: pg.Pool,
  job: string,
  texts: string[],
  delay = 0,
  rollback = false,
) {
  check(texts.length <= 32 && texts.length > 0, 'BATCH_LIMIT');
  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    const row = await tx.query<{ next_seq: number }>(
      'UPDATE jobs SET next_seq=next_seq+$2 WHERE id=$1 RETURNING next_seq',
      [job, texts.length],
    );
    const end = row.rows[0]?.next_seq;
    check(end !== undefined, 'JOB_UNKNOWN');
    if (delay) await tx.query('SELECT pg_sleep($1)', [delay / 1000]);
    const written = Date.now();
    await tx.query(
      'INSERT INTO events SELECT $1, $2+ordinality::int, $3, text FROM unnest($4::text[]) WITH ORDINALITY AS x(text,ordinality)',
      [job, end - texts.length, written, texts.map(redact)],
    );
    if (rollback) throw new Error('INJECTED_ROLLBACK');
    await tx.query('COMMIT');
    return { end, committedMs: Date.now(), writtenMs: written };
  } catch (error) {
    await tx.query('ROLLBACK');
    throw error;
  } finally {
    tx.release();
  }
}
