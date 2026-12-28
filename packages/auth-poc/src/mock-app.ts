import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomToken } from './security.js';
import { cleanEnv } from './git.js';

// Explicitly a local model, not GitHub's JWT/signature/installation implementation.
export class MockInstallation {
  active = true;
  readonly tokens = new Map<string, { expires: number; revoked: boolean }>();
  constructor(readonly now: () => number = Date.now) {}
  issue(
    repositories: string[],
    permissions: Record<string, string>,
    lifetime = 1000,
  ) {
    if (
      !this.active ||
      repositories.length !== 1 ||
      repositories[0] !== 'fixture' ||
      JSON.stringify(Object.entries(permissions).sort()) !==
        JSON.stringify([
          ['contents', 'read'],
          ['metadata', 'read'],
        ])
    )
      throw new Error('MOCK_SCOPE_DENIED');
    const token = randomToken();
    this.tokens.set(token, { expires: this.now() + lifetime, revoked: false });
    return token;
  }
  valid(token: string) {
    const record = this.tokens.get(token);
    return (
      this.active && !!record && !record.revoked && record.expires > this.now()
    );
  }
  revokeToken(token: string) {
    const record = this.tokens.get(token);
    if (record) record.revoked = true;
  }
  revokeInstallation() {
    this.active = false;
  }
}
export async function startGitHttp(
  root: string,
  app: MockInstallation,
  backend: string,
) {
  const server = createServer((req, res) => {
    const credential = Buffer.from(
      (req.headers.authorization ?? '').replace(/^Basic /, ''),
      'base64',
    ).toString('utf8');
    const at = credential.indexOf(':');
    if (
      credential.slice(0, at) !== 'x-access-token' ||
      !app.valid(credential.slice(at + 1))
    ) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' });
      res.end('DENIED');
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (
      !['/fixture.git/info/refs', '/fixture.git/git-upload-pack'].includes(
        url.pathname,
      ) ||
      !['GET', 'POST'].includes(req.method ?? '')
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    const child = spawn(backend, [], {
      env: {
        ...cleanEnv(root),
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? 'GET',
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        REMOTE_USER: 'fixture',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = Buffer.alloc(0);
    let sent = false;
    let bytes = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 65536) child.kill('SIGKILL');
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (sent) return void res.write(chunk);
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of buffer
        .subarray(0, end)
        .toString('utf8')
        .split('\r\n')) {
        const index = line.indexOf(':');
        const name = line.slice(0, index).toLowerCase();
        const value = line.slice(index + 1).trim();
        if (name === 'status') status = Number(value.slice(0, 3));
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      sent = true;
      res.write(buffer.subarray(end + 4));
      buffer = Buffer.alloc(0);
    });
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      if (!sent) res.writeHead(502);
      res.end('BACKEND_FAILED');
    });
    child.on('close', () => {
      clearTimeout(timer);
      if (!sent) res.writeHead(502);
      res.end();
    });
    req.pipe(child.stdin);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('MOCK_BIND_FAILED');
  return {
    url: `http://127.0.0.1:${address.port}/fixture.git`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
