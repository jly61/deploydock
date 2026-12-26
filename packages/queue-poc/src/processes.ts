import { fork, type ChildProcess } from 'node:child_process';
import { z } from 'zod';
const eventSchema = z
  .object({
    checkpoint: z.string().optional(),
    completed: z.boolean().optional(),
    error: z.string().optional(),
    messageId: z.string().optional(),
    retryCount: z.number().optional(),
    claimed: z.boolean().optional(),
  })
  .passthrough();
export type ChildEvent = z.infer<typeof eventSchema>;
export function launch(
  mode: 'publish' | 'consume',
  id = '',
  breakpoint = '',
  leaseSeconds = 30,
) {
  const child = fork(new URL('./child.js', import.meta.url), [mode, id], {
    env: {
      ...process.env,
      M003_BREAKPOINT: breakpoint,
      M003_LEASE_SECONDS: String(leaseSeconds),
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const events: ChildEvent[] = [];
  let notify: (() => void) | undefined;
  child.on('message', (raw) => {
    events.push(eventSchema.parse(raw));
    notify?.();
  });
  const exit = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      resolve({ code, signal });
      notify?.();
    });
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
  void exit.finally(() => clearTimeout(timer));
  async function stoppedAt() {
    const end = Date.now() + 15000;
    while (!events.some((event) => event.checkpoint === breakpoint)) {
      if (
        child.exitCode !== null ||
        child.signalCode !== null ||
        Date.now() > end
      )
        throw new Error('BREAKPOINT_NOT_REACHED');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 50);
        notify = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
    return events.find((event) => event.checkpoint === breakpoint);
  }
  return { child, events, exit, stoppedAt };
}
export function resume(child: ChildProcess) {
  child.send({ resume: true });
}
