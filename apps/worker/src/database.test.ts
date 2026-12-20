import { expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ query: vi.fn(), end: vi.fn(), on: vi.fn() }));
vi.mock('pg', () => ({
  Pool: class {
    query = mocks.query;
    end = mocks.end;
    on = mocks.on;
  },
}));
import { createDatabase } from './database.js';
it('probes with SELECT 1, contains connection errors, recovers and closes', async () => {
  mocks.query
    .mockResolvedValueOnce({ rows: [] })
    .mockRejectedValueOnce(new Error('secret'))
    .mockResolvedValueOnce({ rows: [] });
  const database = createDatabase(
    'postgresql://test:placeholder@localhost/test',
  );
  expect(await database.check()).toBe(true);
  expect(await database.check()).toBe(false);
  expect(await database.check()).toBe(true);
  expect(mocks.query).toHaveBeenCalledWith('SELECT 1');
  expect(mocks.on).toHaveBeenCalledWith('error', expect.any(Function));
  await database.close();
  expect(mocks.end).toHaveBeenCalledOnce();
});
