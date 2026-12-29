import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { command, cleanEnv } from './git.js';
import { sourceExperiment } from './source-experiment.js';

it('terminates descendants holding inherited pipes on timeout', async () => {
  const start = performance.now();
  await expect(
    command(
      process.execPath,
      [
        '-e',
        "require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});setInterval(()=>{},1000)",
      ],
      tmpdir(),
      cleanEnv(tmpdir()),
      undefined,
      150,
    ),
  ).rejects.toThrow('PROCESS_FAILED');
  expect(performance.now() - start).toBeLessThan(3000);
});
it('uses real Git HTTP and cleans credential brokers on successful and rejected fetches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dd05-'));
  try {
    const evidence: Record<string, unknown> = {};
    await sourceExperiment(root, evidence, [], []);
    expect(evidence['mockGitApp']).toMatchObject({
      status: 'PASS',
      helperCleanupNormalAndFailure: true,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('detects a canary inside a compressed image layer', async () => {
  const script = fileURLToPath(
    new URL('../../../tests/fixtures/m0-05/scan-image.py', import.meta.url),
  );
  expect(
    await command(
      '/usr/bin/python3',
      [script, '--self-test'],
      tmpdir(),
      cleanEnv(tmpdir()),
    ),
  ).toContain('SCANNER_SELF_TEST_PASS');
});
