import { createServer, type IncomingMessage } from 'node:http';
import { AuthStore } from './store.js';
import { cookie, sessionCookie, writeAllowed } from './security.js';

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 4096) throw new Error('BODY_LIMIT');
    chunks.push(buffer);
  }
  const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!result || typeof result !== 'object' || Array.isArray(result))
    throw new Error('INVALID_BODY');
  return Object.fromEntries(Object.entries(result));
}
export async function startHttp(store: AuthStore, production = false) {
  let origin = '';
  const server = createServer((req, res) => {
    const reply = (status: number, data: object, session?: string) => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(session ? { 'Set-Cookie': session } : {}),
      });
      res.end(JSON.stringify(data));
    };
    void (async () => {
      const token = sessionCookie(req.headers.cookie);
      if (req.method === 'POST' && req.url === '/login') {
        if (req.headers.origin !== origin)
          return reply(403, { code: 'FORBIDDEN' });
        const input = await body(req);
        if (
          typeof input['name'] !== 'string' ||
          typeof input['password'] !== 'string'
        )
          return reply(400, { code: 'INVALID_INPUT' });
        const result = await store.login(
          input['name'],
          input['password'],
          token,
        );
        return result.status === 200
          ? reply(200, { csrf: result.csrf }, cookie(result.token, production))
          : reply(result.status, { code: 'LOGIN_DENIED' });
      }
      if (req.url === '/initialize') return reply(404, { code: 'NOT_FOUND' });
      if (!['/session', '/write', '/logout'].includes(req.url ?? ''))
        return reply(404, { code: 'NOT_FOUND' });
      const session = await store.session(token);
      if (!session) return reply(401, { code: 'UNAUTHENTICATED' });
      if (req.method === 'GET' && req.url === '/session')
        return reply(200, { authenticated: true });
      if (req.method !== 'POST')
        return reply(405, { code: 'METHOD_NOT_ALLOWED' });
      const csrf = req.headers['x-csrf-token'];
      if (
        !writeAllowed(
          req.headers.origin,
          origin,
          typeof csrf === 'string' ? csrf : undefined,
          session.csrf_hash,
        )
      )
        return reply(403, { code: 'FORBIDDEN' });
      if (req.url === '/logout') {
        await store.revoke(token);
        return reply(200, { loggedOut: true }, cookie('', production, true));
      }
      if (req.url === '/write')
        return reply((await store.mutate(token)) ? 200 : 401, {
          code: 'WRITE_RESULT',
        });
      return reply(404, { code: 'NOT_FOUND' });
    })().catch(() => reply(400, { code: 'REQUEST_FAILED' }));
  });
  server.requestTimeout = 5000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('HTTP_BIND_FAILED');
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
