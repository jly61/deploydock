import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { Docker } from './docker.js';
import {
  minimalEnvironment,
  Rejected,
  requireSuccess,
  runProcess,
} from './runner.js';

export function linuxRunId(root: string, platform: string): string {
  const match =
    /^\/home\/ubuntu\/deploydock-m0-02\/run-([a-f0-9]{16})\/work$/.exec(root);
  if (platform !== 'linux' || !match?.[1])
    throw new Rejected('LINUX_TARGET_PATH');
  return match[1];
}
export async function linuxDocker(root: string): Promise<Docker> {
  linuxRunId(root, process.platform);
  if (process.getuid?.() !== 1000 || process.getgid?.() !== 1000)
    throw new Rejected('WORKER_UID_GID');
  if (
    [
      'DOCKER_HOST',
      'DOCKER_CONTEXT',
      'DOCKER_CONFIG',
      'DOCKER_TLS_VERIFY',
      'DOCKER_CERT_PATH',
    ].some((k) => process.env[k])
  )
    throw new Rejected('DOCKER_ENV_OVERRIDE');
  const stat = await lstat(root);
  if (
    (await realpath(root)) !== root ||
    stat.isSymbolicLink() ||
    stat.uid !== 1000 ||
    (stat.mode & 0o777) !== 0o700
  )
    throw new Rejected('LINUX_WORKDIR_PERMISSIONS');
  const socket = await lstat('/var/run/docker.sock');
  if (
    !socket.isSocket() ||
    socket.uid !== 0 ||
    (socket.mode & 0o777) !== 0o660 ||
    !process.getgroups?.().includes(socket.gid)
  )
    throw new Rejected('LINUX_SOCKET_PERMISSIONS');
  const executable = await realpath('/usr/local/bin/docker');
  if (executable !== '/usr/local/bin/docker')
    throw new Rejected('LINUX_DOCKER_BINARY');
  const config = path.join(root, 'docker-config');
  await mkdir(config, { mode: 0o700 });
  await writeFile(path.join(config, 'config.json'), '{}', {
    mode: 0o600,
    flag: 'wx',
  });
  requireSuccess(
    await runProcess({
      executable,
      args: [
        '--config',
        config,
        'context',
        'create',
        'm0-02-linux',
        '--docker',
        'host=unix:///var/run/docker.sock',
      ],
      cwd: root,
      env: minimalEnvironment(root),
    }),
  );
  const docker = new Docker(executable, config, root, 'm0-02-linux');
  z.object({
    Name: z.literal('deploydock-test'),
    OSType: z.literal('linux'),
    Architecture: z.literal('aarch64'),
  }).parse(
    JSON.parse(
      await docker.text([
        'info',
        '--format',
        '{"Name":{{json .Name}},"OSType":{{json .OSType}},"Architecture":{{json .Architecture}}}',
      ]),
    ),
  );
  if (
    (
      await docker.text([
        'version',
        '--format',
        '{{.Client.Version}}/{{.Server.Version}}',
      ])
    ).trim() !== '29.1.3/29.1.3' ||
    (await docker.text(['compose', 'version', '--short'])).trim() !==
      '2.40.3+ds1-0ubuntu1~24.04.1'
  )
    throw new Rejected('LINUX_VERSION');
  return docker;
}
