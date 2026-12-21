import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerLifecycle } from './lifecycle.js';
import { readConfig } from './config.js';

afterEach(() => vi.useRealTimers());
describe('worker lifecycle', () => {
  it('checks PG at startup and reports unavailability then recovery', async () => {
    vi.useFakeTimers();
    const database = {
      check: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const log = vi.fn();
    const worker = new WorkerLifecycle(database, 1000, log);
    await worker.start();
    expect(log).toHaveBeenCalledWith({ event: 'worker.started' });
    expect(log).toHaveBeenCalledWith({
      event: 'worker.database',
      status: 'unavailable',
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(log).toHaveBeenCalledWith({
      event: 'worker.database',
      status: 'ok',
    });
    await worker.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(database.check).toHaveBeenCalledTimes(2);
    expect(database.close).toHaveBeenCalledOnce();
    expect(log).toHaveBeenLastCalledWith({ event: 'worker.stopped' });
  });
  it('waits for the in-flight probe before closing and never overlaps probes', async () => {
    vi.useFakeTimers();
    let finish: (value: boolean) => void = () => {
      throw new Error('Probe not started');
    };
    const database = {
      check: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            finish = resolve;
          }),
      ),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const worker = new WorkerLifecycle(database, 1000, vi.fn());
    const starting = worker.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(database.check).toHaveBeenCalledOnce();
    const stopping = worker.stop();
    expect(database.close).not.toHaveBeenCalled();
    finish(true);
    await Promise.all([starting, stopping]);
    expect(database.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('validates independent configuration and check interval', () => {
    expect(() =>
      readConfig({
        API_DATABASE_URL: 'postgresql://test:placeholder@localhost/test',
      }),
    ).toThrow('WORKER_DATABASE_URL');
    expect(() =>
      readConfig({
        WORKER_DATABASE_URL: 'postgresql://test:placeholder@localhost/test',
        WORKER_CHECK_INTERVAL_MS: '0',
      }),
    ).toThrow('WORKER_CHECK_INTERVAL_MS');
  });
});
