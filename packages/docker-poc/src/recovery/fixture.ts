import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { requireSuccess } from '../runner.js';
import { runLabel } from '../policy.js';
import { assertAbsent, inspect } from '../resources.js';
import { database } from './db.js';
import {
  command,
  composeArgs,
  docker,
  git,
  initDocker,
  key,
  save,
  subnetsSchema,
  writeCompose,
  type Config,
} from './io.js';
import type { Artifact } from './model.js';
export const nodeTag = 'node:22.19.0-bookworm-slim';
export const pgTag = 'postgres:17.12-bookworm';
export async function setup(root: string, repo: string, runId: string) {
  const d = await initDocker(root);
  await save(root, 'environment.json', {
    node: process.version,
    architecture: process.arch,
    docker: (
      await d.text(['version', '--format', '{{.Server.Version}}'])
    ).trim(),
    compose: (await d.text(['compose', 'version', '--short'])).trim(),
    os: await readFile('/etc/os-release', 'utf8'),
  });
  await writeFile(`${root}/empty.env`, '');
  const before = {
    containers: await d.text([
      'ps',
      '-a',
      '--no-trunc',
      '--format',
      '{{.ID}} {{.Names}} {{.State}}',
    ]),
    networks: await d.text([
      'network',
      'ls',
      '--no-trunc',
      '--format',
      '{{.ID}} {{.Name}}',
    ]),
    volumes: await d.text(['volume', 'ls', '--format', '{{.Name}}']),
  };
  await save(root, 'before.json', before);
  const subnets = subnetsSchema.parse(
    JSON.parse(
      requireSuccess(
        await command(root, '/usr/bin/python3', [
          `${repo}/tests/fixtures/m0-04/select-subnets.py`,
        ]),
      ),
    ),
  );
  await save(root, 'subnets.json', subnets);
  const image = (tag: string) =>
    d
      .text(['image', 'inspect', '--format', '{{.Id}}', tag])
      .then((s) => s.trim());
  const nodeDigest = (
    await d.text([
      'image',
      'inspect',
      '--format',
      '{{index .RepoDigests 0}}',
      nodeTag,
    ])
  ).trim();
  assert.match(nodeDigest, /^node@sha256:[a-f0-9]{64}$/);
  await d.text(['pull', nodeDigest], 180000);
  assert.equal(await image(nodeDigest), await image(nodeTag));
  const pgDigest = (
    await d.text([
      'image',
      'inspect',
      '--format',
      '{{index .RepoDigests 0}}',
      pgTag,
    ])
  ).trim();
  assert.match(pgDigest, /^postgres@sha256:[a-f0-9]{64}$/);
  await d.text(['pull', pgDigest], 180000);
  await mkdir(`${root}/git`);
  await git(root, ['init', '--initial-branch=main', `${root}/git`]);
  await writeFile(
    `${root}/git/app.mjs`,
    await readFile(`${repo}/tests/fixtures/m0-04/app.mjs`),
  );
  await writeFile(
    `${root}/git/Dockerfile`,
    `FROM ${nodeTag}\nWORKDIR /app\nCOPY --chmod=0444 app.mjs version ./\nCMD ["node","app.mjs"]\n`,
  );
  const artifacts: Partial<Record<'A' | 'B', Artifact>> = {};
  for (const version of ['A', 'B'] as const) {
    await writeFile(`${root}/git/version`, version + '\n');
    await git(root, ['-C', `${root}/git`, 'add', '.']);
    await git(root, [
      '-C',
      `${root}/git`,
      '-c',
      'user.name=PoC',
      '-c',
      'user.email=poc@example.invalid',
      'commit',
      '-m',
      version,
    ]);
    const sha = (
      await git(root, ['-C', `${root}/git`, 'rev-parse', 'HEAD'])
    ).trim();
    const work = `${root}/work-${version}`;
    await git(root, [
      '-C',
      `${root}/git`,
      'worktree',
      'add',
      '--detach',
      work,
      sha,
    ]);
    const tag = `ddm004-${runId}:${version.toLowerCase()}`;
    assert.equal((await d.call(['image', 'inspect', tag])).code, 1);
    await d.text(
      [
        'build',
        '--pull=false',
        '--network=none',
        '--label',
        `${runLabel}=${runId}`,
        '-t',
        tag,
        work,
      ],
      120000,
    );
    artifacts[version] = {
      version,
      sha,
      image: await image(tag),
      tag,
      databaseImage: await image(pgDigest),
      configVersion: 'config-1',
      configDigests: { primary: '0'.repeat(64), peer: '0'.repeat(64) },
      pipelineVersion: 'pipeline-1',
      credentialVersion: 'fixture-1',
      compatibility: 'additive-v1',
    };
  }
  assert.ok(artifacts.A && artifacts.B);
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>((r) => server.close(() => r()));
  const password = randomBytes(24).toString('hex');
  await writeFile(
    `${root}/control.env`,
    `POSTGRES_PASSWORD=${password}\nPOSTGRES_DB=ddm004_${runId}\n`,
    { mode: 0o600 },
  );
  const name = `ddm004-${runId}-control`;
  // Unique generated names plus explicit absence checks; never adopt old resources.
  for (const [kind, n] of [
    ['container', name],
    ['network', `${name}-net`],
    ['volume', `${name}-data`],
  ]) {
    assert.equal((await d.call([kind ?? '', 'inspect', n ?? ''])).code, 1);
  }
  await d.text([
    'network',
    'create',
    '--label',
    `${runLabel}=${runId}`,
    '--subnet',
    subnets.control,
    `${name}-net`,
  ]);
  await d.text([
    'volume',
    'create',
    '--label',
    `${runLabel}=${runId}`,
    `${name}-data`,
  ]);
  const controlId = (
    await d.text([
      'create',
      '--name',
      name,
      '--label',
      `${runLabel}=${runId}`,
      '--network',
      `${name}-net`,
      '-p',
      `127.0.0.1:${port}:5432`,
      '--memory',
      '256m',
      '--cpus',
      '0.5',
      '--pids-limit',
      '128',
      '--log-opt',
      'max-size=1m',
      '--env-file',
      `${root}/control.env`,
      '--mount',
      `type=volume,src=${name}-data,dst=/var/lib/postgresql/data`,
      artifacts.A.databaseImage,
      '-c',
      `cluster_name=${name}`,
    ])
  ).trim();
  const c: Config = {
    runId,
    port,
    password,
    controlId,
    subnets,
    artifacts: { A: artifacts.A, B: artifacts.B },
  };
  await save(root, 'config.json', c);
  await d.text(['start', controlId]);
  const p = database(c);
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await p.query<{ cluster: string }>(
          "SELECT current_setting('cluster_name') AS cluster",
        );
        assert.equal(r.rows[0]?.cluster, name);
        ready = true;
        break;
      } catch {
        await delay(500);
      }
    }
    assert.ok(ready);
    await p.query(
      await readFile(`${repo}/tests/fixtures/m0-04/schema.sql`, 'utf8'),
    );
  } finally {
    await p.end();
  }
  for (const side of ['primary', 'peer']) {
    await assertAbsent(d, key(c, side));
    for (const artifact of Object.values(c.artifacts)) {
      await writeCompose(root, c, side, artifact);
      const hash = createHash('sha256')
        .update(await readFile(`${root}/${side}-${artifact.version}.json`))
        .digest('hex');
      artifact.configDigests[side === 'primary' ? 'primary' : 'peer'] = hash;
    }
    await d.text(
      [
        ...composeArgs(root, c, side, 'A'),
        'up',
        '-d',
        '--no-build',
        '--pull',
        'never',
        '--wait',
        '--wait-timeout',
        '40',
      ],
      60000,
    );
    const inv = await inspect(d, key(c, side), runId);
    const db = inv.containers.find(
      (x) => x.labels['com.docker.compose.service'] === 'db',
    );
    assert.ok(db);
    await d.text([
      'exec',
      db.id,
      'psql',
      '-U',
      'postgres',
      '-d',
      'fixture',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      "CREATE TABLE markers(marker text PRIMARY KEY); INSERT INTO markers VALUES('old-A');",
    ]);
  }
  await save(root, 'config.json', c);
  await save(root, 'artifacts.json', {
    nodeDigest,
    pgDigest,
    artifacts: c.artifacts,
    branchHead: (
      await git(root, ['-C', `${root}/git`, 'rev-parse', 'HEAD'])
    ).trim(),
  });
  return c;
}
export async function sourceFailures(root: string, c: Config) {
  const missing = await command(root, '/usr/bin/git', [
    '-C',
    `${root}/git`,
    'cat-file',
    '-e',
    '0000000000000000000000000000000000000001^{commit}',
  ]);
  assert.notEqual(missing.code, 0);
  const d = docker(root);
  await mkdir(`${root}/bad-build`);
  await writeFile(
    `${root}/bad-build/Dockerfile`,
    `FROM ${c.artifacts.A.tag}\nRUN exit 23\n`,
  );
  const failed = await d.call(
    ['build', '--network=none', '--pull=false', `${root}/bad-build`],
    60000,
  );
  assert.equal(failed.outcome, 'completed');
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /exit code: 23/);
  const checkout = `${root}/retry-A`;
  await git(root, [
    '-C',
    `${root}/git`,
    'worktree',
    'add',
    '--detach',
    checkout,
    c.artifacts.A.sha,
  ]);
  assert.equal(
    (await git(root, ['-C', checkout, 'rev-parse', 'HEAD'])).trim(),
    c.artifacts.A.sha,
  );
  assert.equal((await readFile(`${checkout}/version`, 'utf8')).trim(), 'A');
  assert.notEqual(
    (await git(root, ['-C', `${root}/git`, 'rev-parse', 'main'])).trim(),
    c.artifacts.A.sha,
  );
  requireSuccess(
    await command(root, '/usr/bin/git', [
      '-C',
      checkout,
      'diff',
      '--exit-code',
    ]),
  );
  return {
    fetchExit: missing.code,
    buildExit: failed.code,
    buildFailure: failed.stderr.slice(-2000),
    retrySha: c.artifacts.A.sha,
    branchMoved: true,
  };
}
