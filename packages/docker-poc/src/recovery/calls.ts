import { z } from 'zod';

const recordSchema = z
  .object({
    job: z.string().uuid(),
    epoch: z.number().int().positive(),
    pid: z.number().int().positive(),
    at: z.iso.datetime(),
    phase: z.enum(['init', 'start', 'complete']),
    side: z.enum(['none', 'primary', 'peer']),
  })
  .strict();
export type CallStatus =
  'missing' | 'corrupt' | 'incomplete' | 'zero' | 'completed';
export function inspectCalls(
  raw: string | undefined,
  expected: {
    job: string;
    epoch: number;
    pid: number;
    dispatchCount: number;
  },
): { status: CallStatus; starts: number; completed: number } {
  let starts = 0,
    completed = 0;
  const result = (status: CallStatus) => ({ status, starts, completed });
  if (raw === undefined) return result('missing');
  // Empty/truncated JSONL is not a trustworthy initialization record.
  if (!raw.endsWith('\n')) return result('corrupt');
  try {
    const records = raw
      .slice(0, -1)
      .split('\n')
      .map((line) => recordSchema.parse(JSON.parse(line)));
    const phases = [
      'init:none',
      'start:primary',
      'complete:primary',
      'start:peer',
      'complete:peer',
    ];
    let previousTime = -Infinity;
    for (const [i, r] of records.entries()) {
      if (
        r.job !== expected.job ||
        r.epoch !== expected.epoch ||
        r.pid !== expected.pid ||
        `${r.phase}:${r.side}` !== phases[i] ||
        Date.parse(r.at) < previousTime
      )
        return result('corrupt');
      previousTime = Date.parse(r.at);
      if (r.phase === 'start') starts++;
      if (r.phase === 'complete') completed++;
    }
    if (
      !Number.isInteger(expected.dispatchCount) ||
      expected.dispatchCount < starts ||
      expected.dispatchCount > 2
    )
      return result('corrupt');
    // A durable DB barrier precedes every external call, so a truncated suffix
    // cannot turn a dispatched call into an apparently initialized zero-call log.
    if (expected.dispatchCount !== starts || starts !== completed)
      return result('incomplete');
    return result(starts === 0 ? 'zero' : 'completed');
  } catch {
    return result('corrupt');
  }
}
