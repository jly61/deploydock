import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';
import { Pool } from 'pg';
import { connection, type Config } from './config.js';

export function pool(
  config: Config,
  role: 'postgres' | 'poc_runtime' | 'poc_queue' = 'poc_runtime',
  max = 2,
) {
  const result = new Pool({
    connectionString: connection(config, role),
    max,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statement_timeout: 5000,
    application_name: 'deploydock-m0-03',
  });
  // Connection loss is expected during the dedicated DB outage experiment.
  result.on('error', () => {});
  return result;
}
export async function verifyDatabase(
  config: Config,
  role: 'postgres' | 'poc_runtime' = 'postgres',
) {
  const db = pool(config, role);
  try {
    const result = await db.query<{ name: string; cluster: string }>(
      "SELECT current_database() AS name, current_setting('cluster_name') AS cluster",
    );
    if (
      result.rows[0]?.name !== config.database ||
      result.rows[0]?.cluster !== `ddm003-${config.runId}`
    ) {
      throw new Error('DATABASE_IDENTITY_MISMATCH');
    }
  } finally {
    await db.end();
  }
}
export function orm(config: Config) {
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString: connection(config, 'poc_runtime'),
      max: 1,
      connectionTimeoutMillis: 2000,
      idleTimeoutMillis: 1000,
      statement_timeout: 5000,
    }),
    transactionOptions: { maxWait: 5000, timeout: 10000 },
  });
}
export type Orm = ReturnType<typeof orm>;
export async function createJob(
  db: Orm,
  id: string,
  key: string,
  rollback = false,
) {
  return db.$transaction(async (tx) => {
    await tx.job.create({
      data: {
        id,
        conflictKey: key,
        input: { fixture: 'counted-write', revision: 'fixed-v1' },
      },
    });
    await tx.outbox.create({ data: { jobId: id } });
    if (rollback) throw new Error('INJECTED_ROLLBACK');
    return id;
  });
}
export type Claim = {
  id: string;
  owner: string;
  epoch: number;
  version: number;
};
export async function claim(
  db: Orm,
  id: string,
  owner: string,
  version: number,
  leaseSeconds = 30,
) {
  const rows = await db.$queryRaw<Claim[]>`
    UPDATE jobs SET state='Running', owner=${owner}, epoch=epoch+1, version=version+1,
      heartbeat_at=clock_timestamp(), lease_until=clock_timestamp()+make_interval(secs => ${leaseSeconds})
    WHERE id=${id}::uuid AND state='Queued' AND version=${version} AND owner IS NULL AND intent=false
    RETURNING id,owner,epoch,version`;
  return rows[0];
}
export async function heartbeat(db: Orm, token: Claim) {
  return db.$executeRaw`UPDATE jobs SET heartbeat_at=clock_timestamp(), lease_until=clock_timestamp()+interval '30 seconds'
    WHERE id=${token.id}::uuid AND owner=${token.owner} AND epoch=${token.epoch} AND version=${token.version}
      AND state='Running' AND lease_until>clock_timestamp()`;
}
export async function progress(db: Orm, token: Claim) {
  return db.$executeRaw`UPDATE jobs SET progress=progress+1
    WHERE id=${token.id}::uuid AND owner=${token.owner} AND epoch=${token.epoch} AND version=${token.version}
      AND state='Running' AND lease_until>clock_timestamp()`;
}
export async function intent(db: Orm, token: Claim) {
  return db.$executeRaw`UPDATE jobs SET intent=true
    WHERE id=${token.id}::uuid AND owner=${token.owner} AND epoch=${token.epoch} AND version=${token.version}
      AND state='Running' AND lease_until>clock_timestamp() AND intent=false`;
}
export async function succeed(db: Orm, token: Claim) {
  return db.$executeRaw`UPDATE jobs SET state='Succeeded',version=version+1
    WHERE id=${token.id}::uuid AND owner=${token.owner} AND epoch=${token.epoch} AND version=${token.version}
      AND state='Running' AND lease_until>clock_timestamp() AND intent=true`;
}
export async function reconcileExpired(db: Orm) {
  return db.$executeRaw`UPDATE jobs SET state='ReconciliationRequired',epoch=epoch+1,version=version+1
    WHERE state='Running' AND lease_until<=clock_timestamp()`;
}
