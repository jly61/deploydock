import {
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Claim } from './database.js';
const attemptSchema = z.object({
  jobId: z.uuid(),
  epoch: z.number().int(),
  pid: z.number().int(),
  revision: z.literal('fixed-v1'),
});
// No job-id uniqueness check: every invocation is independently counted and fsynced.
export function simulate(config: Config, token: Claim, input: unknown) {
  const parsed = z
    .object({
      fixture: z.literal('counted-write'),
      revision: z.literal('fixed-v1'),
    })
    .strict()
    .parse(input);
  const fd = openSync(`${config.root}/effects.jsonl`, 'a', 0o600);
  try {
    writeSync(
      fd,
      JSON.stringify({
        jobId: token.id,
        epoch: token.epoch,
        pid: process.pid,
        revision: parsed.revision,
      }) + '\n',
    );
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function attempts(config: Config) {
  const path = `${config.root}/effects.jsonl`;
  return existsSync(path)
    ? readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => attemptSchema.parse(JSON.parse(line)))
    : [];
}
