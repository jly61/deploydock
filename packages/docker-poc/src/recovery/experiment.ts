import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { identity } from '../resources.js';
import { runLabel } from '../policy.js';
import { database, finish, job } from './db.js';
import {
  disk,
  docker,
  healthy,
  guard,
  observe,
  ownedControl,
  requireCapacity,
  save,
} from './io.js';
import type { Artifact } from './model.js';
import { executeRollback } from './rollback.js';
import { launch } from './process.js';
import { setup, sourceFailures } from './fixture.js';
const repo = process.cwd();
const runId = randomBytes(8).toString('hex');
const root = `/home/ubuntu/deploydock-m0-04/run-${runId}`;
const cases: Record<string, unknown> = {};
let stage = 'setup';
let created = false;
async function finalInventory() {
  const d = docker(root);
  const ids = (
    await d.text([
      'ps',
      '-aq',
      '--no-trunc',
      '--filter',
      `label=${runLabel}=${runId}`,
    ])
  )
    .trim()
    .split('\n')
    .filter(Boolean);
  const original = JSON.parse(
    await readFile(`${root}/before.json`, 'utf8'),
  ) as { containers: string };
  const final = [];
  for (const id of ids) {
    assert.ok(
      !original.containers
        .split('\n')
        .some((line) => line.startsWith(id + ' ')),
    );
    assert.equal(
      (
        await d.text([
          'inspect',
          '--format',
          '{{index .Config.Labels "io.deploydock.poc.run"}}',
          id,
        ])
      ).trim(),
      runId,
    );
    const name = (
      await d.text(['inspect', '--format', '{{.Name}}', id])
    ).trim();
    assert.ok(
      [
        `/ddm004-${runId}-control`,
        ...['primary', 'peer'].flatMap((s) =>
          ['app', 'db'].map((v) => `/ddm004-${runId}-${s}-${v}-1`),
        ),
      ].includes(name),
    );
    if (
      (
        await d.text(['inspect', '--format', '{{.State.Paused}}', id])
      ).trim() === 'true'
    )
      await d.text(['unpause', id]);
    await d.text(['stop', '-t', '10', id], 20000);
    final.push({
      id,
      name,
      state: (
        await d.text([
          'inspect',
          '--format',
          '{{.State.Status}} {{.State.ExitCode}}',
          id,
        ])
      ).trim(),
    });
  }
  assert.ok(final.every((c) => c.state.startsWith('exited ')));
  const before = JSON.parse(
    await readFile(`${root}/before.json`, 'utf8'),
  ) as Record<string, string>;
  const after = {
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
  const rows = (s: string) => s.trim().split('\n').filter(Boolean).sort();
  for (const k of ['containers', 'networks', 'volumes'] as const) {
    const a = rows(after[k]).filter((l) => !l.includes(`ddm004-${runId}-`));
    assert.deepEqual(a, rows(before[k] ?? ''));
  }
  const networks = await d.text([
    'network',
    'ls',
    '--no-trunc',
    '--filter',
    `label=${runLabel}=${runId}`,
    '--format',
    '{{.ID}} {{.Name}}',
  ]);
  const volumes = await d.text([
    'volume',
    'ls',
    '--filter',
    `label=${runLabel}=${runId}`,
    '--format',
    '{{.Name}}',
  ]);
  const result = {
    existingResourcesUnchanged: true,
    containers: final,
    networks,
    volumes,
    diskAvailable: await disk(root),
  };
  await save(root, 'host-evidence.json', result);
  return result;
}
async function main() {
  guard(root);
  await mkdir(root, { mode: 0o700 });
  created = true;
  await requireCapacity(root);
  const initialDisk = await disk(root);
  console.log(`run_id=${runId}`);
  const c = await setup(root, repo, runId);
  const p = database(c);
  const d = docker(root);
  const snapshots = async () =>
    Object.fromEntries(
      await Promise.all(
        ['primary', 'peer'].map(
          async (s) => [s, await observe(root, c, s)] as const,
        ),
      ),
    );
  async function state(version: 'A' | 'B') {
    const s = await snapshots();
    assert.ok(Object.values(s).every((o) => healthy(o, c.artifacts[version])));
    return s;
  }
  async function create(
    version: 'A' | 'B',
    artifact: Artifact = c.artifacts[version],
  ) {
    const id = randomUUID();
    await p.query(
      'INSERT INTO jobs(id,conflict_key,input,kind) VALUES($1,$2,$3,$4)',
      [id, 'fixture-environment', JSON.stringify(artifact), 'DEPLOY'],
    );
    await save(root, `${id}.baseline`, await snapshots());
    return id;
  }
  async function stopped(
    id: string,
    w: ReturnType<typeof launch>,
    kill: boolean,
  ) {
    if (kill) w.child.kill('SIGKILL');
    const result = await w.exit;
    assert.equal(result.code, kill ? null : 2);
    if (kill) assert.equal(result.signal, 'SIGKILL');
    await save(root, `${id}.stopped`, {
      pid: w.child.pid,
      exited: true,
      ...result,
    });
    // Only the controlling harness removes the per-run executor latch after observing actual exit.
    await unlink(`${root}/executor.lock`).catch((e) => {
      if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
    });
    return result;
  }
  async function recover(id: string) {
    const w = launch(root, id, 'recover');
    assert.equal((await w.exit).code, 0);
    return JSON.parse(
      await readFile(`${root}/${id}.recovery.json`, 'utf8'),
    ) as {
      state: string;
      decision: string;
      starts: number;
      completed: number;
      callStatus: string;
    };
  }
  async function deploy(version: 'A' | 'B') {
    const id = await create(version);
    const w = launch(root, id);
    assert.equal((await w.exit).code, 0);
    assert.equal((await job(p, id)).state, 'Succeeded');
    await state(version);
    return id;
  }
  try {
    stage = 'baseline';
    const baseline = await state('A');
    cases.baseline = baseline;
    cases.resourceSample = {
      diskAvailable: await disk(root),
      stats: await d.text([
        'stats',
        '--no-stream',
        '--format',
        '{{.Name}} {{.MemUsage}} {{.CPUPerc}}',
        c.controlId,
        ...Object.values(baseline).flatMap((o) =>
          o.inventory.containers.map((v) => v.id),
        ),
      ]),
    };
    stage = 'source-build-failures';
    cases.sourceBuildFailures = await sourceFailures(root, c);
    assert.deepEqual(await state('A'), baseline);
    stage = 'build-interruption';
    await mkdir(`${root}/slow-build`);
    await writeFile(
      `${root}/slow-build/Dockerfile`,
      `FROM ${c.artifacts.A.tag}\nRUN echo M004_BUILD_RUNNING && sleep 12 && echo M004_BUILD_FINISHED\n`,
    );
    const builder = fork(new URL('./build-child.js', import.meta.url), [root], {
      stdio: 'ignore',
    });
    const builderExit = new Promise((resolve) =>
      builder.once('exit', (code, signal) => resolve({ code, signal })),
    );
    let started = false;
    for (let i = 0; i < 300; i++) {
      const log = await readFile(`${root}/build.log`, 'utf8').catch(() => '');
      if (/#\d+ \d+\.\d+ M004_BUILD_RUNNING/.test(log)) {
        started = true;
        break;
      }
      await delay(100);
    }
    assert.ok(started);
    builder.kill('SIGKILL');
    const killed = await builderExit;
    const buildPid = Number(await readFile(`${root}/build-pid`, 'utf8'));
    let cliAlive = false;
    try {
      process.kill(buildPid, 0);
      cliAlive = true;
    } catch (e) {
      cliAlive = e instanceof Error && 'code' in e && e.code === 'EPERM';
    }
    let completed = false;
    for (let i = 0; i < 300; i++) {
      if (
        (await d.call(['image', 'inspect', `ddm004-${runId}:interrupted`]))
          .code === 0
      ) {
        completed = true;
        break;
      }
      await delay(100);
    }
    assert.ok(completed);
    let buildProcessState = 'unknown';
    for (let i = 0; i < 100; i++) {
      const stat = await readFile(`/proc/${buildPid}/stat`, 'utf8').catch(
        (e: unknown) => {
          if (e instanceof Error && 'code' in e && e.code === 'ENOENT')
            return '';
          throw e;
        },
      );
      buildProcessState = stat
        ? (stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] ?? 'unknown')
        : 'gone';
      if (['gone', 'Z'].includes(buildProcessState)) break;
      await delay(100);
    }
    assert.ok(['gone', 'Z'].includes(buildProcessState));
    assert.deepEqual(await state('A'), baseline);
    cases.buildInterruption = {
      workerPid: builder.pid,
      buildPid,
      killed,
      cliAliveAfterWorkerExit: cliAlive,
      imageCompletedAfterExit: completed,
      buildProcessState,
      log: (await readFile(`${root}/build.log`, 'utf8')).slice(-6000),
    };
    stage = 'capacity';
    await assert.rejects(
      () => requireCapacity(root, initialDisk + 1024 ** 3),
      /CAPACITY_REFUSED/,
    );
    assert.deepEqual(await state('A'), baseline);
    cases.capacity = {
      available: await disk(root),
      simulatedMinimum: initialDisk + 1024 ** 3,
      refused: true,
    };
    for (const breakpoint of ['before-intent', 'after-intent', 'after-apply']) {
      stage = breakpoint;
      const id = await create('B');
      const w = launch(root, id, 'apply', breakpoint);
      await w.stoppedAt();
      const token = await job(p, id);
      const exit = await stopped(id, w, true);
      const first = await recover(id);
      assert.equal(
        first.state,
        breakpoint === 'after-apply' ? 'Succeeded' : 'Cancelled',
      );
      assert.equal(first.starts, breakpoint === 'after-apply' ? 2 : 0);
      const beforeRepeat = await snapshots();
      const counts = await p.query(
        'SELECT (SELECT count(*) FROM releases WHERE job_id=$1) AS releases,(SELECT count(*) FROM audit WHERE job_id=$1) AS audit',
        [id],
      );
      const second = await recover(id);
      assert.equal(second.state, first.state);
      assert.deepEqual(await snapshots(), beforeRepeat);
      assert.deepEqual(
        (
          await p.query(
            'SELECT (SELECT count(*) FROM releases WHERE job_id=$1) AS releases,(SELECT count(*) FROM audit WHERE job_id=$1) AS audit',
            [id],
          )
        ).rows,
        counts.rows,
      );
      assert.equal(await finish(p, token, 'Succeeded', {}), false);
      cases[breakpoint] = {
        id,
        checkpoint: w.events,
        exit,
        first,
        second,
        counts: counts.rows,
        staleEpochRejected: true,
      };
      if (breakpoint === 'after-apply') await deploy('A');
      else await state('A');
    }
    for (const breakpoint of ['after-intent', 'after-apply']) {
      stage = `database-pause-${breakpoint}`;
      const id = await create('B');
      const w = launch(root, id, 'apply', breakpoint);
      await w.stoppedAt();
      const controlled = await ownedControl(root, c);
      const pausedAt = new Date().toISOString();
      await controlled.text(['pause', c.controlId]);
      let exit;
      try {
        w.resume();
        exit = await stopped(id, w, false);
      } finally {
        await controlled.text(['unpause', c.controlId]);
      }
      const resumedAt = new Date().toISOString();
      const first = await recover(id);
      assert.equal(first.starts, breakpoint === 'after-apply' ? 2 : 0);
      assert.equal(
        first.state,
        breakpoint === 'after-apply' ? 'Succeeded' : 'Cancelled',
      );
      cases[stage] = {
        id,
        checkpoint: w.events,
        pausedAt,
        resumedAt,
        exit,
        recovery: first,
      };
      if (breakpoint === 'after-apply') await deploy('A');
      else await state('A');
    }
    stage = 'healthy-but-evidence-insufficient';
    const uncertainId = await create('B');
    const uncertainWorker = launch(root, uncertainId, 'apply', 'after-apply');
    await uncertainWorker.stoppedAt();
    // Expired lease plus healthy target while the executor is still alive is not success.
    await p.query(
      "UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [uncertainId],
    );
    await save(root, `${uncertainId}.stopped`, {
      pid: uncertainWorker.child.pid,
      exited: false,
    });
    const held = await recover(uncertainId);
    assert.equal(held.state, 'ReconciliationRequired');
    const fenced = await job(p, uncertainId);
    assert.equal(
      await finish(
        p,
        { ...fenced, epoch: fenced.epoch - 1 },
        'Succeeded',
        {},
        true,
      ),
      false,
    );
    await assert.rejects(() => create('A'));
    await state('B');
    await stopped(uncertainId, uncertainWorker, true);
    const confirmed = await recover(uncertainId);
    assert.equal(confirmed.state, 'Succeeded');
    cases.healthyButUncertain = {
      id: uncertainId,
      held,
      confirmed,
      healthyDoesNotProveCompletion: true,
      isolatedOldEpochRejected: true,
      expiredLeaseDoesNotPermitTakeover: true,
    };
    await deploy('A');
    stage = 'call-evidence-faults';
    const callFaults = [];
    for (const checkpoint of ['after-intent', 'after-apply']) {
      const id = await create('B');
      const w = launch(root, id, 'apply', checkpoint);
      await w.stoppedAt();
      await stopped(id, w, true);
      const original = await readFile(`${root}/${id}.calls`, 'utf8');
      const before = await snapshots();
      for (const fault of checkpoint === 'after-intent'
        ? ['missing', 'empty', 'malformed', 'wrong-job']
        : [
            'missing',
            'wrong-epoch',
            'wrong-side',
            'reordered',
            'unfinished',
            'truncated-to-init',
          ]) {
        const records = original
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        if (fault === 'wrong-job' && records[0]) records[0].job = randomUUID();
        if (fault === 'wrong-epoch' && records[2]) records[2].epoch = 999;
        if (fault === 'wrong-side' && records[2]) records[2].side = 'peer';
        if (fault === 'reordered') {
          const start = records[1],
            complete = records[2];
          assert.ok(start && complete);
          [records[1], records[2]] = [complete, start];
        }
        const bytes =
          fault === 'empty'
            ? ''
            : fault === 'malformed'
              ? '{broken}\n'
              : (fault === 'unfinished'
                  ? records.slice(0, -1)
                  : fault === 'truncated-to-init'
                    ? records.slice(0, 1)
                    : records
                )
                  .map((r) => JSON.stringify(r))
                  .join('\n') + '\n';
        if (fault === 'missing') await unlink(`${root}/${id}.calls`);
        else await writeFile(`${root}/${id}.calls`, bytes);
        const first = await recover(id);
        assert.equal(first.state, 'ReconciliationRequired');
        await assert.rejects(() => create('A'));
        assert.equal(
          (await p.query('SELECT count(*) FROM releases WHERE job_id=$1', [id]))
            .rows[0]?.count,
          '0',
        );
        assert.deepEqual(await snapshots(), before);
        const second = await recover(id);
        assert.equal(second.state, 'ReconciliationRequired');
        callFaults.push({
          checkpoint,
          fault,
          id,
          first,
          second,
          conflictRetained: true,
          releaseCount: 0,
          injectedBytes: fault === 'missing' ? null : bytes,
        });
        await writeFile(`${root}/${id}.calls`, original);
      }
      // Recovery may resume only after restoring the harness-retained authentic evidence.
      const restored = await recover(id);
      assert.equal(
        restored.state,
        checkpoint === 'after-intent' ? 'Cancelled' : 'Succeeded',
      );
      callFaults.push({
        checkpoint,
        id,
        restored,
        restoredFromOriginalHarnessEvidence: true,
      });
      if (checkpoint === 'after-apply') await deploy('A');
    }
    cases.callEvidenceFaults = callFaults;
    stage = 'rollback';
    const releaseA = await deploy('A');
    const releaseB = await deploy('B');
    for (const side of ['primary', 'peer']) {
      const o = await observe(root, c, side);
      const db = o.inventory.containers.find(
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
        "INSERT INTO markers VALUES('new-B');",
      ]);
    }
    const beforeRollback = await state('B');
    const historical = await p.query(
      'SELECT manifest FROM releases WHERE job_id=$1',
      [releaseA],
    );
    assert.deepEqual(historical.rows[0]?.manifest, c.artifacts.A);
    await save(root, 'rollback-policy.json', {
      credentialVersion: 'fixture-1',
      active: true,
      compatibility: 'compatible',
    });
    const rollback = await executeRollback(root, c, p, releaseA);
    assert.ok(rollback.id);
    assert.equal(rollback.rejection, undefined);
    const afterRollback = await state('A');
    for (const side of ['primary', 'peer']) {
      const b = beforeRollback[side],
        a = afterRollback[side];
      assert.ok(a && b);
      assert.deepEqual(a.data, ['new-B', 'old-A']);
      assert.deepEqual(
        identity(a.inventory).volume,
        identity(b.inventory).volume,
      );
      assert.deepEqual(
        a.inventory.containers.find(
          (x) => x.labels['com.docker.compose.service'] === 'db',
        ),
        b.inventory.containers.find(
          (x) => x.labels['com.docker.compose.service'] === 'db',
        ),
      );
    }
    cases.rollback = {
      releaseA,
      releaseB,
      rollback,
      preflight: rollback.checked,
      beforeRollback,
      afterRollback,
      historicalBStillRecorded: (
        await p.query('SELECT count(*) FROM releases WHERE job_id=$1', [
          releaseB,
        ])
      ).rows,
    };
    stage = 'rollback-refusals';
    // Destroy only an isolated, uniquely built artifact copy, never retained A/B images.
    await mkdir(`${root}/isolated-copy`);
    await writeFile(
      `${root}/isolated-copy/Dockerfile`,
      `FROM ${c.artifacts.A.tag}\nLABEL io.deploydock.poc.run="${runId}" io.deploydock.poc.copy="missing-experiment"\n`,
    );
    const copyTag = `ddm004-${runId}:isolated-copy`;
    await d.text(
      [
        'build',
        '--pull=false',
        '--network=none',
        '-t',
        copyTag,
        `${root}/isolated-copy`,
      ],
      60000,
    );
    const copyId = (
      await d.text(['image', 'inspect', '--format', '{{.Id}}', copyTag])
    ).trim();
    assert.notEqual(copyId, c.artifacts.A.image);
    assert.notEqual(copyId, c.artifacts.B.image);
    assert.equal(
      (
        await d.text([
          'image',
          'inspect',
          '--format',
          '{{index .Config.Labels "io.deploydock.poc.run"}}',
          copyId,
        ])
      ).trim(),
      runId,
    );
    const savedConfigs = await Promise.all(
      ['primary', 'peer'].map((side) => readFile(`${root}/${side}-A.json`)),
    );
    const copyArtifact = structuredClone(c.artifacts.A);
    const copyConfigs: Buffer[] = [];
    copyArtifact.image = copyId;
    copyArtifact.tag = copyTag;
    for (const [index, side] of (['primary', 'peer'] as const).entries()) {
      const original = savedConfigs[index];
      assert.ok(original);
      const config = JSON.parse(original.toString()) as {
        services: { app: { image: string } };
      };
      config.services.app.image = copyId;
      await save(root, `${side}-A.json`, config);
      copyConfigs.push(await readFile(`${root}/${side}-A.json`));
      copyArtifact.configDigests[side] = createHash('sha256')
        .update(await readFile(`${root}/${side}-A.json`))
        .digest('hex');
    }
    const copyRelease = await create('A', copyArtifact);
    assert.equal((await launch(root, copyRelease).exit).code, 0);
    assert.equal((await job(p, copyRelease)).state, 'Succeeded');
    for (const [index, side] of ['primary', 'peer'].entries()) {
      const original = savedConfigs[index];
      assert.ok(original);
      await writeFile(`${root}/${side}-A.json`, original);
    }
    await deploy('A');
    const refusalBaseline = await state('A');
    await d.text(['image', 'rm', copyTag]);
    assert.notEqual((await d.call(['image', 'inspect', copyId])).code, 0);
    const denied = [];
    for (const reason of [
      'missing',
      'unknown',
      'incompatible',
      'revoked',
      'configChanged',
      'volumeChanged',
    ]) {
      await save(root, 'rollback-policy.json', {
        credentialVersion: 'fixture-1',
        active: reason !== 'revoked',
        compatibility: ['unknown', 'incompatible'].includes(reason)
          ? reason
          : 'compatible',
      });
      const originalConfig = await readFile(`${root}/primary-A.json`);
      const release = reason === 'missing' ? copyRelease : releaseA;
      const originalHistory = (
        await p.query<{ evidence: unknown }>(
          'SELECT evidence FROM releases WHERE job_id=$1',
          [release],
        )
      ).rows[0];
      assert.ok(originalHistory);
      const beforeCounts = (
        await p.query(
          'SELECT (SELECT count(*) FROM jobs) AS jobs,(SELECT count(*) FROM releases) AS releases',
        )
      ).rows;
      const beforeCommands = (await readFile(`${root}/commands.jsonl`, 'utf8'))
        .trimEnd()
        .split('\n').length;
      let result;
      try {
        if (reason === 'missing') {
          for (const [index, side] of ['primary', 'peer'].entries()) {
            const historicalConfig = copyConfigs[index];
            assert.ok(historicalConfig);
            await writeFile(`${root}/${side}-A.json`, historicalConfig);
          }
        }
        if (reason === 'configChanged')
          await writeFile(
            `${root}/primary-A.json`,
            Buffer.concat([originalConfig, Buffer.from('\n')]),
          );
        if (reason === 'volumeChanged') {
          // Corrupt only the isolated control DB's historical volume reference;
          // never detach, replace or delete a real data volume to inject this mismatch.
          const changed = structuredClone(originalHistory.evidence) as {
            inventory: { volume: { name: string } };
          }[];
          assert.ok(changed[0]);
          changed[0].inventory.volume.name += '-unexpected';
          await p.query('UPDATE releases SET evidence=$2 WHERE job_id=$1', [
            release,
            JSON.stringify(changed),
          ]);
        }
        result = await executeRollback(root, c, p, release);
      } finally {
        if (reason === 'missing') {
          for (const [index, side] of ['primary', 'peer'].entries()) {
            const original = savedConfigs[index];
            assert.ok(original);
            await writeFile(`${root}/${side}-A.json`, original);
          }
        }
        if (reason === 'configChanged')
          await writeFile(`${root}/primary-A.json`, originalConfig);
        if (reason === 'volumeChanged')
          await p.query('UPDATE releases SET evidence=$2 WHERE job_id=$1', [
            release,
            JSON.stringify(originalHistory.evidence),
          ]);
      }
      assert.equal(
        result.rejection,
        {
          missing: 'ARTIFACT_MISSING',
          unknown: 'DATA_COMPATIBILITY_UNPROVEN',
          incompatible: 'DATA_COMPATIBILITY_UNPROVEN',
          revoked: 'CREDENTIAL_REVOKED',
          configChanged: 'CONFIG_MISSING',
          volumeChanged: 'VOLUME_CHANGED',
        }[reason],
      );
      assert.ok(result.rejection);
      assert.deepEqual(result.checked, {
        historicalVerified: true,
        artifactPresent: reason !== 'missing',
        configPresent: reason !== 'configChanged',
        credentialActive: reason !== 'revoked',
        compatibility: ['unknown', 'incompatible'].includes(reason)
          ? reason
          : 'compatible',
        volumeMatches: reason !== 'volumeChanged',
      });
      assert.equal(result.id, undefined);
      const commands = (await readFile(`${root}/commands.jsonl`, 'utf8'))
        .trimEnd()
        .split('\n')
        .slice(beforeCommands)
        .map((line) => JSON.parse(line) as { args: string[] });
      // Read-only subcommands plus exactly the two fixture observation programs.
      const query = [
        'psql',
        '-U',
        'postgres',
        '-d',
        'fixture',
        '-Atc',
        'SELECT marker FROM markers ORDER BY marker',
      ];
      const probe = [
        'node',
        '-e',
        "fetch('http://127.0.0.1:3000').then(async r=>{if(!r.ok)process.exit(1);console.log(await r.text())}).catch(()=>process.exit(1))",
      ];
      assert.ok(
        commands.every(
          ({ args }) =>
            (['container', 'network', 'volume', 'image'].includes(
              args[4] ?? '',
            ) &&
              ['ls', 'inspect'].includes(args[5] ?? '')) ||
            (args[4] === 'exec' &&
              (isDeepStrictEqual(args.slice(6), query) ||
                isDeepStrictEqual(args.slice(6), probe))),
        ),
      );
      const afterCounts = (
        await p.query(
          'SELECT (SELECT count(*) FROM jobs) AS jobs,(SELECT count(*) FROM releases) AS releases',
        )
      ).rows;
      assert.deepEqual(afterCounts, beforeCounts);
      const after = await state('A');
      assert.deepEqual(after, refusalBaseline);
      assert.ok(
        Object.values(after).every((o) =>
          isDeepStrictEqual(o.data, ['new-B', 'old-A']),
        ),
      );
      denied.push({
        reason,
        release,
        result,
        beforeCounts,
        afterCounts,
        dockerMutationCalls: 0,
        commands,
        observations: after,
        missingCopyId: reason === 'missing' ? copyId : undefined,
        volumeMismatchInjection:
          reason === 'volumeChanged' ? 'historical-reference-only' : undefined,
        recoveryAdvice:
          'Restore and verify the approved artifact/configuration/credential and volume identity, or review data compatibility before submitting a new rollback.',
      });
    }
    cases.rollbackRefusals = denied;
    stage = 'partial-apply';
    const id = await create('B');
    const w = launch(root, id, 'apply', 'partial-apply');
    await w.stoppedAt();
    await stopped(id, w, true);
    const first = await recover(id);
    assert.equal(first.state, 'ReconciliationRequired');
    assert.equal(first.starts, 1);
    const partial = await snapshots();
    assert.equal(partial.primary?.version, 'B');
    assert.equal(partial.peer?.version, 'A');
    await assert.rejects(() => create('A'));
    const second = await recover(id);
    assert.equal(second.state, 'ReconciliationRequired');
    assert.deepEqual(await snapshots(), partial);
    cases.partial = {
      id,
      first,
      second,
      affectedServices: ['primary.app'],
      unchangedServices: ['peer.app', 'primary.db', 'peer.db'],
      observations: partial,
      conflictRetained: true,
    };
    cases.summary = {
      jobs: (
        await p.query(
          'SELECT id,kind,state,epoch,version,intent FROM jobs ORDER BY id',
        )
      ).rows,
      releases: (
        await p.query('SELECT job_id,manifest FROM releases ORDER BY job_id')
      ).rows,
      audit: (await p.query('SELECT * FROM audit ORDER BY job_id')).rows,
    };
    await save(root, 'evidence.json', {
      status: 'PASS',
      runId,
      initialDisk,
      cases,
    });
  } finally {
    await p.end();
  }
}
void main()
  .catch(async (e: unknown) => {
    if (!created) {
      process.exitCode = 1;
      console.error('TARGET_OR_NEW_DIRECTORY_REQUIRED');
      return;
    }
    await save(root, 'evidence.json', {
      status: 'FAIL',
      runId,
      stage,
      cases,
      error:
        e instanceof assert.AssertionError
          ? { code: e.code, actual: e.actual, expected: e.expected }
          : e instanceof Error
            ? {
                name: e.name,
                message: /^[A-Z_]+$/.test(e.message)
                  ? e.message
                  : 'EXPERIMENT_FAILED',
              }
            : { name: 'Unknown' },
    });
    process.exitCode = 1;
    console.error(`FAIL stage=${stage}`);
  })
  .finally(async () => {
    if (!created) return;
    try {
      const result = await finalInventory();
      console.log(JSON.stringify({ runId, final: result }));
    } catch {
      process.exitCode = 1;
      console.error('FINAL_INVENTORY_FAILED');
    }
  });
