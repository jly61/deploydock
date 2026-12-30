import { request, type IncomingMessage } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { errorEvidence } from './probe.js';
import { check } from './model.js';
export type Event = {
  seq: number;
  text: string;
  written_ms: number;
  receivedMs: number;
};
export class Client {
  readonly events: Event[] = [];
  readonly gaps: unknown[] = [];
  heartbeats = 0;
  ended = false;
  status = 0;
  response?: IncomingMessage;
  closedAt = 0;
  readonly lifecycle: {
    event: string;
    at: string;
    error?: ReturnType<typeof errorEvidence>;
  }[] = [];
  constructor(
    readonly host: string,
    readonly job: string,
    readonly token: string,
    readonly after = '0',
    readonly paused = false,
  ) {}
  async open() {
    return new Promise<void>((resolve, reject) => {
      const req = request(
        {
          hostname: this.host,
          port: 8080,
          path: `/jobs/${this.job}/stream`,
          headers: {
            Host: 'manage.test',
            Cookie: `dd_session=${this.token}`,
            'Last-Event-ID': this.after,
          },
        },
        (res) => {
          this.lifecycle.push({ event: 'open', at: new Date().toISOString() });
          this.status = res.statusCode ?? 0;
          this.response = res;
          const close = (event: string, error?: unknown) => {
            this.lifecycle.push({
              event,
              at: new Date().toISOString(),
              ...(error ? { error: errorEvidence(error) } : {}),
            });
            this.ended = true;
            this.closedAt ||= Date.now();
          };
          res.on('close', () => close('close'));
          res.on('end', () => close('end'));
          res.on('error', (error) => close('error', error));
          if (this.paused) {
            res.pause();
            resolve();
            return;
          }
          let pending = '';
          res.on('data', (chunk: Buffer) => {
            pending += chunk.toString();
            check(pending.length < 128 * 1024, 'CLIENT_PARSE_LIMIT');
            while (pending.includes('\n\n')) {
              const end = pending.indexOf('\n\n');
              const frame = pending.slice(0, end);
              pending = pending.slice(end + 2);
              if (frame.startsWith(':')) {
                this.heartbeats++;
                continue;
              }
              const data = frame
                .split('\n')
                .find((x) => x.startsWith('data: '))
                ?.slice(6);
              if (!data) continue;
              if (frame.includes('event: gap'))
                this.gaps.push(JSON.parse(data));
              else {
                const value: Omit<Event, 'receivedMs'> = JSON.parse(data);
                this.events.push({ ...value, receivedMs: Date.now() });
              }
            }
          });
          resolve();
        },
      );
      req.on('error', reject);
      req.end();
    });
  }
  close() {
    this.lifecycle.push({
      event: 'clientCloseRequested',
      at: new Date().toISOString(),
    });
    this.response?.destroy();
  }
  async count(n: number, timeout = 15000) {
    await until(() => this.events.length >= n, timeout);
  }
}
export async function until(
  test: () => boolean | Promise<boolean>,
  timeout = 10000,
) {
  const start = Date.now();
  while (!(await test())) {
    if (Date.now() - start > timeout) throw new Error('WAIT_TIMEOUT');
    await sleep(20);
  }
}
export async function http(
  host: string,
  domain: string,
  path = '/',
  token?: string,
  method = 'GET',
) {
  const started = performance.now();
  return new Promise<{ status: number; text: string; ms: number }>(
    (resolve, reject) => {
      const req = request(
        {
          hostname: host,
          port: 8080,
          path,
          method,
          headers: {
            Host: domain,
            ...(token
              ? {
                  Cookie: `dd_session=${token}`,
                  Origin: 'http://manage.test',
                  'x-poc-write': 'fixture',
                }
              : {}),
          },
        },
        (res) => {
          let text = '';
          res.on('data', (chunk: Buffer) => {
            text += chunk.toString();
          });
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              text,
              ms: performance.now() - started,
            }),
          );
        },
      );
      req.setTimeout(3000, () => req.destroy(new Error('HTTP_TIMEOUT')));
      req.on('error', reject);
      req.end();
    },
  );
}
