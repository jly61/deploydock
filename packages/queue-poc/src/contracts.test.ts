import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, payloadSchema, type Config } from './config.js';
import { simulate, attempts } from './simulator.js';

describe('PoC trust boundaries', () => {
  it('only permits a versioned job reference, not executable input', () => {
    const payload = {
      jobId: '11111111-1111-4111-8111-111111111111',
      schemaVersion: 1,
    };
    expect(payloadSchema.parse(payload)).toEqual(payload);
    expect(() =>
      payloadSchema.parse({ ...payload, command: 'fixture' }),
    ).toThrow();
    expect(() =>
      payloadSchema.parse({ ...payload, schemaVersion: 2 }),
    ).toThrow();
    expect(() =>
      payloadSchema.parse({ ...payload, jobId: 'not-a-uuid' }),
    ).toThrow();
  });
  it('rejects arbitrary targets and malformed resource identifiers', () => {
    const config = {
      runId: 'a'.repeat(16),
      port: 15432,
      password: 'b'.repeat(48),
      containerId: 'c'.repeat(64),
    };
    expect(configSchema.parse(config)).toEqual(config);
    expect(() =>
      configSchema.parse({ ...config, host: 'other-host' }),
    ).toThrow();
    expect(() =>
      configSchema.parse({ ...config, runId: '../existing' }),
    ).toThrow();
    expect(() => configSchema.parse({ ...config, port: 543 })).toThrow();
    expect(() =>
      configSchema.parse({ ...config, containerId: 'existing' }),
    ).toThrow();
  });
  it('counts every simulator call without job-id deduplication, including reopening the file', () => {
    const root = mkdtempSync(join(tmpdir(), 'ddm003-unit-'));
    const config: Config = {
      root,
      runId: 'a'.repeat(16),
      database: 'fixture',
      port: 15432,
      password: 'b'.repeat(48),
      containerId: 'c'.repeat(64),
    };
    const token = {
      id: '11111111-1111-4111-8111-111111111111',
      owner: 'fixture',
      epoch: 1,
      version: 1,
    };
    try {
      simulate(config, token, {
        fixture: 'counted-write',
        revision: 'fixed-v1',
      });
      simulate(config, token, {
        fixture: 'counted-write',
        revision: 'fixed-v1',
      });
      expect(attempts(config)).toHaveLength(2);
      expect(() => simulate(config, token, { fixture: 'arbitrary' })).toThrow();
      expect(attempts(config)).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true });
    }
  });
});
