import { mkdir, readdir, realpath, statfs, writeFile } from 'node:fs/promises';
import {
  appJwt,
  AppFailure,
  InstallationAdapter,
  loadPrivateIdentity,
  object,
  requireCheck,
  secureRead,
} from './github-app.js';
import { cleanEnv, command, gitBase } from './git.js';
import { RevocationFixture } from './github-fixture.js';
import { installationFetch } from './installation-fetch.js';
import { assertNoSecrets, scanTree, variants } from './source-experiment.js';

async function main() {
  const root = process.argv[2];
  requireCheck(
    root &&
      /^\/home\/ubuntu\/dd05b\/[0-9a-f]{16}$/.test(root) &&
      (await realpath(root)) === root,
    'RUN_ROOT_DENIED',
  );
  const saved = object(
    JSON.parse(
      (await secureRead(`${root}/before-uninstall.json`)).toString('utf8'),
    ),
  );
  const baseline = object(saved['baseline']);
  const run = root.split('/').at(-1);
  requireCheck(
    run &&
      saved['run'] === run &&
      typeof baseline['containerId'] === 'string' &&
      typeof saved['fixedSha'] === 'string' &&
      /^[0-9a-f]{40}$/.test(saved['fixedSha']),
    'BASELINE_INVALID',
  );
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
  const work = `${root}/after`;
  await mkdir(work, { mode: 0o700 });
  const evidence: Record<string, unknown> = {
    run,
    startedAt: new Date().toISOString(),
    status: 'FAIL',
    stage: 'baseline',
  };
  const canaries: string[] = [];
  const traces: string[] = [];
  const adapter = new InstallationAdapter(config, authorization, () => {
    const jwt = appJwt(key, config.appId);
    canaries.push(jwt);
    return jwt;
  });
  try {
    const fixture = new RevocationFixture(root, run);
    const before = await fixture.snapshot(baseline['containerId']);
    requireCheck(
      JSON.stringify(before) === JSON.stringify(baseline),
      'BASELINE_CHANGED',
    );
    evidence['beforeRequests'] = before;
    evidence['stage'] = 'installation.removed';
    await adapter.verifyRemovedInstallation();
    evidence['appDefinition'] = 'PASS: identity and read permissions match';
    evidence['originalInstallation'] = 'PASS: authenticated GET 404';
    evidence['stage'] = 'fresh-checkout';
    const url = `https://github.com/${config.owner}/${config.repository}.git`;
    let denied = false;
    try {
      await installationFetch(
        `${work}/app`,
        url,
        saved['fixedSha'],
        () => adapter.probeRemovedToken(),
        traces,
      );
    } catch (error) {
      if (
        !(error instanceof AppFailure) ||
        error.code !== 'INSTALLATION_REMOVED'
      )
        throw error;
      denied = true;
    }
    requireCheck(
      denied &&
        traces.length === 0 &&
        (await readdir(`${work}/app`)).length === 0,
      'EMPTY_CHECKOUT_DENIAL_FAILED',
    );
    evidence['appCheckout'] = {
      status: 'PASS',
      newlyCreatedEmptyDirectory: true,
      tokenIssuanceStatus: 404,
      gitInvoked: false,
      fallbackAttempts: 0,
      filesAfter: 0,
    };
    // Independent negative control, not a fallback after acquisition failure.
    // No helper, token, username, SSH, or inherited HOME/config is available.
    evidence['stage'] = 'anonymous-negative-control';
    const home = `${work}/empty-home`;
    const checkout = `${work}/anonymous`;
    await mkdir(home, { mode: 0o700 });
    await mkdir(checkout, { mode: 0o700 });
    const env = cleanEnv(home);
    await command('git', [...gitBase, 'init', '-q', checkout], work, env);
    let gitDenied = false;
    try {
      await command(
        'git',
        [...gitBase, 'fetch', '--depth=1', url, saved['fixedSha']],
        checkout,
        env,
      );
    } catch (error) {
      requireCheck(
        error instanceof Error && error.message === 'PROCESS_FAILED',
        'GIT_PROCESS_START_FAILED',
      );
      gitDenied = true;
    }
    requireCheck(gitDenied, 'ANONYMOUS_ACCESS_UNEXPECTED');
    const counts = await command(
      'git',
      [...gitBase, 'count-objects', '-v'],
      checkout,
      env,
    );
    requireCheck(
      /^count: 0$/m.test(counts) && /^in-pack: 0$/m.test(counts),
      'UNEXPECTED_GIT_OBJECTS',
    );
    const refs = await command(
      'git',
      [...gitBase, 'for-each-ref', '--format=%(objectname)'],
      checkout,
      env,
    );
    requireCheck(refs.trim() === '', 'UNEXPECTED_REFS');
    evidence['anonymousNegativeControl'] = {
      status: 'PASS',
      fetchNonzero: true,
      objectCount: 0,
      refsCount: 0,
      helpers: 'disabled',
      inheritedCredentials: false,
      note: 'Git exit status alone does not establish an HTTP denial reason',
    };
    evidence['stage'] = 'snapshot';
    const after = await fixture.snapshot(baseline['containerId']);
    requireCheck(
      JSON.stringify(after) === JSON.stringify(baseline),
      'APPLICATION_CHANGED',
    );
    evidence['afterRequests'] = after;
    evidence['applicationUnchanged'] = 'PASS';
    const needles = variants(canaries);
    assertNoSecrets(Buffer.from(traces.join('\n')), needles);
    evidence['secretScanFiles'] = await scanTree(work, needles);
    evidence['credentials'] = {
      privateKey: 'VM_ONLY',
      jwtPersisted: false,
      tokensIssued: 0,
      fallback: false,
    };
    evidence['limitations'] = [
      'Both earlier tokens were already revoked; no live-token invalidation timing measured',
      'Natural one-hour token expiry not run',
      'No installation revocation propagation latency measured',
    ];
    evidence['status'] = 'PASS';
    evidence['stage'] = 'complete';
  } catch (error) {
    evidence['failureCode'] =
      error instanceof AppFailure ? error.code : 'OPERATION_FAILED';
    process.exitCode = 1;
  } finally {
    evidence['apiStatuses'] = adapter.statuses;
    evidence['accessHalted'] = adapter.halted;
    const disk = await statfs(root);
    evidence['diskFreeBytes'] = disk.bavail * disk.bsize;
    evidence['finishedAt'] = new Date().toISOString();
    const safe = JSON.stringify(evidence, null, 2) + '\n';
    assertNoSecrets(Buffer.from(safe), variants(canaries));
    await writeFile(`${work}/github-after-uninstall.json`, safe, {
      mode: 0o600,
      flag: 'wx',
    });
    process.stdout.write(safe);
  }
}
await main().catch(() => {
  process.stdout.write(
    '{"status":"FAIL","failureCode":"SAFE_PREFLIGHT_FAILURE"}\n',
  );
  process.exitCode = 1;
});
