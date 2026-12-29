import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { installationFetch } from './installation-fetch.js';

it('propagates acquisition failure, leaves a new empty workspace and never invokes Git', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dd05-'));
  const directory = join(root, 'checkout');
  const observations: string[] = [];
  let calls = 0;
  const acquire = async (): Promise<string> => {
    calls++;
    throw new Error('INSTALLATION_REMOVED');
  };
  try {
    await expect(
      installationFetch(
        directory,
        'https://example.invalid/fixture.git',
        'a'.repeat(40),
        acquire,
        observations,
      ),
    ).rejects.toThrow('INSTALLATION_REMOVED');
    expect(calls).toBe(1);
    expect(await readdir(directory)).toEqual([]);
    expect(observations).toEqual([]);
    await expect(
      installationFetch(
        directory,
        'https://example.invalid/fixture.git',
        'a'.repeat(40),
        acquire,
        observations,
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
