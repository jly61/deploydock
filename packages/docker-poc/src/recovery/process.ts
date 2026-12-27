import { fork } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
export function launch(
  root: string,
  id: string,
  mode = 'apply',
  breakpoint = '',
) {
  const child = fork(
    new URL('./worker.js', import.meta.url),
    [root, id, mode, breakpoint],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  );
  const events: {
    checkpoint?: string | undefined;
    error?: string | undefined;
    pid?: number | undefined;
  }[] = [];
  child.on('message', (raw) =>
    events.push(
      z
        .object({
          checkpoint: z.string().optional(),
          error: z.string().optional(),
          pid: z.number().optional(),
        })
        .strict()
        .parse(raw),
    ),
  );
  const exit = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
  );
  const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
  void exit.then(() => clearTimeout(timer));
  return {
    child,
    events,
    exit,
    async stoppedAt() {
      const deadline = Date.now() + 90000;
      while (!events.some((e) => e.checkpoint === breakpoint)) {
        if (
          child.exitCode !== null ||
          child.signalCode !== null ||
          Date.now() > deadline
        )
          throw new Error('BREAKPOINT_NOT_REACHED');
        await delay(50);
      }
    },
    resume() {
      child.send({ resume: true });
    },
  };
}
