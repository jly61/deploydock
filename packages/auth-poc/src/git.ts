import { spawn } from 'node:child_process';
import { mkdir, chmod, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

export function cleanEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin:/usr/local/bin',
    HOME: home,
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'https:http:file',
  };
}
export async function command(
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input?: string | Buffer,
  timeoutMs = 60000,
  captureStderr = false,
) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output: Buffer[] = [];
    let count = 0;
    let exceeded = false;
    const stop = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* Already exited. */
        }
      }
    };
    const timer = setTimeout(stop, timeoutMs);
    const collect = (chunk: Buffer) => {
      count += chunk.length;
      if (count > 4 * 1024 * 1024) {
        exceeded = true;
        stop();
      } else output.push(chunk);
    };
    child.stdout.on('data', collect);
    // Raw stderr may contain URLs/credentials. Never propagate it into errors/evidence.
    child.stderr.on('data', (chunk: Buffer) => {
      if (captureStderr) collect(chunk);
    });
    child.stdin.on('error', () => {});
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('PROCESS_START_FAILED'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && !exceeded)
        resolve(Buffer.concat(output).toString('utf8'));
      else reject(new Error('PROCESS_FAILED'));
    });
    child.stdin.end(input);
  });
}
export const gitBase = [
  '-c',
  'credential.helper=',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'http.followRedirects=false',
];
export async function anonymousGit(root: string, proxy?: string) {
  const home = join(root, 'anonymous-home');
  const checkout = join(root, 'anonymous-checkout');
  await mkdir(home, { mode: 0o700 });
  await mkdir(checkout, { mode: 0o700 });
  const env = cleanEnv(home);
  if (proxy) {
    const address = new URL(proxy);
    if (
      address.protocol !== 'http:' ||
      address.hostname !== '127.0.0.1' ||
      address.username ||
      address.password ||
      address.pathname !== '/' ||
      address.search ||
      address.hash
    )
      throw new Error('UNTRUSTED_PROXY');
    env['https_proxy'] = address.origin;
  }
  const url = 'https://github.com/octocat/Hello-World.git';
  const run = (args: string[]) =>
    command('/usr/bin/git', [...gitBase, ...args], checkout, env);
  const heads = await run(['ls-remote', '--heads', url]);
  const expected = heads
    .split('\n')
    .find((line) => line.endsWith('\trefs/heads/master'))
    ?.split('\t')[0];
  if (!expected || !/^[0-9a-f]{40}$/.test(expected))
    throw new Error('BRANCH_NOT_FOUND');
  await run(['init', '--quiet']);
  await run(['fetch', '--quiet', '--depth=1', url, expected]);
  const actual = (await run(['rev-parse', 'FETCH_HEAD'])).trim();
  if (actual !== expected) throw new Error('SHA_MISMATCH');
  return {
    url,
    branch: 'master',
    expected,
    actual,
    status: 'PASS',
    inheritedCredentialEnvironment: false,
    globalConfiguration: false,
    executedSourceScripts: false,
    transport: proxy ? 'existing loopback HTTP proxy, process only' : 'direct',
  };
}
export async function credentialFetch(
  root: string,
  url: string,
  sha: string,
  token: string,
  suffix: string,
  observations: string[],
  operation: 'fetch' | 'refs' = 'fetch',
) {
  const temporary = join(root, `credential-${suffix}`);
  const checkout = join(root, `fetch-${suffix}`);
  await mkdir(temporary, { mode: 0o700 });
  await mkdir(checkout, { mode: 0o700 });
  const socket = join(temporary, 's');
  // Linux Unix socket paths are limited to 108 bytes. The harness uses a short root.
  if (Buffer.byteLength(socket) >= 104) throw new Error('SOCKET_PATH_TOO_LONG');
  const target = new URL(url);
  const broker = createServer({ allowHalfOpen: true }, (connection) => {
    let input = '';
    connection.setTimeout(3000, () => connection.destroy());
    connection.on('data', (data: Buffer) => {
      input += data.toString('utf8');
      if (input.length > 4096) return void connection.destroy();
    });
    connection.on('end', () => {
      const fields = Object.fromEntries(
        input
          .trim()
          .split('\n')
          .map((line) => {
            const at = line.indexOf('=');
            return [line.slice(0, at), line.slice(at + 1)];
          }),
      );
      if (
        fields['protocol'] === target.protocol.slice(0, -1) &&
        fields['host'] === target.host &&
        fields['path'] === target.pathname.slice(1)
      )
        connection.end(`username=x-access-token\npassword=${token}\n\n`);
      else connection.end('\n');
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      broker.once('error', reject);
      broker.listen(socket, resolve);
    });
    await chmod(socket, 0o600);
    const helper = join(temporary, 'helper.cjs');
    await writeFile(
      helper,
      `const net=require('node:net');if(process.argv[2]==='get'){let x='';process.stdin.on('data',d=>x+=d);process.stdin.on('end',()=>{const s=net.connect(${JSON.stringify(socket)},()=>s.end(x));s.on('data',d=>process.stdout.write(d));s.on('error',()=>process.exitCode=1);});}`,
      { mode: 0o600 },
    );
    // Both paths are fixture-owned, reject shell metacharacters before helper shell syntax.
    if (![process.execPath, helper].every((path) => /^[\w/.-]+$/.test(path)))
      throw new Error('UNSAFE_HELPER_PATH');
    const env = cleanEnv(temporary);
    const args = [
      ...gitBase,
      '-c',
      `credential.helper=!${process.execPath} ${helper}`,
      '-c',
      'credential.useHttpPath=true',
    ];
    observations.push(JSON.stringify({ url, args, env }));
    await command('/usr/bin/git', [...args, 'init', '--quiet'], checkout, env);
    if (operation === 'refs')
      return await command(
        '/usr/bin/git',
        [...args, 'ls-remote', '--symref', url, 'HEAD', 'refs/heads/*'],
        checkout,
        env,
      );
    await command(
      '/usr/bin/git',
      [...args, 'fetch', '--quiet', '--depth=1', url, sha],
      checkout,
      env,
    );
    return (
      await command(
        '/usr/bin/git',
        [...gitBase, 'rev-parse', 'FETCH_HEAD'],
        checkout,
        env,
      )
    ).trim();
  } finally {
    if (broker.listening)
      await new Promise<void>((resolve) => broker.close(() => resolve()));
    await rm(temporary, { recursive: true, force: true });
  }
}
