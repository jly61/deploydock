import { expect, it, vi, afterEach } from 'vitest';
import { mkdtemp, cp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { verifyOwnership, identity } from './resources.js';
import type { Inventory } from './resources.js';
import { runLabel, expectedEffective, parseRaw } from './policy.js';
import { Adapter } from './adapter.js';
import { Docker } from './docker.js';
import type { Command, Result } from './runner.js';

const run = '0123456789abcdef';
const key = `ddm002-${run}-a`;
function inventory(): Inventory {
  const labels = { [runLabel]: run, 'com.docker.compose.project': key };
  return {
    containers: ['app', 'db'].map((service, i) => ({
      id: String(i + 1).repeat(64),
      name: `/${key}-${service}-1`,
      labels: { ...labels, 'com.docker.compose.service': service },
      state: 'running',
      health: 'healthy',
      startedAt: 'fixture-start',
      restartCount: 0,
      image: 'sha256:fixture',
      networks: {
        [`${key}_default`]: {
          NetworkID: '3'.repeat(64),
          IPAddress: `172.30.0.${i + 2}`,
        },
      },
      mounts:
        service === 'db'
          ? [
              {
                Type: 'volume',
                Name: `${key}_pgdata`,
                Destination: '/var/lib/postgresql/data',
              },
            ]
          : [],
      privileged: false,
      networkMode: `${key}_default`,
      pidMode: '',
      ipcMode: 'private',
      ports: {},
    })),
    network: {
      id: '3'.repeat(64),
      name: `${key}_default`,
      labels,
      created: 'fixture-date',
      driver: 'bridge',
      internal: false,
      containers: { ['1'.repeat(64)]: {}, ['2'.repeat(64)]: {} },
    },
    volume: {
      name: `${key}_pgdata`,
      labels,
      created: 'fixture-date',
      driver: 'local',
      options: null,
    },
  };
}
it('verifies labels, names, identities, attachments, mounts and state separately', () => {
  const value = inventory();
  verifyOwnership(value, key, run, identity(value));
  value.containers.forEach((c) => {
    c.state = 'exited';
    c.networks = {};
  });
  value.network.containers = {};
  verifyOwnership(value, key, run, identity(value));
});
const mutations: [string, (value: Inventory) => void][] = [
  [
    'forged project label',
    (v) => {
      v.volume.labels['com.docker.compose.project'] = 'foreign';
    },
  ],
  [
    'forged run label',
    (v) => {
      v.network.labels[runLabel] = 'foreign';
    },
  ],
  [
    'cross-project IDs even with matching labels',
    (v) => {
      const c = v.containers[0];
      if (c) c.id = '9'.repeat(64);
    },
  ],
  [
    'same name recreated volume',
    (v) => {
      v.volume.created = 'different';
    },
  ],
  [
    'same name recreated network',
    (v) => {
      v.network.id = '8'.repeat(64);
    },
  ],
  [
    'foreign network member',
    (v) => {
      v.network.containers['9'.repeat(64)] = {};
    },
  ],
  [
    'missing container',
    (v) => {
      v.containers.pop();
    },
  ],
  [
    'host bind',
    (v) => {
      v.containers[0]?.mounts.push({ Type: 'bind', Destination: '/etc' });
    },
  ],
  [
    'privileged',
    (v) => {
      const c = v.containers[0];
      if (c) c.privileged = true;
    },
  ],
  [
    'host port',
    (v) => {
      const c = v.containers[0];
      if (c) c.ports = { '8080/tcp': [{ HostPort: '8080' }] };
    },
  ],
  [
    'host pid',
    (v) => {
      const c = v.containers[0];
      if (c) c.pidMode = 'host';
    },
  ],
  [
    'wrong network',
    (v) => {
      const c = v.containers[0];
      if (c)
        c.networks = {
          foreign: { NetworkID: 'foreign', IPAddress: '1.1.1.1' },
        };
    },
  ],
  [
    'volume driver options',
    (v) => {
      v.volume.options = { device: '/etc' };
    },
  ],
];
it.each(mutations)('rejects %s', (name, mutate) => {
  const initial = inventory();
  const value = structuredClone(initial);
  mutate(value);
  expect(() => verifyOwnership(value, key, run, identity(initial))).toThrow();
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
function result(stdout = ''): Result {
  return {
    stdout,
    stderr: '',
    code: 0,
    signal: null,
    outcome: 'completed',
    reason: 'EXIT',
  };
}
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'ddm002-adapter-unit-'));
  roots.push(root);
  const dir = path.join(root, key);
  await cp(
    fileURLToPath(new URL('../../../tests/fixtures/m0-02/', import.meta.url)),
    dir,
    { recursive: true },
  );
  const spec = parseRaw(await readFile(path.join(dir, 'compose.yaml'), 'utf8'));
  let created = false,
    collision = false,
    unknownUp = false;
  const current = inventory();
  const runner = vi.fn(async (command: Command): Promise<Result> => {
    const args = command.args.slice(4);
    if (args[0] === 'compose') {
      if (args.includes('config'))
        return result(JSON.stringify(expectedEffective(spec, key, run, dir)));
      if (args.includes('up')) {
        if (unknownUp)
          return {
            ...result(),
            outcome: 'unknown',
            reason: 'TIMEOUT',
            code: null,
            signal: 'SIGTERM',
          };
        created = true;
        return result();
      }
      if (args.includes('stop')) {
        current.containers.forEach((c) => {
          c.state = 'exited';
          c.networks = {};
        });
        current.network.containers = {};
        return result();
      }
      if (args.includes('logs'))
        return result('app | fixture.ready\napp | password=do-not-expose\n');
      throw new Error('Unexpected compose action');
    }
    if (args[1] === 'ls') {
      if (!created)
        return result(collision && args[0] === 'volume' ? 'stranger\n' : '');
      if (args[0] === 'container')
        return result(current.containers.map((c) => c.id).join('\n'));
      if (args[0] === 'network') return result(current.network.id);
      if (args[0] === 'volume') return result(current.volume.name);
    }
    if (args[1] === 'inspect') {
      if (args[0] === 'container')
        return result(
          JSON.stringify(current.containers.find((c) => c.id === args.at(-1))),
        );
      if (args[0] === 'network') return result(JSON.stringify(current.network));
      if (args[0] === 'volume') return result(JSON.stringify(current.volume));
    }
    throw new Error('Unexpected command');
  });
  const adapter = new Adapter(
    new Docker(
      '/fixed/docker',
      path.join(root, 'config'),
      root,
      'desktop-linux',
      runner,
    ),
    run,
  );
  return {
    adapter,
    root,
    dir,
    current,
    runner,
    collision: () => {
      collision = true;
    },
    unknownUp: () => {
      unknownUp = true;
    },
  };
}
it('refuses existing stranger resources without up', async () => {
  const s = await setup();
  s.collision();
  await expect(s.adapter.register(key, s.dir)).rejects.toThrow(
    'EXISTING_RESOURCE',
  );
  expect(s.runner.mock.calls.every(([c]) => !c.args.includes('up'))).toBe(true);
});
it('rejects cross-project ID and forged-label recreation before mutating runner invocation', async () => {
  const s = await setup();
  await s.adapter.register(key, s.dir);
  await s.adapter.up(key);
  s.runner.mockClear();
  await expect(
    s.adapter.action(key, 'stop', ['7'.repeat(64), '8'.repeat(64)]),
  ).rejects.toThrow('CROSS_PROJECT_ID');
  expect(s.runner.mock.calls.every(([c]) => !c.args.includes('stop'))).toBe(
    true,
  );
  const c = s.current.containers[0];
  if (c) c.id = '7'.repeat(64);
  delete s.current.network.containers['1'.repeat(64)];
  s.current.network.containers['7'.repeat(64)] = {};
  await expect(s.adapter.action(key, 'stop')).rejects.toThrow(
    'RESOURCE_ID_CHANGED',
  );
  expect(s.runner.mock.calls.every(([c]) => !c.args.includes('stop'))).toBe(
    true,
  );
});
it('pins argv/config/env, limits logs, verifies post-action state, keeps ledger immutable', async () => {
  const s = await setup();
  await s.adapter.register(key, s.dir);
  await s.adapter.up(key);
  expect(await s.adapter.logs(key)).toEqual(['fixture.ready', '[redacted]']);
  const stopped = await s.adapter.action(key, 'stop');
  expect(stopped.containers.every((c) => c.state === 'exited')).toBe(true);
  const up = s.runner.mock.calls.find(([c]) => c.args.includes('up'))?.[0];
  expect(up?.executable).toBe('/fixed/docker');
  expect(up?.args).toEqual([
    '--config',
    path.join(s.root, 'config'),
    '--context',
    'desktop-linux',
    'compose',
    '--project-name',
    key,
    '--project-directory',
    s.dir,
    '--env-file',
    path.join(s.dir, 'empty.env'),
    '-f',
    path.join(s.dir, 'controlled.json'),
    'up',
    '-d',
    '--build',
    '--wait',
    '--wait-timeout',
    '90',
  ]);
  expect(up?.env.DOCKER_HOST).toBeUndefined();
  expect(up?.env.COMPOSE_FILE).toBeUndefined();
});
it('unknown timeout prevents automatic rerun or subsequent stop', async () => {
  const s = await setup();
  await s.adapter.register(key, s.dir);
  s.unknownUp();
  await expect(s.adapter.up(key)).rejects.toThrow('UNKNOWN_TIMEOUT');
  const count = s.runner.mock.calls.length;
  await expect(s.adapter.up(key)).rejects.toThrow('UNKNOWN_PROJECT');
  await expect(s.adapter.action(key, 'stop')).rejects.toThrow(
    'UNKNOWN_PROJECT',
  );
  expect(s.runner).toHaveBeenCalledTimes(count);
});

