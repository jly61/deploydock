import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from 'yaml';
import { z } from 'zod';
import { Rejected } from './runner.js';

export const pgImage = 'postgres:17.12-bookworm';
export const nodeImage = 'node:22.19.0-bookworm-slim';
export const fixturePassword = 'fixture_only_placeholder';
export const runLabel = 'io.deploydock.poc.run';
export const empty = z.object({}).strict();
const network = z.tuple([z.literal('default')]);
const rawSchema = z
  .object({
    services: z
      .object({
        app: z
          .object({
            build: z
              .object({
                context: z.string().min(1),
                dockerfile: z.string().min(1),
              })
              .strict(),
            depends_on: z
              .object({
                db: z
                  .object({ condition: z.literal('service_healthy') })
                  .strict(),
              })
              .strict(),
            networks: network,
          })
          .strict(),
        db: z
          .object({
            image: z.literal(pgImage),
            environment: z
              .object({
                POSTGRES_USER: z.literal('fixture'),
                POSTGRES_PASSWORD: z.literal(fixturePassword),
                POSTGRES_DB: z.literal('fixture'),
              })
              .strict(),
            volumes: z.tuple([z.literal('pgdata:/var/lib/postgresql/data')]),
            networks: network,
            healthcheck: z
              .object({
                test: z.tuple([
                  z.literal('CMD'),
                  z.literal('pg_isready'),
                  z.literal('-U'),
                  z.literal('fixture'),
                  z.literal('-d'),
                  z.literal('fixture'),
                ]),
                interval: z.literal('2s'),
                timeout: z.literal('3s'),
                retries: z.literal(30),
              })
              .strict(),
          })
          .strict(),
      })
      .strict(),
    networks: z.object({ default: empty }).strict(),
    volumes: z.object({ pgdata: empty }).strict(),
  })
  .strict();
export type Spec = z.infer<typeof rawSchema>;
export function projectKey(value: string): string {
  if (!/^ddm002-[a-f0-9]{16}-[ab]$/.test(value))
    throw new Rejected('PROJECT_KEY');
  return value;
}
export function parseRaw(text: string): Spec {
  if (Buffer.byteLength(text) > 32_768) throw new Rejected('YAML_SIZE');
  const doc = parseDocument(text, {
    uniqueKeys: true,
    schema: 'core',
    strict: true,
  });
  if (
    doc.errors.length ||
    doc.warnings.length ||
    doc.directives?.yaml.explicit ||
    Object.keys(doc.directives?.tags ?? {}).some((tag) => tag !== '!!')
  )
    throw new Rejected('YAML_PARSE');
  let count = 0;
  function walk(node: unknown, depth: number): void {
    if (++count > 512 || depth > 20) throw new Rejected('YAML_COMPLEXITY');
    if (isAlias(node)) throw new Rejected('YAML_ALIAS');
    if (isPair(node)) {
      walk(node.key, depth + 1);
      walk(node.value, depth + 1);
    } else if (isMap(node) || isSeq(node)) {
      if (node.tag || node.anchor) throw new Rejected('YAML_TAG_ANCHOR');
      for (const item of node.items) walk(item, depth + 1);
    } else if (isScalar(node)) {
      if (node.tag || node.anchor) throw new Rejected('YAML_TAG_ANCHOR');
      if (
        typeof node.value === 'string' &&
        (node.value.includes('$') || node.value.includes('\0'))
      )
        throw new Rejected('INTERPOLATION');
    }
  }
  walk(doc.contents, 0);
  const parsed = rawSchema.safeParse(doc.toJS({ maxAliasCount: 0 }));
  if (!parsed.success) throw new Rejected('UNSUPPORTED_COMPOSE');
  return parsed.data;
}
export async function confined(
  root: string,
  relative: string,
): Promise<string> {
  if (
    path.isAbsolute(relative) ||
    relative.includes('\\') ||
    relative.split('/').some((p) => p === '..' || p === '') ||
    relative.includes('$')
  )
    throw new Rejected('PATH');
  const base = await realpath(root);
  let current = base;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new Rejected('SYMLINK');
  }
  const actual = await realpath(current);
  if (actual !== base && !actual.startsWith(base + path.sep))
    throw new Rejected('PATH_ESCAPE');
  return actual;
}
export async function validateTree(root: string, spec: Spec): Promise<void> {
  const context = await confined(root, spec.services.app.build.context);
  const dockerfile = await confined(
    context,
    spec.services.app.build.dockerfile,
  );
  if (
    !(await lstat(context)).isDirectory() ||
    !(await lstat(dockerfile)).isFile()
  )
    throw new Rejected('BUILD_PATH');
  let count = 0;
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (++count > 100) throw new Rejected('TREE_SIZE');
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory()))
        throw new Rejected('TREE_SYMLINK');
      if (entry.name.startsWith('.env') || entry.name === 'node_modules')
        throw new Rejected('UNAPPROVED_FILE');
      if (entry.isDirectory()) await visit(path.join(directory, entry.name));
    }
  }
  await visit(context);
  // Only the reviewed fixture is executable in this PoC. No claim to sandbox Dockerfiles.
  const expectedDockerfile = `FROM ${nodeImage}\nWORKDIR /fixture\nCOPY package.json package-lock.json ./\nRUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund\nCOPY server.mjs probe.mjs ./\nUSER node\nHEALTHCHECK --interval=2s --timeout=3s --retries=30 CMD ["node", "probe.mjs", "health"]\nCMD ["node", "server.mjs"]\n`;
  if ((await readFile(dockerfile, 'utf8')) !== expectedDockerfile)
    throw new Rejected('UNREVIEWED_DOCKERFILE');
}
export function controlled(spec: Spec, key: string, runId: string) {
  projectKey(key);
  if (key !== `ddm002-${runId}-a` && key !== `ddm002-${runId}-b`)
    throw new Rejected('RUN_KEY');
  const labels = { [runLabel]: runId };
  return {
    name: key,
    services: {
      app: { ...spec.services.app, labels },
      db: { ...spec.services.db, labels },
    },
    networks: { default: { labels } },
    volumes: { pgdata: { labels } },
  };
}
export function expectedEffective(
  spec: Spec,
  key: string,
  runId: string,
  root: string,
) {
  const model = controlled(spec, key, runId);
  return {
    ...model,
    services: {
      app: {
        ...model.services.app,
        command: null,
        entrypoint: null,
        build: {
          context: path.resolve(root, spec.services.app.build.context),
          dockerfile: spec.services.app.build.dockerfile,
        },
        depends_on: { db: { condition: 'service_healthy', required: true } },
        networks: { default: null },
      },
      db: {
        ...model.services.db,
        command: null,
        entrypoint: null,
        networks: { default: null },
        volumes: [
          {
            type: 'volume',
            source: 'pgdata',
            target: '/var/lib/postgresql/data',
            volume: {},
          },
        ],
      },
    },
    networks: {
      default: { ...model.networks.default, ipam: {}, name: `${key}_default` },
    },
    volumes: { pgdata: { ...model.volumes.pgdata, name: `${key}_pgdata` } },
  };
}
export function validateEffective(
  value: unknown,
  spec: Spec,
  key: string,
  runId: string,
  root: string,
): void {
  if (!isDeepStrictEqual(value, expectedEffective(spec, key, runId, root)))
    throw new Rejected('EFFECTIVE_MODEL');
}
