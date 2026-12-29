import pg from 'pg';
import {
  digest,
  passwordHash,
  passwordMatches,
  randomToken,
} from './security.js';

export const schema = `
CREATE TABLE administrator (singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), name text NOT NULL, password_hash text NOT NULL);
CREATE TABLE audit (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, event text NOT NULL);
CREATE TABLE sessions (token_hash text PRIMARY KEY, csrf_hash text NOT NULL, expires_at timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false);
CREATE TABLE login_limits (bucket text PRIMARY KEY, attempts integer NOT NULL, until_at timestamptz NOT NULL);
CREATE TABLE business (id integer PRIMARY KEY CHECK(id=1), value integer NOT NULL);
INSERT INTO business VALUES (1,0);
`;
export function pool(connectionString: string) {
  return new pg.Pool({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
  });
}
export class AuthStore {
  constructor(readonly db: pg.Pool) {}
  // Local CLI only: the singleton PK and audit commit together; no public bootstrap route.
  async initialize(name: string, password: string, injectFailure = false) {
    const encoded = await passwordHash(password);
    const tx = await this.db.connect();
    try {
      await tx.query('BEGIN');
      const result = await tx.query(
        'INSERT INTO administrator(name,password_hash) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING singleton',
        [name, encoded],
      );
      if (result.rowCount === 0) {
        await tx.query('ROLLBACK');
        return false;
      }
      await tx.query(
        "INSERT INTO audit(event) VALUES('administrator.initialized')",
      );
      if (injectFailure) throw new Error('INJECTED_BEFORE_COMMIT');
      await tx.query('COMMIT');
      return true;
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    } finally {
      tx.release();
    }
  }
  async login(name: string, password: string, oldToken: string) {
    // One admin: global persisted bucket prevents bypass via spoofed proxy/IP headers.
    const limit = await this.db.query<{
      attempts: number;
    }>(`INSERT INTO login_limits VALUES ('admin',1,now()+interval '1 minute')
      ON CONFLICT(bucket) DO UPDATE SET attempts=CASE WHEN login_limits.until_at<=now() THEN 1 ELSE login_limits.attempts+1 END,
      until_at=CASE WHEN login_limits.until_at<=now() THEN now()+interval '1 minute' ELSE login_limits.until_at END RETURNING attempts`);
    if ((limit.rows[0]?.attempts ?? 6) > 5) return { status: 429 as const };
    const result = await this.db.query<{ name: string; password_hash: string }>(
      'SELECT name,password_hash FROM administrator',
    );
    const admin = result.rows[0];
    if (
      !admin ||
      name !== admin.name ||
      !(await passwordMatches(admin.password_hash, password))
    )
      return { status: 401 as const };
    const token = randomToken();
    const csrf = randomToken();
    const tx = await this.db.connect();
    try {
      await tx.query('BEGIN');
      await tx.query('UPDATE sessions SET revoked=true WHERE token_hash=$1', [
        digest(oldToken),
      ]);
      await tx.query(
        "INSERT INTO sessions(token_hash,csrf_hash,expires_at) VALUES($1,$2,now()+interval '15 minutes')",
        [digest(token), digest(csrf)],
      );
      await tx.query("INSERT INTO audit(event) VALUES('session.created')");
      await tx.query('COMMIT');
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    } finally {
      tx.release();
    }
    return { status: 200 as const, token, csrf };
  }
  async session(token: string) {
    const result = await this.db.query<{ csrf_hash: string }>(
      'SELECT csrf_hash FROM sessions WHERE token_hash=$1 AND NOT revoked AND expires_at>now()',
      [digest(token)],
    );
    return result.rows[0];
  }
  async revoke(token: string) {
    await this.db.query(
      'UPDATE sessions SET revoked=true WHERE token_hash=$1',
      [digest(token)],
    );
  }
  async mutate(token: string) {
    // Recheck validity inside the statement, not only in the HTTP guard.
    const result = await this.db.query(
      'UPDATE business SET value=value+1 WHERE id=1 AND EXISTS(SELECT 1 FROM sessions WHERE token_hash=$1 AND NOT revoked AND expires_at>now()) RETURNING value',
      [digest(token)],
    );
    return result.rowCount === 1;
  }
}
