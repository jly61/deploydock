import { request, type Agent } from 'node:http';
import type { Socket } from 'node:net';
import { redact, summary } from './model.js';

export function errorEvidence(error: unknown) {
  const e = error instanceof Error ? error : new Error('UNKNOWN_ERROR');
  return {
    type: e.name,
    code: 'code' in e ? String(e.code) : null,
    message: redact(e.message)
      .replace(/(?:Bearer\s+|dd_session=)[^\s;]+/gi, '[REDACTED]')
      .slice(0, 512),
  };
}
const sockets = new WeakMap<Socket, number>();
let nextSocket = 0;
export type Probe = Awaited<ReturnType<typeof probe>>;
// Exactly one HTTP request; no retry, including on a reused socket reset.
export function probe(
  host: string,
  agent: Agent | false,
  port = 8080,
  timeout = 3000,
) {
  const startedAt = new Date().toISOString();
  const start = performance.now();
  return new Promise<{
    startedAt: string;
    endedAt: string;
    ms: number;
    status: number | null;
    text: string;
    complete: boolean;
    error: ReturnType<typeof errorEvidence> | null;
    reusedSocket: boolean;
    socketId: number | null;
    localPort: number | null;
    remotePort: number | null;
    connectionHeader: string | null;
  }>((resolve) => {
    let settled = false;
    let status: number | null = null;
    let text = '';
    let socketId: number | null = null;
    let localPort: number | null = null;
    let remotePort: number | null = null;
    let connectionHeader: string | null = null;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve({
        startedAt,
        endedAt: new Date().toISOString(),
        ms: performance.now() - start,
        status,
        text,
        complete: error === undefined,
        error: error === undefined ? null : errorEvidence(error),
        reusedSocket: req.reusedSocket,
        socketId,
        localPort,
        remotePort,
        connectionHeader,
      });
    };
    const req = request(
      { hostname: host, port, agent, headers: { Host: 'b.test' } },
      (res) => {
        status = res.statusCode ?? null;
        connectionHeader = res.headers.connection ?? null;
        res.on('data', (chunk: Buffer) => {
          text += chunk.toString();
          if (text.length > 4096) req.destroy(new Error('PROBE_BODY_LIMIT'));
        });
        res.on('end', () => finish());
        res.on('error', finish);
        res.on('close', () => {
          if (!res.complete)
            finish(
              Object.assign(new Error('response closed before completion'), {
                code: 'ERR_STREAM_PREMATURE_CLOSE',
              }),
            );
        });
      },
    );
    req.on('socket', (socket) => {
      if (!sockets.has(socket)) sockets.set(socket, ++nextSocket);
      socketId = sockets.get(socket) ?? null;
      const address = () => {
        localPort = socket.localPort ?? null;
        remotePort = socket.remotePort ?? null;
      };
      if (socket.connecting) socket.once('connect', address);
      else address();
    });
    req.on('error', finish);
    const deadline = setTimeout(
      () =>
        req.destroy(
          Object.assign(new Error('request deadline exceeded'), {
            code: 'ETIMEDOUT',
          }),
        ),
      timeout,
    );
    req.end();
  });
}
export function probeSummary(rows: Probe[]) {
  const success = rows.filter(
    (x) => x.complete && x.status === 200 && x.text === 'B',
  );
  const failures = rows.filter((x) => !success.includes(x));
  const metric = (items: Probe[]) =>
    items.length ? summary(items.map((x) => x.ms)) : null;
  return {
    requests: rows.length,
    success: success.length,
    failures: failures.length,
    successLatencyMs: metric(success),
    failureLatencyMs: metric(failures),
    reused: rows.filter((x) => x.reusedSocket).length,
    connections: new Set(rows.map((x) => x.socketId)).size,
    wrongRoute: rows.filter(
      (x) => x.complete && x.status === 200 && x.text !== 'B',
    ).length,
    resets: rows.filter((x) => x.error?.code === 'ECONNRESET').length,
    timeouts: rows.filter((x) => x.error?.code === 'ETIMEDOUT').length,
    http5xx: rows.filter((x) => x.status !== null && x.status >= 500).length,
  };
}
