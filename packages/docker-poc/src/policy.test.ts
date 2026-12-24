import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { Adapter } from './adapter.js';
import { Docker, authorizeDesktop } from './docker.js';
import {
  confined,
  expectedEffective,
  parseRaw,
  projectKey,
  validateEffective,
  validateTree,
} from './policy.js';
import { minimalEnvironment, runProcess, requireSuccess } from './runner.js';

const fixture = fileURLToPath(
  new URL('../../../tests/fixtures/m0-02/', import.meta.url),
);
const valid = await readFile(path.join(fixture, 'compose.yaml'), 'utf8');
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function directory() {
  const root = await mkdtemp(path.join(tmpdir(), 'ddm002-unit-'));
  roots.push(root);
  return root;
}
const invalid: [string, (model: Record<string, unknown>) => unknown][] = [];
const serviceFields: Record<string, unknown> = {
  privileged: true,
  devices: ['/dev/null'],
  volumes: ['/var/run/docker.sock:/var/run/docker.sock'],
  network_mode: 'host',
  pid: 'host',
  ipc: 'host',
  cap_add: ['SYS_ADMIN'],
  security_opt: ['seccomp=unconfined'],
  container_name: 'global',
  ports: ['8080:8080'],
  labels: { 'io.deploydock.poc.run': 'fake' },
  env_file: '../secret',
  extends: { file: '../secret' },
  unknown: true,
  command: ['sh', '-c', 'echo injection'],
  secrets: ['secret'],
  configs: ['config'],
  build: 'https://example.invalid/repo.git',
};
for (const [field, value] of Object.entries(serviceFields))
  invalid.push([
    field,
    (model) => {
      const services = model.services as Record<
        string,
        Record<string, unknown>
      >;
      services.app = { ...services.app, [field]: value };
      return model;
    },
  ]);
invalid.push(
  ['include', (m) => ({ ...m, include: ['../secret'] })],
  [
    'volume external',
    (m) => ({ ...m, volumes: { pgdata: { external: true } } }),
  ],
  [
    'volume global name',
    (m) => ({ ...m, volumes: { pgdata: { name: 'global' } } }),
  ],
  [
    'driver opts',
    (m) => ({ ...m, volumes: { pgdata: { driver_opts: { device: '/etc' } } } }),
  ],
  [
    'network external',
    (m) => ({ ...m, networks: { default: { external: true } } }),
  ],
  [
    'network global name',
    (m) => ({ ...m, networks: { default: { name: 'global' } } }),
  ],
);

