import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pool, schema } from './store.js';
import { identityExperiment } from './identity-experiment.js';
import { anonymousGit, cleanEnv, command } from './git.js';
import {
  assertNoSecrets,
  scanImage,
  scanTree,
  sourceExperiment,
  variants,
} from './source-experiment.js';

const root = process.argv[2];
assert.ok(root && /^\/home\/ubuntu\/dd05\/[a-f0-9]{16}$/.test(root));
assert.equal(await realpath(root), root);
assert.equal(hostname(), 'deploydock-test');
assert.equal(process.platform, 'linux');
assert.equal(process.getuid?.(), 1000);
const configFile = join(root, 'config.json');
const config: unknown = JSON.parse(await readFile(configFile, 'utf8'));
assert.ok(
  config &&
    typeof config === 'object' &&
    'connectionString' in config &&
    typeof config.connectionString === 'string',
);
const db = pool(config.connectionString);
const evidence: Record<string, unknown> = {
  run: root.split('/').at(-1),
  startedAt: new Date().toISOString(),
  platform: `${process.platform}/${process.arch}`,
  node: process.version,
  realPrivateGitHub: {
    status: 'BLOCKED',
    reason:
      'Separate test repository and dedicated GitHub App authorization not provided',
  },
};
const secrets: string[] = [];
const traces: string[] = [];
try {
  await db.query(schema);
  await identityExperiment(db, configFile, root, evidence, secrets, traces);
  try {
    evidence['anonymousGit'] = await anonymousGit(root);
  } catch {
    evidence['anonymousGit'] = {
      status: 'BLOCKED',
      reason:
        'Anonymous public Git transport failed; no fallback credentials used',
    };
  }
  await sourceExperiment(root, evidence, secrets, traces);
  const context = join(root, 'build-context');
  await mkdir(context);
  await writeFile(
    join(context, 'Dockerfile'),
    'FROM scratch\nCOPY README /README\n',
  );
  await writeFile(
    join(context, 'README'),
    'Trusted fixture; no source credentials.\n',
  );
  const image = `deploydock-m005:${evidence['run']}`;
  const output = await command(
    '/usr/bin/sudo',
    [
      '-n',
      'docker',
      'build',
      '--quiet',
      '--network=none',
      '--pull=false',
      '--label',
      `deploydock.m005.run=${evidence['run']}`,
      '-t',
      image,
      context,
    ],
    root,
    cleanEnv(root),
  );
  const imageId = output.trim();
  assert.match(imageId, /^sha256:[0-9a-f]{64}$/);
  const needles = variants(secrets);
  const databaseLogs = await command(
    '/usr/bin/sudo',
    ['-n', 'docker', 'logs', `dd05-${evidence['run']}-pg`],
    root,
    cleanEnv(root),
    undefined,
    60000,
    true,
  );
  assertNoSecrets(Buffer.from(databaseLogs), needles);
  for (const table of [
    'administrator',
    'sessions',
    'audit',
    'business',
    'login_limits',
  ]) {
    const result = await db.query(`SELECT * FROM ${table}`);
    assertNoSecrets(Buffer.from(JSON.stringify(result.rows)), needles);
  }
  assertNoSecrets(Buffer.from(traces.join('\n')), needles);
  const filesScanned = await scanTree(root, needles);
  const imageScan = await scanImage(imageId, root, needles);
  // Validate the scanner against intentional synthetic leaks, without saving the sentinel.
  assert.throws(
    () =>
      assertNoSecrets(
        Buffer.concat([Buffer.from('prefix'), needles[0] ?? Buffer.alloc(0)]),
        needles,
      ),
    /SECRET_LEAK/,
  );
  evidence['secretScan'] = {
    status: 'PASS',
    syntheticCanaries: secrets.length,
    variantsPerCanary: 4,
    filesScanned,
    gitUrlArgvEnvironment: 'PASS',
    persistentConfiguration: 'PASS',
    databasePlaintext: 'ABSENT',
    logsAndErrorResponses: 'ABSENT',
    buildContext: 'ABSENT',
    imageConfigurationAndLayers: 'ABSENT',
    imageScan,
    scannerPositiveControl: 'DETECTED',
    image,
    imageId,
  };
  evidence['status'] = 'A_PASS_EXCEPT_ANY_EXPLICIT_BLOCKERS';
} catch (error) {
  evidence['status'] = 'FAIL';
  evidence['failure'] =
    error instanceof assert.AssertionError
      ? {
          code: 'ASSERTION_FAILED',
          operator: error.operator,
          location: error.stack
            ?.split('\n')
            .filter((line) => line.includes('/dist/'))
            .map((line) => line.trim()),
        }
      : {
          systemCode:
            error &&
            typeof error === 'object' &&
            'code' in error &&
            typeof error.code === 'string' &&
            /^[A-Z0-9_]{2,32}$/.test(error.code)
              ? error.code
              : 'UNAVAILABLE',
          code:
            error instanceof Error && /^[A-Z_]+$/.test(error.message)
              ? error.message
              : 'EXPERIMENT_FAILED',
        };
  process.exitCode = 1;
} finally {
  await db.end();
  evidence['finishedAt'] = new Date().toISOString();
  await writeFile(
    join(root, 'evidence.json'),
    JSON.stringify(evidence, null, 2) + '\n',
    { mode: 0o600 },
  );
  process.stdout.write(JSON.stringify(evidence, null, 2) + '\n');
}
