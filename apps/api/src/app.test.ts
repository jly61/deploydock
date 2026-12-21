import { afterEach, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { createApp } from './app.js';
import { readConfig } from './config.js';

let app: INestApplication | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});
async function start(healthy: boolean) {
  const database = {
    check: vi.fn().mockResolvedValue(healthy),
    close: vi.fn().mockResolvedValue(undefined),
  };
  app = await createApp(database);
  await app.listen(0, '127.0.0.1');
  return { url: await app.getUrl(), database };
}
describe('health HTTP smoke', () => {
  it('liveness does not query PG even when PG is unavailable', async () => {
    const { url, database } = await start(false);
    const response = await fetch(`${url}/health/live`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(database.check).not.toHaveBeenCalled();
  });
  it('readiness queries PG and returns 200', async () => {
    const { url, database } = await start(true);
    const response = await fetch(`${url}/health/ready`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(database.check).toHaveBeenCalledOnce();
  });
  it('returns sanitized 503 then recovers without restarting API', async () => {
    const { url, database } = await start(false);
    const response = await fetch(`${url}/health/ready`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'error',
      code: 'DEPENDENCY_UNAVAILABLE',
    });
    database.check.mockResolvedValue(true);
    expect((await fetch(`${url}/health/ready`)).status).toBe(200);
  });
  it('does not expose unexpected exception details', async () => {
    const { url, database } = await start(true);
    database.check.mockRejectedValue(
      new Error('postgres://secret:password@private-host/db'),
    );
    const response = await fetch(`${url}/health/ready`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      status: 'error',
      code: 'REQUEST_FAILED',
    });
  });
  it('closes the owned pool on shutdown', async () => {
    const { database } = await start(true);
    await app?.close();
    app = undefined;
    expect(database.close).toHaveBeenCalledOnce();
  });
});
describe('configuration', () => {
  it('rejects missing DB config and invalid port without exposing values', () => {
    expect(() => readConfig({})).toThrow('API_DATABASE_URL');
    expect(() =>
      readConfig({ API_DATABASE_URL: 'secret', API_PORT: '0' }),
    ).toThrow('Invalid configuration: API_DATABASE_URL, API_PORT');
  });
  it('accepts postgres URLs and uses a controlled default port', () => {
    expect(
      readConfig({
        API_DATABASE_URL: 'postgresql://test:placeholder@127.0.0.1/test',
      }).API_PORT,
    ).toBe(3100);
  });
});
