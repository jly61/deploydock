import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Adapter } from './adapter.js';
import { desktopDocker } from './docker.js';
import { linuxDocker, linuxRunId } from './linux-target.js';
import { LinuxBoundary } from './linux-boundary.js';
import type { Docker } from './docker.js';
import { discoverIds, identity } from './resources.js';
import { Rejected } from './runner.js';

async function main() {
  if (
    !['--preflight', '--run-desktop', '--run-linux-worker'].includes(
      process.argv[2] ?? '',
    )
  )
    throw new Rejected('EXPLICIT_MODE_REQUIRED');
  const linux = process.argv[2] === '--run-linux-worker';
  process.umask(0o077);
  const root = linux
    ? (process.argv[3] ?? '')
    : await mkdtemp(path.join(tmpdir(), 'deploydock-m0-02-'));
  const runId = linux
    ? linuxRunId(root, process.platform)
    : randomBytes(8).toString('hex');
  const keys = [`ddm002-${runId}-a`, `ddm002-${runId}-b`] as const;
  const evidence: Record<string, unknown> = {
    runId,
    keys,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    linux: linux
      ? 'RUNNING: explicitly authorized deploydock-test VM'
      : 'NOT RUN: Desktop mode',
    checks: [],
  };
  const checks: { name: string; status: string }[] = [];
  evidence.checks = checks;
  let docker: Docker | undefined;
  let adapter: Adapter | undefined;
  let boundary: LinuxBoundary | undefined;
  const created: string[] = [];
  try {
    docker = linux ? await linuxDocker(root) : await desktopDocker(root);
    evidence.docker = (
      await docker.text([
        'version',
        '--format',
        '{{.Client.Version}} / {{.Server.Version}}',
      ])
    ).trim();
    evidence.compose = (
      await docker.text(['compose', 'version', '--short'])
    ).trim();
    evidence.context = docker.context;
    adapter = new Adapter(docker, runId);
    const fixture = fileURLToPath(
      new URL('../../../tests/fixtures/m0-02/', import.meta.url),
    );
    for (const key of keys) {
      const directory = path.join(root, key);
      await cp(fixture, directory, {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
      await writeFile(
        path.join(directory, '.env'),
        'COMPOSE_FILE=must-not-read.yaml\nCOMPOSE_PROJECT_NAME=must-not-use\nPOSTGRES_PASSWORD=unused_placeholder\n',
        { flag: 'wx', mode: 0o600 },
      );
      await adapter.register(key, directory);
    }
    checks.push({
      name: 'raw and effective config / fresh resource namespace',
      status: 'PASS',
    });
    if (process.argv[2] === '--preflight') return;
    const initial = [];
    for (const key of keys) {
      initial.push(await adapter.up(key));
      created.push(key);
    }
    evidence.initial = initial;
    checks.push({
      name: 'A/B healthy and unique containers/networks/volumes',
      status: 'PASS',
    });
    if (
      initial[0]?.network.id === initial[1]?.network.id ||
      initial[0]?.volume.name === initial[1]?.volume.name
    )
      throw new Rejected('NOT_DISTINCT');
    await adapter.probe(keys[0], 'write', 'a');
    await adapter.probe(keys[1], 'write', 'b');
    evidence.markersBefore = [
      await adapter.probe(keys[0], 'read'),
      await adapter.probe(keys[1], 'read'),
    ];
    if (
      !isDeepStrictEqual(evidence.markersBefore, [
        { marker: 'a' },
        { marker: 'b' },
      ])
    )
      throw new Rejected('INITIAL_MARKERS');
    const b = await adapter.snapshot(keys[1]);
    const bLifetimes = b.containers.map((c) => ({
      id: c.id,
      startedAt: c.startedAt,
      restartCount: c.restartCount,
    }));
    const bObservations: (typeof bLifetimes)[] = [];
    evidence.bObservations = bObservations;
    try {
      await adapter.action(
        keys[0],
        'stop',
        b.containers.map((c) => c.id),
      );
      throw new Rejected('CROSS_PROJECT_ACCEPTED');
    } catch (error) {
      if (!(error instanceof Rejected) || error.code !== 'CROSS_PROJECT_ID')
        throw error;
    }
    checks.push({
      name: 'A rejects B container IDs before stop',
      status: 'PASS',
    });
    for (const action of ['restart', 'stop', 'start'] as const) {
      const observed = await adapter.action(keys[0], action);
      checks.push({
        name: `A ${action}: actual ${observed.containers.map((c) => c.state).join('/')}`,
        status: 'PASS',
      });
      const currentB = await adapter.snapshot(keys[1]);
      bObservations.push(
        currentB.containers.map((c) => ({
          id: c.id,
          startedAt: c.startedAt,
          restartCount: c.restartCount,
        })),
      );
      if (
        !isDeepStrictEqual(bLifetimes, bObservations.at(-1)) ||
        !isDeepStrictEqual(identity(b), identity(currentB)) ||
        currentB.containers.some(
          (c) => c.state !== 'running' || c.health !== 'healthy',
        ) ||
        !isDeepStrictEqual(await adapter.probe(keys[1], 'read'), {
          marker: 'b',
        })
      )
        throw new Rejected('B_CHANGED');
    }
    // Bounded read-only health polling is not a retry of any state-changing action.
    for (let attempt = 0; attempt < 30; attempt++) {
      const a = await adapter.snapshot(keys[0]);
      if (a.containers.every((c) => c.health === 'healthy')) break;
      if (attempt === 29) throw new Rejected('HEALTH_TIMEOUT');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    evidence.markersAfter = [
      await adapter.probe(keys[0], 'read'),
      await adapter.probe(keys[1], 'read'),
    ];
    if (
      !isDeepStrictEqual(evidence.markersAfter, [
        { marker: 'a' },
        { marker: 'b' },
      ])
    )
      throw new Rejected('DATA_CHANGED');
    checks.push({ name: 'A retains marker and B unchanged', status: 'PASS' });
    evidence.logs = await adapter.logs(keys[0]);
    evidence.crossNetwork = [
      await adapter.probe(keys[0], 'isolation', keys[1]),
      await adapter.probe(keys[1], 'isolation', keys[0]),
    ];
    checks.push({
      name: 'A/B direct-IP connection blocked both ways; no app socket',
      status: 'PASS',
    });
    evidence.finalRunning = [
      await adapter.snapshot(keys[0]),
      await adapter.snapshot(keys[1]),
    ];
    if (linux) {
      boundary = new LinuxBoundary(docker, runId);
      evidence.linuxBoundary = boundary.evidence;
      await boundary.run(initial);
      evidence.linux = 'PASS: authorized ARM64 Linux fixture matrix';
      checks.push({
        name: 'Linux permissions, bind mapping, management boundary and ARM64',
        status: 'PASS',
      });
    }
    evidence.images = JSON.parse(
      await docker.text([
        'image',
        'inspect',
        '--format',
        '{{json .RepoDigests}}',
        'postgres:17.12-bookworm',
      ]),
    );
  } catch (error) {
    checks.push({
      name:
        error instanceof Rejected
          ? error.code
          : 'UNEXPECTED_VALIDATION_FAILURE',
      status: 'FAIL',
    });
    process.exitCode = 1;
  } finally {
    if (boundary) {
      try {
        await boundary.stop();
      } catch {
        checks.push({
          name: 'Platform fixture stop requires manual inspection',
          status: 'BLOCKED',
        });
        process.exitCode = 1;
      }
    }
    const stopped = [];
    for (const key of created) {
      try {
        stopped.push(await adapter?.action(key, 'stop'));
      } catch {
        checks.push({
          name: `${key}: cleanup refused; inspect owned resources manually`,
          status: 'BLOCKED',
        });
        process.exitCode = 1;
      }
    }
    evidence.stopped = stopped;
    if (docker) {
      const remaining = [];
      for (const key of keys) {
        try {
          remaining.push({ key, ...(await discoverIds(docker, key)) });
        } catch {
          remaining.push({ key, state: 'unknown' });
        }
      }
      evidence.retainedResources = remaining;
    }
    evidence.commands = docker?.trace.map((entry) => ({
      ...entry,
      args: entry.args.map((arg) => arg.replaceAll(root, '<RUNROOT>')),
    }));
    evidence.retention =
      'Volumes, networks, images, containers and private workdir retained; no down/rm/prune.';
    await writeFile(
      path.join(root, 'evidence.json'),
      JSON.stringify(evidence, null, 2).replaceAll(root, '<RUNROOT>') + '\n',
      { mode: 0o600 },
    );
    console.log(
      JSON.stringify({
        runId,
        root,
        checks,
        evidence: path.join(root, 'evidence.json'),
      }),
    );
  }
}
main().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      code: error instanceof Rejected ? error.code : 'EXPERIMENT_FAILED',
    }),
  );
  process.exitCode = 1;
});