it('fails closed if effective config contains an unapproved field, before up', async () => {
  const s = await setup();
  const previous = s.runner.getMockImplementation();
  if (!previous) throw new Error('Missing test runner');
  s.runner.mockImplementation(async (command) => {
    const result = await previous(command);
    if (command.args.includes('config') && command.args.includes('--format')) {
      const model: Record<string, unknown> = JSON.parse(result.stdout);
      model.unapproved = true;
      return { ...result, stdout: JSON.stringify(model) };
    }
    return result;
  });
  await expect(s.adapter.register(key, s.dir)).rejects.toThrow(
    'EFFECTIVE_MODEL',
  );
  expect(s.runner.mock.calls.every(([c]) => !c.args.includes('up'))).toBe(true);
});
it('rejects modified generated config and build files before side effects', async () => {
  const { writeFile } = await import('node:fs/promises');
  const s = await setup();
  await s.adapter.register(key, s.dir);
  await s.adapter.up(key);
  s.runner.mockClear();
  await writeFile(path.join(s.dir, 'controlled.json'), '{}');
  await expect(s.adapter.action(key, 'stop')).rejects.toThrow('CONFIG_CHANGED');
  expect(s.runner).not.toHaveBeenCalled();
  await writeFile(
    path.join(s.dir, 'app', 'probe.mjs'),
    'throw new Error("changed")',
  );
  await expect(s.adapter.action(key, 'stop')).rejects.toThrow(
    'WORKTREE_CHANGED',
  );
  expect(s.runner).not.toHaveBeenCalled();
});