describe('raw Compose gate', () => {
  it('accepts the explicit safe subset', () =>
    expect(parseRaw(valid).services.db.image).toBe('postgres:17.12-bookworm'));
  it.each(invalid)(
    'rejects %s before ANY Docker call',
    async (_name, change) => {
      const root = await directory();
      const key = 'ddm002-0123456789abcdef-a';
      const dir = path.join(root, key);
      await cp(fixture, dir, { recursive: true });
      await writeFile(
        path.join(dir, 'compose.yaml'),
        stringify(change(structuredClone(parseRaw(valid)))),
      );
      const runner = vi.fn();
      const adapter = new Adapter(
        new Docker('/docker', root, root, 'desktop-linux', runner),
        '0123456789abcdef',
      );
      await expect(adapter.register(key, dir)).rejects.toThrow();
      expect(runner).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['duplicate keys', 'services: {}\nservices: {}'],
    ['alias', 'a: &anchor 1\nb: *anchor'],
    ['tag', 'services: !custom {}'],
    ['explicit tag', 'services: !!map {}'],
    ['multiple documents', valid + '\n---\n{}'],
    ['interpolation', valid.replace('postgres:17.12-bookworm', '${IMAGE}')],
    [
      'env substitution',
      valid.replace('fixture_only_placeholder', '$PASSWORD'),
    ],
    ['merge key', 'a: &a {}\nservices:\n  <<: *a'],
    ['version directive', '%YAML 1.1\n---\n' + valid],
    ['oversize', 'x'.repeat(32769)],
    ['deep nesting', 'x: '.repeat(30) + '0'],
    [
      'too many nodes',
      Array.from({ length: 600 }, (_, i) => `key${i}: value`).join('\n'),
    ],
  ])('rejects YAML %s', (_name, text) =>
    expect(() => parseRaw(text)).toThrow(),
  );
  it.each([
    'bad;touch foo',
    '../x',
    '--context=remote',
    'ddm002-0123456789abcdef-a\n',
    'ddm002-0123456789abcdef-c',
  ])('rejects project injection %s', (key) =>
    expect(() => projectKey(key)).toThrow(),
  );
});
describe('paths and normalized config', () => {
  it.each([
    '/etc',
    '../outside',
    'app/../../secret',
    'app\\secret',
    '${PATH}',
    'app//Dockerfile',
  ])('rejects path %s', async (value) => {
    const root = await directory();
    await expect(confined(root, value)).rejects.toThrow();
  });
  it('rejects a symlink anywhere in the context, including an otherwise unused file', async () => {
    const root = await directory();
    await cp(fixture, root, { recursive: true });
    await symlink('/etc', path.join(root, 'app', 'link'));
    await expect(validateTree(root, parseRaw(valid))).rejects.toThrow(
      'TREE_SYMLINK',
    );
    await expect(confined(root, 'app/link')).rejects.toThrow('SYMLINK');
  });
  it('rejects absolute or remote build context before Docker is invoked', async () => {
    const root = await directory();
    await cp(fixture, root, { recursive: true });
    const spec = parseRaw(valid);
    spec.services.app.build.context = 'https://example.invalid/repo';
    await expect(validateTree(root, spec)).rejects.toThrow();
  });
  it('accepts the reviewed tree and rejects an implicit env file / changed Dockerfile', async () => {
    const root = await directory();
    await cp(fixture, root, { recursive: true });
    await validateTree(root, parseRaw(valid));
    await writeFile(path.join(root, 'app', '.env'), 'SECRET=fixture');
    await expect(validateTree(root, parseRaw(valid))).rejects.toThrow(
      'UNAPPROVED_FILE',
    );
    await rm(path.join(root, 'app', '.env'));
    await writeFile(path.join(root, 'app', 'Dockerfile'), 'FROM unknown');
    await expect(validateTree(root, parseRaw(valid))).rejects.toThrow(
      'UNREVIEWED_DOCKERFILE',
    );
  });
  it('compares every effective field, resource name, path, environment and unknown key', () => {
    const spec = parseRaw(valid),
      key = 'ddm002-0123456789abcdef-a',
      root = '/fixture';
    const model = expectedEffective(spec, key, '0123456789abcdef', root);
    validateEffective(model, spec, key, '0123456789abcdef', root);
    for (const candidate of [
      { ...model, name: 'another' },
      { ...model, extra: true },
      { ...model, volumes: { pgdata: { name: 'foreign' } } },
      { ...model, networks: { default: { name: 'foreign' } } },
      {
        ...model,
        services: {
          ...model.services,
          app: {
            ...model.services.app,
            build: { context: '/etc', dockerfile: 'Dockerfile' },
          },
        },
      },
      {
        ...model,
        services: {
          ...model.services,
          db: {
            ...model.services.db,
            environment: { POSTGRES_PASSWORD: 'bad' },
          },
        },
      },
    ])
      expect(() =>
        validateEffective(candidate, spec, key, '0123456789abcdef', root),
      ).toThrow('EFFECTIVE_MODEL');
  });
});
describe('transport and target', () => {
  it('pins only the authorized local Desktop endpoint', () => {
    authorizeDesktop(
      'desktop-linux',
      'unix:///fixture/.docker/run/docker.sock',
      '/fixture',
      'darwin',
    );
    for (const endpoint of [
      'tcp://127.0.0.1:2375',
      'ssh://host',
      'unix:///var/run/docker.sock',
    ])
      expect(() =>
        authorizeDesktop('desktop-linux', endpoint, '/fixture', 'darwin'),
      ).toThrow();
    expect(() =>
      authorizeDesktop(
        'remote',
        'unix:///fixture/.docker/run/docker.sock',
        '/fixture',
        'darwin',
      ),
    ).toThrow();
    expect(() =>
      authorizeDesktop(
        'desktop-linux',
        'unix:///fixture/.docker/run/docker.sock',
        '/fixture',
        'linux',
      ),
    ).toThrow();
  });
  it('drops inherited Docker, Compose, shell and secrets environment', () => {
    const env = minimalEnvironment('/private');
    expect(Object.keys(env).sort()).toEqual([
      'COMPOSE_ANSI',
      'COMPOSE_DISABLE_ENV_FILE',
      'COMPOSE_PROGRESS',
      'HOME',
      'LANG',
      'PATH',
    ]);
    expect(env.COMPOSE_DISABLE_ENV_FILE).toBe('1');
  });
  it('passes metacharacters literally through argv without a shell', async () => {
    const cwd = await directory();
    const payload = '; echo hacked $(pwd) && /bin/sh';
    const result = await runProcess({
      executable: process.execPath,
      args: ['-e', 'process.stdout.write(process.argv[1])', payload],
      cwd,
      env: minimalEnvironment(cwd),
    });
    expect(requireSuccess(result)).toBe(payload);
  });
  it('bounds combined output and marks outcome unknown', async () => {
    const cwd = await directory();
    const result = await runProcess({
      executable: process.execPath,
      args: ['-e', 'process.stdout.write("x".repeat(10000))'],
      cwd,
      env: minimalEnvironment(cwd),
      maxBytes: 128,
    });
    expect(
      Buffer.byteLength(result.stdout + result.stderr),
    ).toBeLessThanOrEqual(128);
    expect(result.reason).toBe('OUTPUT_LIMIT');
    expect(result.outcome).toBe('unknown');
  });
  it('times out without retrying and preserves signal', async () => {
    const cwd = await directory();
    const result = await runProcess({
      executable: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      cwd,
      env: minimalEnvironment(cwd),
      timeoutMs: 100,
    });
    expect(result.reason).toBe('TIMEOUT');
    expect(result.outcome).toBe('unknown');
    expect(result.signal).toBeTruthy();
    expect(() => requireSuccess(result)).toThrow('UNKNOWN_TIMEOUT');
  });
  it('reports spawn errors and nonzero exit without exposing stderr', async () => {
    const cwd = await directory();
    const missing = await runProcess({
      executable: '/nonexistent/ddm002',
      args: [],
      cwd,
      env: minimalEnvironment(cwd),
    });
    expect(missing.reason).toBe('SPAWN_ERROR');
    const result = await runProcess({
      executable: process.execPath,
      args: ['-e', 'console.error("secret");process.exit(7)'],
      cwd,
      env: minimalEnvironment(cwd),
    });
    expect(result.code).toBe(7);
    expect(() => requireSuccess(result)).toThrow('COMMAND_FAILED');
  });
  it('rejects an unregistered project and arbitrary actions without runner calls', async () => {
    const root = await directory();
    await mkdir(path.join(root, 'unused'));
    const runner = vi.fn();
    const adapter = new Adapter(
      new Docker('/docker', root, root, 'desktop-linux', runner),
      '0123456789abcdef',
    );
    await expect(
      adapter.action('ddm002-0123456789abcdef-a', 'stop'),
    ).rejects.toThrow('UNKNOWN_PROJECT');
    await expect(
      adapter.action('ddm002-0123456789abcdef-a', 'stop; rm -rf /'),
    ).rejects.toThrow('ACTION');
    expect(runner).not.toHaveBeenCalled();
  });
});

it('redacts diagnostics and bounds them without exposing fixture credentials or paths', async () => {
  const { sanitizeDiagnostic } = await import('./docker.js');
  const value = sanitizeDiagnostic(
    'password=hidden token=hidden https://user:credential@example.invalid/path /private/run fixture_only_placeholder',
    '/private/run',
  );
  expect(value).not.toContain('hidden');
  expect(value).not.toContain('credential');
  expect(value).not.toContain('/private/run');
  expect(value).not.toContain('fixture_only_placeholder');
  expect(sanitizeDiagnostic('x'.repeat(2000), '/private/run')).toHaveLength(
    1500,
  );
});
