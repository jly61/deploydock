import { describe, expect, it } from 'vitest';
import { inspectCalls } from './calls.js';
import { recoveryDecision } from './model.js';
const expected = {
  job: '12345678-1234-4234-8234-123456789012',
  epoch: 1,
  pid: 123,
  dispatchCount: 2,
};
const records = [
  'init:none',
  'start:primary',
  'complete:primary',
  'start:peer',
  'complete:peer',
].map((item) => {
  const [phase, side] = item.split(':');
  return {
    job: expected.job,
    epoch: 1,
    pid: 123,
    at: '2026-12-27T00:00:00.000Z',
    phase,
    side,
  };
});
const encode = (items: unknown[]) =>
  items.map((item) => JSON.stringify(item)).join('\n') + '\n';
describe('durable call evidence', () => {
  it('distinguishes initialized zero, completed pairs and unfinished dispatch', () => {
    expect(
      inspectCalls(encode(records.slice(0, 1)), {
        ...expected,
        dispatchCount: 0,
      }).status,
    ).toBe('zero');
    expect(inspectCalls(encode(records), expected)).toEqual({
      status: 'completed',
      starts: 2,
      completed: 2,
    });
    expect(
      inspectCalls(encode(records.slice(0, 2)), {
        ...expected,
        dispatchCount: 1,
      }).status,
    ).toBe('incomplete');
    expect(inspectCalls(encode(records.slice(0, 1)), expected).status).toBe(
      'incomplete',
    );
    expect(inspectCalls(encode(records.slice(0, 3)), expected).status).toBe(
      'incomplete',
    );
  });
  it.each([undefined, '', '{bad}\n', encode(records).trimEnd(), '\n'])(
    'never treats absent or damaged bytes as zero: %s',
    (raw) => {
      const calls = inspectCalls(raw, expected);
      expect(calls.status).toBe(raw === undefined ? 'missing' : 'corrupt');
      expect(
        recoveryDecision({
          callStatus: calls.status,
          intent: true,
          executorStopped: true,
          unchanged: true,
          targetVerified: true,
          dataProven: true,
        }),
      ).toBe('ReconciliationRequired');
    },
  );
  it.each([
    ['job', '87654321-1234-4234-8234-123456789012'],
    ['epoch', 2],
    ['pid', 456],
    ['side', 'peer'],
    ['phase', 'unknown'],
    ['at', 'invalid'],
  ])(
    'rejects mismatched %s despite equal start/complete counts',
    (key, value) => {
      const changed = records.map((r, i) =>
        i === 2 ? { ...r, [key]: value } : r,
      );
      expect(inspectCalls(encode(changed), expected).status).toBe('corrupt');
    },
  );
  it.each([
    { order: [0, 2, 1, 3, 4] },
    { order: [0, 1, 2, 1, 2] },
    { order: [1, 2, 3, 4] },
    { order: [0, 1, 3, 2, 4] },
    { order: [0, 0] },
  ])('rejects duplicate, uninitialized or reordered pairs %j', ({ order }) => {
    expect(
      inspectCalls(encode(order.map((i) => records[i])), expected).status,
    ).toBe('corrupt');
  });
});