it('rejects duplicate IDs without invoking stop', async () => {
  const s = await setup();
  await s.adapter.register(key, s.dir);
  await s.adapter.up(key);
  s.runner.mockClear();
  await expect(
    s.adapter.action(key, 'stop', ['1'.repeat(64), '1'.repeat(64)]),
  ).rejects.toThrow('CROSS_PROJECT_ID');
  expect(s.runner.mock.calls.every(([c]) => !c.args.includes('stop'))).toBe(
    true,
  );
});
it.each(['up', 'stop'])(
  'freezes after successful %s with failed post-inspect',
  async (action) => {
    const s = await setup();
    await s.adapter.register(key, s.dir);
    if (action === 'stop') await s.adapter.up(key);
    const previous = s.runner.getMockImplementation();
    if (!previous) throw new Error('Missing runner');
    let mutated = false;
    s.runner.mockImplementation(async (command) => {
      const output = await previous(command);
      if (command.args.includes(action)) mutated = true;
      if (mutated && command.args.includes('inspect')) return result('{}');
      return output;
    });
    await expect(
      action === 'up' ? s.adapter.up(key) : s.adapter.action(key, 'stop'),
    ).rejects.toThrow();
    const count = s.runner.mock.calls.length;
    await expect(s.adapter.up(key)).rejects.toThrow('UNKNOWN_PROJECT');
    await expect(s.adapter.action(key, 'stop')).rejects.toThrow(
      'UNKNOWN_PROJECT',
    );
    expect(s.runner).toHaveBeenCalledTimes(count);
  },
);
