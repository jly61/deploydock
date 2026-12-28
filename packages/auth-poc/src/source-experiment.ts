import assert from 'node:assert/strict';
import { mkdir, writeFile, readdir, readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { command, cleanEnv, credentialFetch, gitBase } from './git.js';
import { MockInstallation, startGitHttp } from './mock-app.js';

export async function sourceExperiment(
  root: string,
  evidence: Record<string, unknown>,
  secrets: string[],
  traces: string[],
) {
  const fixture = join(root, 'fixture');
  await mkdir(fixture);
  const env = cleanEnv(root);
  const git = (args: string[]) =>
    command('/usr/bin/git', [...gitBase, ...args], fixture, env);
  await git(['init', '--quiet']);
  await writeFile(
    join(fixture, 'README'),
    'Trusted DeployDock M0-05 fixture. No executable content.\n',
  );
  await git(['add', 'README']);
  await git([
    '-c',
    'user.name=PoC',
    '-c',
    'user.email=poc@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  ]);
  const sha = (await git(['rev-parse', 'HEAD'])).trim();
  await git(['clone', '--quiet', '--bare', fixture, join(root, 'fixture.git')]);
  const backend = join((await git(['--exec-path'])).trim(), 'git-http-backend');
  const app = new MockInstallation();
  const permissions = { contents: 'read', metadata: 'read' };
  assert.throws(() => app.issue(['fixture', 'other'], permissions));
  assert.throws(() =>
    app.issue(['fixture'], { contents: 'write', metadata: 'read' }),
  );
  const server = await startGitHttp(root, app, backend);
  const fetch = (token: string, suffix: string) =>
    credentialFetch(root, server.url, sha, token, suffix, traces);
  try {
    const valid = app.issue(['fixture'], permissions, 60000);
    secrets.push(valid);
    assert.equal(await fetch(valid, 'valid'), sha);
    const expired = app.issue(['fixture'], permissions, 1);
    secrets.push(expired);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(fetch(expired, 'expired'), /PROCESS_FAILED/);
    app.revokeToken(valid);
    await assert.rejects(fetch(valid, 'revoked'), /PROCESS_FAILED/);
    const remaining = app.issue(['fixture'], permissions, 60000);
    secrets.push(remaining);
    assert.equal(await fetch(remaining, 'other'), sha);
    app.revokeInstallation();
    await assert.rejects(fetch(remaining, 'uninstalled'), /PROCESS_FAILED/);
    assert.throws(
      () => app.issue(['fixture'], permissions),
      /MOCK_SCOPE_DENIED/,
    );
    // Invalid SHA fails after credential use; cleanup must also cover backend failures.
    const fresh = new MockInstallation();
    const otherServer = await startGitHttp(root, fresh, backend);
    try {
      const token = fresh.issue(['fixture'], permissions, 60000);
      secrets.push(token);
      await assert.rejects(
        credentialFetch(
          root,
          otherServer.url,
          'f'.repeat(40),
          token,
          'badsha',
          traces,
        ),
        /PROCESS_FAILED/,
      );
    } finally {
      await otherServer.close();
    }
    assert.equal(
      (await readdir(root)).filter((name) => name.startsWith('credential-'))
        .length,
      0,
    );
    evidence['mockGitApp'] = {
      status: 'PASS',
      kind: 'LOCAL MOCK ONLY',
      expectedSha: sha,
      actualSha: sha,
      scopedRepositoryCount: 1,
      permissions,
      extraRepository: 'DENIED',
      writePermission: 'DENIED',
      expiredToken: 'FETCH_DENIED',
      revokedToken: 'FETCH_DENIED',
      independentToken: 'FETCH_SUCCEEDED',
      installationRevoked: 'FETCH_DENIED',
      badSha: 'FETCH_DENIED',
      cleanCheckoutPerAttempt: true,
      helperCleanupNormalAndFailure: true,
    };
  } finally {
    await server.close();
  }
}
export const variants = (secrets: string[]) =>
  secrets
    .flatMap((secret) => [
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret).toString('base64'),
      Buffer.from(`x-access-token:${secret}`).toString('base64'),
    ])
    .map((value) => Buffer.from(value));
export function assertNoSecrets(data: Buffer, needles: Buffer[]) {
  assert.ok(!needles.some((needle) => data.includes(needle)), 'SECRET_LEAK');
}
export async function scanTree(
  root: string,
  needles: Buffer[],
): Promise<number> {
  let count = 0;
  for (const name of await readdir(root)) {
    const path = join(root, name);
    const info = await stat(path);
    if (info.isDirectory()) count += await scanTree(path, needles);
    else if (info.isFile()) {
      assertNoSecrets(await readFile(path), needles);
      count++;
    }
  }
  return count;
}
export async function scanImage(
  imageId: string,
  root: string,
  needles: Buffer[],
) {
  const script = fileURLToPath(
    new URL('../../../tests/fixtures/m0-05/scan-image.py', import.meta.url),
  );
  const result = await command(
    '/usr/bin/python3',
    [script, imageId],
    root,
    cleanEnv(root),
    JSON.stringify(needles.map((needle) => needle.toString('base64'))),
  );
  const parsed: unknown = JSON.parse(result);
  assert.ok(
    parsed &&
      typeof parsed === 'object' &&
      'status' in parsed &&
      parsed.status === 'PASS',
  );
  return parsed;
}
