import { readFileSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { z } from 'zod';

export const configSchema = z
  .object({
    runId: z.string().regex(/^[a-f0-9]{16}$/),
    port: z.number().int().min(1024).max(65535),
    password: z.string().regex(/^[a-f0-9]{48}$/),
    containerId: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type Config = z.infer<typeof configSchema> & {
  root: string;
  database: string;
};
export function loadConfig(): Config {
  if (
    hostname() !== 'deploydock-test' ||
    process.platform !== 'linux' ||
    process.arch !== 'arm64' ||
    process.getuid?.() !== 1000
  ) {
    throw new Error('UNAUTHORIZED_HOST');
  }
  const path = process.env.M003_CONFIG ?? '';
  if (
    !/^\/home\/ubuntu\/deploydock-m0-03\/run-[a-f0-9]{16}\/config.json$/.test(
      path,
    ) ||
    realpathSync(path) !== path
  ) {
    throw new Error('UNAUTHORIZED_CONFIG_PATH');
  }
  const config = configSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  const root = `/home/ubuntu/deploydock-m0-03/run-${config.runId}`;
  if (path !== `${root}/config.json`) throw new Error('RUN_MISMATCH');
  return { ...config, root, database: `ddm003_${config.runId}` };
}
export function connection(
  config: Config,
  role: 'postgres' | 'poc_runtime' | 'poc_queue',
) {
  return `postgresql://${role}:${config.password}@127.0.0.1:${config.port}/${config.database}`;
}
export const payloadSchema = z
  .object({ jobId: z.uuid(), schemaVersion: z.literal(1) })
  .strict();
