import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  readFile,
  realpath,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { Docker, sanitizeDiagnostic } from '../docker.js';
import { minimalEnvironment, requireSuccess, runProcess } from '../runner.js';
import { inspect, type Identity } from '../resources.js';
import { runLabel } from '../policy.js';
import { artifactSchema, capacity, type Artifact } from './model.js';
export const subnetsSchema = z
  .object({
    control: z.string().regex(/^10\.240\.\d+\.\d+\/28$/),
    primary: z.string().regex(/^10\.240\.\d+\.\d+\/28$/),
    peer: z.string().regex(/^10\.240\.\d+\.\d+\/28$/),
  })
  .strict();
export const configSchema = z
  .object({
    runId: z.string().regex(/^[a-f0-9]{16}$/),
    port: z.number().int().min(1024).max(65535),
    password: z.string().regex(/^[a-f0-9]{48}$/),
    controlId: z.string().regex(/^[a-f0-9]{64}$/),
    subnets: subnetsSchema,
    artifacts: z.object({ A: artifactSchema, B: artifactSchema }),
  })
  .strict();
export type Config = z.infer<typeof configSchema>;
export function guard(root: string) {
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'arm64');
  assert.equal(hostname(), 'deploydock-test');
  assert.equal(process.getuid?.(), 1000);
  assert.match(root, /^\/home\/ubuntu\/deploydock-m0-04\/run-[a-f0-9]{16}$/);
  for (const name of [
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'DOCKER_TLS_VERIFY',
    'DOCKER_CERT_PATH',
  ])
    assert.equal(process.env[name], undefined);
}
export async function load(root: string) {
  guard(root);
  assert.equal(await realpath(root), root);
  const config = configSchema.parse(
    JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8')),
  );
  assert.equal(root, `/home/ubuntu/deploydock-m0-04/run-${config.runId}`);
  return config;
}
export async function save(root: string, name: string, value: unknown) {
  await writeFile(
    path.join(root, name),
    JSON.stringify(value, null, 2) + '\n',
    { mode: 0o600 },
  );
}
export async function disk(root: string) {
  const s = await statfs(root);
  return s.bavail * s.bsize;
}
export async function requireCapacity(root: string, minimum?: number) {
  capacity(await disk(root), minimum);
}
export async function command(
  root: string,
  executable: string,
  args: string[],
  timeoutMs = 30000,
) {
  return runProcess({
    executable,
    args,
    cwd: root,
    env: minimalEnvironment(root),
    timeoutMs,
    maxBytes: 128 * 1024,
  });
}
export function docker(root: string) {
  guard(root);
  return new Docker(
    '/usr/bin/docker',
    path.join(root, 'docker-config'),
    root,
    'default',
    async (c) => {
      const r = await runProcess({
        ...c,
        executable: '/usr/bin/sudo',
        args: ['-n', '/usr/bin/docker', ...c.args],
      });
      await appendFile(
        path.join(root, 'commands.jsonl'),
        JSON.stringify({
          at: new Date().toISOString(),
          pid: process.pid,
          args: c.args,
          code: r.code,
          signal: r.signal,
          reason: r.reason,
          ...(r.code !== 0
            ? { diagnostic: sanitizeDiagnostic(r.stderr, root) }
            : {}),
        }) + '\n',
      );
      return r;
    },
  );
}
export async function initDocker(root: string) {
  guard(root);
  await mkdir(path.join(root, 'docker-config'));
  await writeFile(path.join(root, 'docker-config/config.json'), '{}');
  const d = docker(root);
  const context = JSON.parse(
    await d.text(['context', 'inspect', 'default']),
  ) as { Endpoints: { docker: { Host: string } } }[];
  assert.equal(
    context[0]?.Endpoints.docker.Host,
    'unix:///var/run/docker.sock',
  );
  assert.equal(
    (
      await d.text(['info', '--format', '{{.OSType}} {{.Architecture}}'])
    ).trim(),
    'linux aarch64',
  );
  return d;
}
export const key = (c: Pick<Config, 'runId'>, side: string) =>
  `ddm004-${c.runId}-${side}`;
