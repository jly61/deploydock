import { request } from 'node:http';
import { writeFile, unlink } from 'node:fs/promises';
import { command, cleanEnv } from '@deploydock/auth-poc/git';
import type pg from 'pg';
import { check, config, hash } from './model.js';
export async function admin(method: string, path: string, value?: unknown) {
  const body = value === undefined ? undefined : JSON.stringify(value);
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = request(
      {
        socketPath: '/admin/caddy.sock',
        path,
        method,
        headers: body
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
            }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 1024 * 1024) req.destroy(new Error('ADMIN_LIMIT'));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          try {
            resolve({
              status: res.statusCode ?? 0,
              body: text ? JSON.parse(text) : null,
            });
          } catch {
            reject(new Error('ADMIN_RESPONSE'));
          }
        });
      },
    );
    req.on('error', () => reject(new Error('ADMIN_UNAVAILABLE')));
    req.setTimeout(3000, () => req.destroy());
    req.end(body);
  });
}
export async function validate(candidate: unknown) {
  const file = `/tmp/candidate-${process.pid}.json`;
  await writeFile(file, JSON.stringify(candidate), { mode: 0o600 });
  try {
    await command(
      '/usr/local/bin/caddy',
      ['validate', '--config', file],
      '/tmp',
      cleanEnv('/tmp'),
    );
  } finally {
    await unlink(file);
  }
}
export class ProxyControl {
  constructor(
    readonly db: pg.Pool,
    readonly trace: (event: {
      event: string;
      at: string;
      revision: number;
      status?: number;
    }) => void = () => {},
  ) {}
  async locked<T>(fn: (tx: pg.PoolClient) => Promise<T>) {
    const tx = await this.db.connect();
    await tx.query('SELECT pg_advisory_lock(6006)');
    try {
      return await fn(tx);
    } finally {
      await tx.query('SELECT pg_advisory_unlock(6006)');
      tx.release();
    }
  }
  async reconcile() {
    return this.locked(async (tx) => {
      const { rows } = await tx.query<{
        revision: number;
        config: unknown;
        pending: unknown;
      }>('SELECT * FROM proxy_state WHERE id=1');
      const row = rows[0];
      check(row, 'STATE_MISSING');
      const actual = await admin('GET', '/config/');
      check(actual.status === 200, 'ACTUAL_UNKNOWN');
      if (row.pending && hash(actual.body) === hash(row.pending)) {
        await tx.query(
          "UPDATE proxy_state SET revision=revision+1,config=pending,pending=null,status='Ready' WHERE id=1",
        );
        return 'RecoveredApplied';
      }
      if (hash(actual.body) === hash(row.config)) {
        await tx.query(
          "UPDATE proxy_state SET pending=null,status='Ready' WHERE id=1",
        );
        return 'ConfirmedLastGood';
      }
      await tx.query(
        "UPDATE proxy_state SET status='ReconciliationRequired' WHERE id=1",
      );
      throw new Error('ACTUAL_UNKNOWN');
    });
  }
  async apply(
    expected: number,
    version: 'a1' | 'a2',
    fault: 'none' | 'load' | 'writeback' = 'none',
  ) {
    return this.locked(async (tx) => {
      const row = (
        await tx.query<{ revision: number; config: unknown; status: string }>(
          'SELECT * FROM proxy_state WHERE id=1',
        )
      ).rows[0];
      check(row && row.status === 'Ready', 'RECONCILIATION_REQUIRED');
      check(row.revision === expected, 'REVISION_CONFLICT');
      const actual = await admin('GET', '/config/');
      check(
        actual.status === 200 && hash(actual.body) === hash(row.config),
        'ACTUAL_UNKNOWN',
      );
      const candidate = config(expected + 1, version);
      await validate(candidate);
      await tx.query(
        "UPDATE proxy_state SET pending=$1,status='ReconciliationRequired' WHERE id=1",
        [candidate],
      );
      this.trace({
        event: 'loadStarted',
        at: new Date().toISOString(),
        revision: expected + 1,
      });
      const loaded = await admin(
        'POST',
        '/load',
        fault === 'load'
          ? { ...candidate, apps: { non_existing_module: {} } }
          : candidate,
      );
      this.trace({
        event: 'loadCompleted',
        at: new Date().toISOString(),
        revision: expected + 1,
        status: loaded.status,
      });
      check(loaded.status === 200, 'LOAD_FAILED');
      check(
        hash((await admin('GET', '/config/')).body) === hash(candidate),
        'READBACK_MISMATCH',
      );
      if (fault === 'writeback')
        throw new Error('INJECTED_WRITEBACK_INTERRUPTION');
      this.trace({
        event: 'revisionWriteStarted',
        at: new Date().toISOString(),
        revision: expected + 1,
      });
      await tx.query(
        "UPDATE proxy_state SET revision=$1,config=pending,pending=null,status='Ready' WHERE id=1",
        [expected + 1],
      );
      this.trace({
        event: 'revisionWriteAcknowledged',
        at: new Date().toISOString(),
        revision: expected + 1,
      });
      return expected + 1;
    });
  }
}
