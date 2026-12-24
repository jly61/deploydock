import { spawn } from 'node:child_process';

export interface Command {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
}
export interface Result {
  code: number | null;
  signal: NodeJS.Signals | null;
  outcome: 'completed' | 'unknown';
  reason: 'EXIT' | 'TIMEOUT' | 'OUTPUT_LIMIT' | 'SPAWN_ERROR';
  stdout: string;
  stderr: string;
}
export type Runner = (command: Command) => Promise<Result>;

// Internal transport, never exposed as an HTTP or arbitrary-command API.
export const runProcess: Runner = (command) =>
  new Promise((resolve) => {
    const max = command.maxBytes ?? 256 * 1024;
    let bytes = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let reason: Result['reason'] = 'EXIT';
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(command.executable, [...command.args], {
      cwd: command.cwd,
      env: command.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    function terminate(signal: NodeJS.Signals) {
      try {
        if (child.pid && process.platform !== 'win32')
          process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        /* Already exited. No retry of the Docker operation. */
      }
    }
    function stop(cause: Result['reason']) {
      if (reason !== 'EXIT') return;
      reason = cause;
      terminate('SIGTERM');
      killTimer = setTimeout(() => terminate('SIGKILL'), 250);
    }
    const timer = setTimeout(
      () => stop('TIMEOUT'),
      command.timeoutMs ?? 15_000,
    );
    function collect(chunk: Buffer, target: Buffer[]) {
      const remaining = Math.max(0, max - bytes);
      if (remaining > 0) target.push(chunk.subarray(0, remaining));
      bytes += chunk.length;
      if (bytes > max) stop('OUTPUT_LIMIT');
    }
    child.stdout.on('data', (chunk: Buffer) => collect(chunk, stdout));
    child.stderr.on('data', (chunk: Buffer) => collect(chunk, stderr));
    child.on('error', () => {
      reason = 'SPAWN_ERROR';
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({
        code,
        signal,
        outcome: reason === 'EXIT' && !signal ? 'completed' : 'unknown',
        reason,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });

export class Rejected extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
export function requireSuccess(result: Result): string {
  if (result.outcome === 'unknown' || result.code !== 0)
    throw new Rejected(
      result.outcome === 'unknown'
        ? `UNKNOWN_${result.reason}`
        : 'COMMAND_FAILED',
    );
  return result.stdout;
}
export function minimalEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'C',
    COMPOSE_DISABLE_ENV_FILE: '1',
    COMPOSE_ANSI: 'never',
    COMPOSE_PROGRESS: 'plain',
  };
}
