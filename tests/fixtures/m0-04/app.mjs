import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
const version = readFileSync('/app/version', 'utf8').trim();
const server = http.createServer((_req, res) => {
  const connection = net.connect({ host: 'db', port: 5432 });
  connection.setTimeout(1000);
  connection.once('connect', () => {
    connection.end();
    res.end(JSON.stringify({ version, databaseReachable: true }));
  });
  connection.once('error', () => {
    res.statusCode = 503;
    res.end('unavailable');
  });
  connection.once('timeout', () => {
    connection.destroy();
    res.statusCode = 503;
    res.end('timeout');
  });
});
server.listen(3000, '0.0.0.0');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
