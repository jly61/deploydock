import { readdir, realpath, statfs, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import {
  appJwt,
  AppFailure,
  InstallationAdapter,
  loadPrivateIdentity,
  object,
  requireCheck,
  secureRead,
} from './github-app.js';
import { credentialFetch } from './git.js';
import { RevocationFixture } from './github-fixture.js';
import { assertNoSecrets, scanTree, variants } from './source-experiment.js';

async function main() {
  const root = process.argv[2];
  requireCheck(
    root &&
      /^\/home\/ubuntu\/dd05b\/[0-9a-f]{16}$/.test(root) &&
      (await realpath(root)) === root &&
      process.platform === 'linux' &&
      hostname() === 'deploydock-test' &&
      process.getuid?.() === 1000,
    'VM_RUN_ROOT_DENIED',
  );
  const run = root.split('/').at(-1);
  requireCheck(run, 'RUN_ID_REQUIRED');
  const evidence: Record<string, unknown> = {
    run,
    startedAt: new Date().toISOString(),
    stage: 'preflight',
    installationRemoval: 'BLOCKED_WAITING_FOR_MANUAL_UNINSTALL',
    naturalExpiry: 'NOT RUN: one-hour TTL not artificially shortened',
  };
  let adapter: InstallationAdapter | undefined;
  const live = new Set<string>();
  const canaries: string[] = [];
  const traces: string[] = [];
  try {
    const disk = await statfs(root);
    const free = disk.bavail * disk.bsize;
    requireCheck(free > 8 * 1024 ** 3, 'DISK_BUDGET');
    evidence['diskFreeBeforeBytes'] = free;
    const allowed = object(
      JSON.parse(
        (await secureRead(`${root}/authorization.json`)).toString('utf8'),
      ),
    );
    requireCheck(
      typeof allowed['owner'] === 'string' &&
        typeof allowed['repository'] === 'string' &&
        typeof allowed['appSlug'] === 'string',
      'AUTHORIZATION_REQUIRED',
    );
    const authorization = {
      owner: allowed['owner'],
      repository: allowed['repository'],
      appSlug: allowed['appSlug'],
    };
    const { config, key } = await loadPrivateIdentity(authorization);
    const jwt = () => {
      const value = appJwt(key, config.appId);
      canaries.push(value);
      return value;
    };
    adapter = new InstallationAdapter(config, authorization, jwt);
    evidence['stage'] = 'identity';
    await adapter.verifyIdentity();
    evidence['identity'] = {
      status: 'PASS',
      app: 'MATCH',
      installation: 'MATCH',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      privateKeyLocation: 'VM_ONLY',
      configMode: '0600',
      keyMode: '0600',
    };
    evidence['stage'] = 'token.issue';
    const first = await adapter.issue();
    live.add(first.token);
    canaries.push(first.token);
    await adapter.repositoryScope(first.token);
    evidence['tokenScope'] = {
      status: 'PASS',
      repositories: 1,
      requestedRepositoryIds: 1,
      actualIdentity: 'MATCH',
      expiresAt: first.expiresAt,
      issuedAt: new Date().toISOString(),
      permissions: { contents: 'read', metadata: 'read' },
      installationWideRepositoryCount:
        'Not enumerated with an unrestricted token',
    };
    const url = `https://github.com/${config.owner}/${config.repository}.git`;
    evidence['stage'] = 'git.refs';
    const refs = await credentialFetch(
      root,
      url,
      '',
      first.token,
      'refs',
      traces,
      'refs',
    );
    const sha = /^([0-9a-f]{40})\tHEAD$/m.exec(refs)?.[1];
    requireCheck(sha, 'REPOSITORY_HAS_NO_HEAD');
    evidence['stage'] = 'git.fetch';
    const actual = await credentialFetch(
      root,
      url,
      sha,
      first.token,
      'authorized',
      traces,
    );
    requireCheck(actual === sha, 'FIXED_SHA_MISMATCH');
    evidence['fixedCommit'] = {
      status: 'PASS',
      expected: sha,
      actual,
      refsCount: refs.split('\n').filter(Boolean).length,
      executedSourceScripts: false,
    };
    evidence['stage'] = 'fixture.create';
    const fixture = new RevocationFixture(root, run);
    const containerId = await fixture.create();
    let before: Awaited<ReturnType<RevocationFixture['snapshot']>> | undefined;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        before = await fixture.snapshot(containerId);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    requireCheck(before, 'FIXTURE_NOT_READY');
    evidence['beforeTokenRevocation'] = before;
    evidence['stage'] = 'token.revoke';
    await adapter.revoke(first.token);
    live.delete(first.token);
    const denied = await adapter.confirmDenied(first.token);
    let rejected = false;
    try {
      await credentialFetch(root, url, sha, first.token, 'revoked', traces);
    } catch (error) {
      if (error instanceof Error && error.message === 'PROCESS_FAILED')
        rejected = true;
      else throw error;
    }
    requireCheck(rejected, 'REVOKED_GIT_FETCH_SUCCEEDED');
    evidence['tokenRevocation'] = {
      status: 'PASS',
      revokeHttp: 204,
      invalidTokenHttp: denied,
      cleanDirectoryFetch: 'DENIED',
      fallbackIdentity: false,
    };
    evidence['stage'] = 'token.reissue';
    const second = await adapter.issue();
    live.add(second.token);
    canaries.push(second.token);
    requireCheck(second.token !== first.token, 'TOKEN_NOT_ROTATED');
    await adapter.repositoryScope(second.token);
    requireCheck(
      (await credentialFetch(
        root,
        url,
        sha,
        second.token,
        'reissued',
        traces,
      )) === sha,
      'REISSUED_FETCH_FAILED',
    );
    const after = await fixture.snapshot(containerId);
    requireCheck(
      JSON.stringify(before) === JSON.stringify(after),
      'TOKEN_REVOCATION_CHANGED_APPLICATION',
    );
    evidence['tokenReissue'] = {
      status: 'PASS',
      newTokenDistinct: true,
      fixedShaFetch: 'PASS',
      expiresAt: second.expiresAt,
      containerAndDataUnchanged: true,
    };
    // No live token is persisted across the human pause; revoke the replacement as well.
    await adapter.revoke(second.token);
    live.delete(second.token);
    await adapter.confirmDenied(second.token);
    evidence['stage'] = 'pre-uninstall.snapshot';
    const baseline = await fixture.snapshot(containerId);
    requireCheck(
      JSON.stringify(after) === JSON.stringify(baseline),
      'BASELINE_CHANGED',
    );
    await writeFile(
      `${root}/before-uninstall.json`,
      JSON.stringify({ run, fixedSha: sha, baseline }, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
    requireCheck(
      (await readdir(root)).every((entry) => !entry.startsWith('credential-')),
      'CREDENTIAL_HELPER_NOT_CLEANED',
    );
    const needles = variants(canaries);
    assertNoSecrets(Buffer.from(traces.join('\n')), needles);
    const scannedFiles = await scanTree(root, needles);
    evidence['beforeManualUninstall'] = baseline;
    evidence['secretHandling'] = {
      status: 'PASS',
      scannedFiles,
      jwtAndTokensPersisted: false,
      allIssuedTokensRevoked: true,
      credentialHelpersRemoved: true,
      keyCopiedToMacOrImage: false,
      authorizationIdentityFingerprint: createHash('sha256')
        .update(
          JSON.stringify([
            config.appId,
            config.installationId,
            config.repositoryId,
          ]),
        )
        .digest('hex'),
    };
    evidence['status'] = 'READY_FOR_MANUAL_UNINSTALL';
    evidence['stage'] = 'human-checkpoint';
  } catch (error) {
    evidence['status'] = 'FAIL';
    evidence['failureCode'] =
      error instanceof AppFailure ? error.code : 'OPERATION_FAILED';
    process.exitCode = 1;
  } finally {
    // Once scope validation fails, no more API requests, including cleanup, are permitted.
    if (adapter && !adapter.halted) {
      for (const token of live) {
        try {
          await adapter.revoke(token);
          live.delete(token);
        } catch {
          /* Report uncertainty, never print response/credential. */
        }
      }
    }
    evidence['tokenCleanup'] = {
      remainingUnconfirmed: live.size,
      accessHalted: adapter?.halted ?? false,
    };
    if (live.size) {
      evidence['status'] = 'FAIL';
      process.exitCode = 1;
    }
    evidence['apiStatusEvidence'] = adapter?.statuses ?? [];
    const disk = await statfs(root);
    evidence['diskFreeAfterBytes'] = disk.bavail * disk.bsize;
    evidence['finishedAt'] = new Date().toISOString();
    const sanitized = JSON.stringify(evidence, null, 2) + '\n';
    assertNoSecrets(Buffer.from(sanitized), variants(canaries));
    await writeFile(`${root}/github-evidence.json`, sanitized, {
      mode: 0o600,
      flag: 'wx',
    });
    process.stdout.write(sanitized);
  }
}
// All raw SDK, JSON, filesystem and TLS errors stay inside the VM process.
await main().catch(() => {
  process.stdout.write(
    '{"status":"FAIL","failureCode":"SAFE_PREFLIGHT_FAILURE"}\n',
  );
  process.exitCode = 1;
});
