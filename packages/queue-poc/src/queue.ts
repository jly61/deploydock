import { PgBoss } from 'pg-boss';
import { connection, type Config } from './config.js';
export const queueName = 'fixture-write';
export async function queue(config: Config, migrate = false) {
  const boss = new PgBoss({
    connectionString: connection(config, migrate ? 'postgres' : 'poc_queue'),
    schema: 'm003_queue',
    max: 2,
    connectionTimeoutMillis: 2000,
    migrate,
    supervise: false,
    monitorIntervalSeconds: 1,
    schedule: false,
  });
  boss.on('error', () => {});
  await boss.start();
  return boss;
}
