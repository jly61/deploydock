import { createServer, Agent, type Server } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { probe, probeSummary, errorEvidence } from './probe.js';
const servers: Server[] = [];
const agents: Agent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) agent.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('ADDRESS');
  return address.port;
}
it('records actual reuse and separate sockets without retrying', async () => {
  let calls = 0;
  const port = await listen(
    createServer((_q, s) => {
      calls++;
      s.end('B');
    }),
  );
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agents.push(agent);
  const a = await probe('127.0.0.1', agent, port);
  const b = await probe('127.0.0.1', agent, port);
  const c = await probe('127.0.0.1', false, port);
  expect(a.reusedSocket).toBe(false);
  expect(b.reusedSocket).toBe(true);
  expect(a.socketId).toBe(b.socketId);
  expect(c.socketId).not.toBe(a.socketId);
  expect(calls).toBe(3);
  const [socket] = Object.values(agent.freeSockets).flat();
  expect(socket?.listenerCount('connect')).toBe(0);
  expect(a.localPort).toBeGreaterThan(0);
  expect(probeSummary([a, b, c]).success).toBe(3);
});
it('retains reset, timeout and HTTP error durations separately from successes', async () => {
  let calls = 0;
  const port = await listen(
    createServer((_q, s) => {
      calls++;
      if (calls === 1) setTimeout(() => s.destroy(), 20);
      else if (calls === 2) {
        /* deterministic request deadline */
      } else if (calls === 3) {
        s.writeHead(502);
        s.end('unavailable');
      } else s.end('B');
    }),
  );
  const reset = await probe('127.0.0.1', false, port);
  const timeout = await probe('127.0.0.1', false, port, 30);
  const bad = await probe('127.0.0.1', false, port);
  const ok = await probe('127.0.0.1', false, port);
  expect(calls).toBe(4);
  expect(reset.error?.code).toBe('ECONNRESET');
  expect(reset.ms).toBeGreaterThan(10);
  expect(timeout.error?.code).toBe('ETIMEDOUT');
  expect(timeout.ms).toBeGreaterThan(20);
  expect(bad.status).toBe(502);
  expect(bad.error).toBeNull();
  const metrics = probeSummary([reset, timeout, bad, ok]);
  expect(metrics.failures).toBe(3);
  expect(metrics.successLatencyMs?.samples).toBe(1);
  expect(metrics.failureLatencyMs?.samples).toBe(3);
  expect(metrics.resets).toBe(1);
  expect(metrics.timeouts).toBe(1);
  expect(metrics.http5xx).toBe(1);
  for (const row of [reset, timeout, bad, ok])
    expect(Date.parse(row.endedAt)).toBeGreaterThanOrEqual(
      Date.parse(row.startedAt),
    );
});
it('preserves HTTP status when a partial response is aborted', async () => {
  const port = await listen(
    createServer((_q, s) => {
      s.writeHead(200);
      s.write('partial');
      setTimeout(() => s.destroy(), 10);
    }),
  );
  const r = await probe('127.0.0.1', false, port);
  expect(r.status).toBe(200);
  expect(r.complete).toBe(false);
  expect(r.error?.code).toBe('ECONNRESET');
  expect(r.ms).toBeGreaterThan(0);
  expect(probeSummary([r]).wrongRoute).toBe(0);
});
it('redacts credential patterns in bounded diagnostic summaries', () => {
  expect(
    errorEvidence(new Error('token=abc dd_session=xyz Bearer xyz password=abc'))
      .message,
  ).not.toMatch(/abc|xyz/);
  expect(errorEvidence(new Error('x'.repeat(1000))).message.length).toBe(512);
});
