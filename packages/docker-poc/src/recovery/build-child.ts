import { spawn } from 'node:child_process';
import { open, writeFile } from 'node:fs/promises';
import { load } from './io.js';
const root = process.argv[2] ?? '';
async function run() {
  const c = await load(root);
  const log = await open(`${root}/build.log`, 'a', 0o600);
  const child = spawn(
    '/usr/bin/sudo',
    [
      '-n',
      '/usr/bin/docker',
      '--config',
      `${root}/docker-config`,
      '--context',
      'default',
      'build',
      '--progress=plain',
      '--no-cache',
      '--pull=false',
      '--network=none',
      '--label',
      `io.deploydock.poc.run=${c.runId}`,
      '-t',
      `ddm004-${c.runId}:interrupted`,
      `${root}/slow-build`,
    ],
    {
      detached: true,
      stdio: ['ignore', log.fd, log.fd],
      env: { PATH: '/usr/bin:/bin', HOME: root },
    },
  );
  await writeFile(`${root}/build-pid`, String(child.pid));
  child.once('exit', (code) => {
    process.exitCode = code ?? 2;
    void log.close();
  });
}
void run();
