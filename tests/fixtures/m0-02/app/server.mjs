import http from 'node:http';
import pg from 'pg';

const pool = new pg.Pool({
  host: 'db',
  user: 'fixture',
  password: 'fixture_only_placeholder',
  database: 'fixture',
  connectionTimeoutMillis: 1000,
  query_timeout: 1000,
  max: 2,
});
pool.on('error', () => {});
const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    if (req.method === 'GET' && req.url === '/health') {
      await pool.query('SELECT 1');
      res.end('{"status":"ok"}');
      return;
    }
    if (req.method === 'PUT' && /^\/marker\/[ab]$/.test(req.url ?? '')) {
      await pool.query(
        'CREATE TABLE IF NOT EXISTS marker (id int PRIMARY KEY, value text NOT NULL)',
      );
      await pool.query(
        'INSERT INTO marker VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value',
        [req.url.at(-1)],
      );
      res.end('{"status":"written"}');
      return;
    }
    if (req.method === 'GET' && req.url === '/marker') {
      const result = await pool.query('SELECT value FROM marker WHERE id = 1');
      res.end(JSON.stringify({ marker: result.rows[0]?.value ?? null }));
      return;
    }
    res.writeHead(404);
    res.end('{"status":"not_found"}');
  } catch {
    res.writeHead(503);
    res.end('{"status":"unavailable"}');
  }
});
server.listen(8080, '0.0.0.0', () => console.log('fixture.ready'));
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    server.close(() => {
      void pool.end();
    });
  });
