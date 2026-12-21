import { Pool } from 'pg';

export interface DatabaseProbe {
  check(): Promise<boolean>;
  close(): Promise<void>;
}

export function createDatabase(connectionString: string): DatabaseProbe {
  const pool = new Pool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 1500,
    query_timeout: 1500,
    statement_timeout: 1500,
    idleTimeoutMillis: 5000,
  });
  // Idle connections can fail during PG restarts; subsequent probes reconnect.
  pool.on('error', () => {});
  return {
    async check() {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
    async close() {
      await pool.end();
    },
  };
}