export function composeArgs(
  root: string,
  c: Config,
  side: string,
  version: string,
) {
  return [
    'compose',
    '--project-name',
    key(c, side),
    '--project-directory',
    root,
    '--env-file',
    path.join(root, 'empty.env'),
    '-f',
    path.join(root, `${side}-${version}.json`),
  ];
}
export async function writeCompose(
  root: string,
  c: Config,
  side: string,
  artifact: Artifact,
) {
  const labels = { [runLabel]: c.runId };
  const value = {
    services: {
      app: {
        image: artifact.image,
        pull_policy: 'never',
        labels,
        init: true,
        user: '1000:1000',
        read_only: true,
        cap_drop: ['ALL'],
        security_opt: ['no-new-privileges:true'],
        mem_limit: '128m',
        cpus: 0.5,
        pids_limit: 64,
        logging: {
          driver: 'json-file',
          options: { 'max-size': '1m', 'max-file': '1' },
        },
        healthcheck: {
          test: [
            'CMD',
            'node',
            '-e',
            "fetch('http://127.0.0.1:3000').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))",
          ],
          interval: '1s',
          timeout: '2s',
          retries: 20,
        },
      },
      db: {
        image: artifact.databaseImage,
        pull_policy: 'never',
        labels,
        environment: {
          POSTGRES_PASSWORD: 'poc-only-not-production',
          POSTGRES_DB: 'fixture',
        },
        volumes: ['pgdata:/var/lib/postgresql/data'],
        mem_limit: '256m',
        cpus: 0.5,
        pids_limit: 128,
        logging: {
          driver: 'json-file',
          options: { 'max-size': '1m', 'max-file': '1' },
        },
        healthcheck: {
          test: ['CMD', 'pg_isready', '-U', 'postgres', '-d', 'fixture'],
          interval: '1s',
          timeout: '2s',
          retries: 20,
        },
      },
    },
    networks: {
      default: {
        labels,
        ipam: {
          config: [
            { subnet: c.subnets[side === 'primary' ? 'primary' : 'peer'] },
          ],
        },
      },
    },
    volumes: { pgdata: { labels } },
  };
  await save(root, `${side}-${artifact.version}.json`, value);
}
export async function observe(
  root: string,
  c: Config,
  side: string,
  known?: Identity,
) {
  const d = docker(root);
  const inv = await inspect(d, key(c, side), c.runId, known);
  const app = inv.containers.find(
    (x) => x.labels['com.docker.compose.service'] === 'app',
  );
  const db = inv.containers.find(
    (x) => x.labels['com.docker.compose.service'] === 'db',
  );
  assert.ok(app && db);
  const body = JSON.parse(
    await d.text([
      'exec',
      app.id,
      'node',
      '-e',
      "fetch('http://127.0.0.1:3000').then(async r=>{if(!r.ok)process.exit(1);console.log(await r.text())}).catch(()=>process.exit(1))",
    ]),
  ) as { version: string; databaseReachable: boolean };
  const data = (
    await d.text([
      'exec',
      db.id,
      'psql',
      '-U',
      'postgres',
      '-d',
      'fixture',
      '-Atc',
      'SELECT marker FROM markers ORDER BY marker',
    ])
  )
    .trim()
    .split('\n');
  return {
    inventory: inv,
    version: body.version,
    databaseReachable: body.databaseReachable,
    data,
  };
}
export function healthy(
  observation: Awaited<ReturnType<typeof observe>>,
  artifact: Artifact,
) {
  return (
    observation.version === artifact.version &&
    observation.databaseReachable &&
    observation.inventory.containers.every(
      (c) =>
        c.health === 'healthy' &&
        c.state === 'running' &&
        c.image ===
          (c.labels['com.docker.compose.service'] === 'app'
            ? artifact.image
            : artifact.databaseImage),
    )
  );
}
export async function ownedControl(root: string, c: Config) {
  const d = docker(root);
  assert.equal(
    (
      await d.text([
        'inspect',
        '--format',
        '{{.Name}} {{index .Config.Labels "io.deploydock.poc.run"}}',
        c.controlId,
      ])
    ).trim(),
    `/${key(c, 'control')} ${c.runId}`,
  );
  return d;
}
export async function git(root: string, args: string[]) {
  return requireSuccess(await command(root, '/usr/bin/git', args));
}
