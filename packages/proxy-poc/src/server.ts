import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { sessionCookie } from '@deploydock/auth-poc/security';
import { db, allowed } from './db.js';
import { cursor } from './model.js';
export const BUFFER_LIMIT = 65536;
export const metrics = {
  active: 0,
  peakActive: 0,
  peakWritable: 0,
  peakBatchBytes: 0,
  slowClosed: 0,
  authClosed: 0,
  frames: 0,
  peakRss: 0,
};
async function send(res: ServerResponse, frame: string) {
  const bytes = Buffer.byteLength(frame);
  if (res.destroyed) return false;
  if (bytes + res.writableLength > BUFFER_LIMIT) {
    metrics.slowClosed++;
    res.destroy();
    return false;
  }
  const writable = res.write(frame);
  metrics.peakWritable = Math.max(metrics.peakWritable, res.writableLength);
  metrics.frames++;
  if (writable) return true;
  return new Promise<boolean>((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      res.off('drain', drained);
      res.off('close', closed);
      resolve(ok);
    };
    const drained = () => finish(true);
    const closed = () => finish(false);
    const timer = setTimeout(() => {
      metrics.slowClosed++;
      res.destroy();
      finish(false);
    }, 300);
    res.once('drain', drained);
    res.once('close', closed);
  });
}
const pool = db();
const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/metrics')
      return reply(200, {
        ...metrics,
        rss: process.memoryUsage().rss,
        poolTotal: pool.totalCount,
        poolIdle: pool.idleCount,
        poolWaiting: pool.waitingCount,
      });
    const match = /^\/jobs\/([a-z][a-z0-9-]{0,31})\/stream$/.exec(url.pathname);
    const token = sessionCookie(req.headers.cookie);
    if (req.method === 'POST' && url.pathname === '/admit') {
      if ((await allowed(pool, token, 'normal')) !== 200)
        return reply(401, { code: 'DENIED' });
      if (
        req.headers.origin !== 'http://manage.test' ||
        req.headers['x-poc-write'] !== 'fixture'
      )
        return reply(403, { code: 'FORBIDDEN' });
      await pool.query('INSERT INTO admissions DEFAULT VALUES');
      return reply(202, { accepted: true });
    }
    if (!match?.[1] || req.method !== 'GET')
      return reply(404, { code: 'NOT_FOUND' });
    const job = match[1];
    const auth = await allowed(pool, token, job);
    if (auth !== 200) return reply(auth, { code: 'DENIED' });
    let seq: number;
    try {
      const header = req.headers['last-event-id'];
      if (Array.isArray(header)) return reply(400, { code: 'CURSOR_INVALID' });
      seq = cursor(header, url.searchParams.get('after'));
    } catch {
      return reply(400, { code: 'CURSOR_INVALID' });
    }
    const initial = (
      await pool.query<{ next_seq: number }>(
        'SELECT next_seq FROM jobs WHERE id=$1',
        [job],
      )
    ).rows[0];
    if (!initial || seq > initial.next_seq)
      return reply(400, { code: 'CURSOR_FUTURE' });
    if (metrics.active >= 16) return reply(429, { code: 'STREAM_LIMIT' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    metrics.active++;
    metrics.peakActive = Math.max(metrics.peakActive, metrics.active);
    let heartbeat = Date.now();
    try {
      while (!res.destroyed) {
        if ((await allowed(pool, token, job)) !== 200) {
          metrics.authClosed++;
          res.destroy();
          break;
        }
        const result = await pool.query<{
          oldest: number;
          seq: number | null;
          text: string;
          written_ms: number;
        }>(
          `SELECT j.oldest,e.seq,e.text,e.written_ms FROM jobs j LEFT JOIN LATERAL
          (SELECT seq,text,written_ms FROM events WHERE job=j.id AND seq>$2 ORDER BY seq LIMIT 8) e ON true WHERE j.id=$1 ORDER BY e.seq`,
          [job, seq],
        );
        const oldest = result.rows[0]?.oldest ?? 1;
        if (seq < oldest - 1) {
          await send(
            res,
            `event: gap\ndata: ${JSON.stringify({ oldestAvailableSeq: oldest, resumeAfter: oldest - 1 })}\n\n`,
          );
          res.end();
          break;
        }
        const events = result.rows.filter((row) => row.seq !== null);
        metrics.peakBatchBytes = Math.max(
          metrics.peakBatchBytes,
          Buffer.byteLength(JSON.stringify(events)),
        );
        for (const row of events) {
          if (row.seq === null) continue;
          if (
            !(await send(
              res,
              `id: ${row.seq}\nevent: log\ndata: ${JSON.stringify(row)}\n\n`,
            ))
          )
            return;
          seq = row.seq;
        }
        if (Date.now() - heartbeat >= 250) {
          if (!(await send(res, ': heartbeat\n\n'))) return;
          heartbeat = Date.now();
        }
        metrics.peakRss = Math.max(metrics.peakRss, process.memoryUsage().rss);
        await sleep(events.length ? 1 : 20);
      }
    } finally {
      metrics.active--;
    }
  })().catch(() => {
    if (!res.headersSent) {
      res.writeHead(503);
      res.end('UNAVAILABLE');
    } else res.destroy();
  });
});
server.listen(8080, '0.0.0.0');
process.on('SIGTERM', () => {
  server.closeAllConnections();
  server.close();
  void pool.end().then(() => process.exit(0));
});
