import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  minimalEnvironment,
  Rejected,
  requireSuccess,
  runProcess,
} from './runner.js';
import { fixturePassword } from './policy.js';
import type { Runner, Result } from './runner.js';

export interface Trace {
  args: readonly string[];
  code: number | null;
  signal: string | null;
  outcome: string;
  reason: string;
  diagnostic?: string;
}
export class Docker {
  readonly trace: Trace[] = [];
  constructor(
    readonly executable: string,
    readonly config: string,
    readonly root: string,
    readonly context: string,
    private readonly runner: Runner = runProcess,
  ) {}
  async call(
    args: readonly string[],
    timeoutMs = 15_000,
    maxBytes = 256 * 1024,
  ): Promise<Result> {
    const argv = ['--config', this.config, '--context', this.context, ...args];
    const result = await this.runner({
      executable: this.executable,
      args: argv,
      cwd: this.root,
      env: minimalEnvironment(this.root),
      timeoutMs,
      maxBytes,
    });
    this.trace.push({
      args,
      code: result.code,
      signal: result.signal,
      outcome: result.outcome,
      reason: result.reason,
      ...(result.code !== 0
        ? { diagnostic: sanitizeDiagnostic(result.stderr, this.root) }
        : {}),
    });
    return result;
  }
  async text(args: readonly string[], timeoutMs?: number) {
    return requireSuccess(await this.call(args, timeoutMs));
  }
}
export function authorizeDesktop(
  name: string,
  endpoint: string,
  home: string,
  platform: string,
): void {
  if (
    platform !== 'darwin' ||
    name !== 'desktop-linux' ||
    endpoint !== `unix://${home}/.docker/run/docker.sock`
  )
    throw new Rejected('UNAUTHORIZED_DOCKER_TARGET');
}
export async function desktopDocker(root: string): Promise<Docker> {
  // No DOCKER_HOST/CONTEXT/config override is allowed to redirect the discovery call.
  if (
    [
      'DOCKER_HOST',
      'DOCKER_CONTEXT',
      'DOCKER_CONFIG',
      'DOCKER_TLS_VERIFY',
      'DOCKER_CERT_PATH',
    ].some((key) => process.env[key])
  )
    throw new Rejected('DOCKER_ENV_OVERRIDE');
  const executable = await realpath('/usr/local/bin/docker');
  if (executable !== '/Applications/Docker.app/Contents/Resources/bin/docker')
    throw new Rejected('UNAPPROVED_DOCKER_BINARY');
  const home = homedir();
  const discover = async (args: string[]) =>
    requireSuccess(
      await runProcess({
        executable,
        args,
        cwd: root,
        env: minimalEnvironment(home),
      }),
    );
  const name = (await discover(['context', 'show'])).trim();
  if (name !== 'desktop-linux')
    throw new Rejected('UNAUTHORIZED_DOCKER_CONTEXT');
  const context = z
    .array(
      z.object({
        Name: z.string(),
        Endpoints: z.object({ docker: z.object({ Host: z.string() }) }),
      }),
    )
    .length(1)
    .parse(JSON.parse(await discover(['context', 'inspect', name])))[0];
  if (!context) throw new Rejected('CONTEXT_MISSING');
  authorizeDesktop(
    context.Name,
    context.Endpoints.docker.Host,
    home,
    process.platform,
  );
  const config = path.join(root, 'docker-config');
  await mkdir(config, { mode: 0o700 });
  // No credentials or global user config are copied. Plugins come from the installed Docker app.
  await writeFile(
    path.join(config, 'config.json'),
    JSON.stringify({
      cliPluginsExtraDirs: [
        '/Applications/Docker.app/Contents/Resources/cli-plugins',
      ],
    }),
    { mode: 0o600, flag: 'wx' },
  );
  requireSuccess(
    await runProcess({
      executable,
      args: [
        '--config',
        config,
        'context',
        'create',
        name,
        '--docker',
        `host=${context.Endpoints.docker.Host}`,
      ],
      cwd: root,
      env: minimalEnvironment(root),
    }),
  );
  // The user's current context and config remain untouched.
  const client = new Docker(executable, config, root, name);
  const info = z
    .object({ OSType: z.literal('linux'), OperatingSystem: z.string() })
    .parse(
      JSON.parse(
        await client.text([
          'info',
          '--format',
          '{"OSType":{{json .OSType}},"OperatingSystem":{{json .OperatingSystem}}}',
        ]),
      ),
    );
  if (!info.OperatingSystem.includes('Docker Desktop'))
    throw new Rejected('NOT_DOCKER_DESKTOP');
  // Ensure accidental implicit .env lookup in the private HOME cannot contribute values.
  await readFile(path.join(config, 'config.json'));
  return client;
}

export function sanitizeDiagnostic(text: string, root: string): string {
  return text
    .replaceAll(fixturePassword, '[redacted]')
    .replaceAll(root, '<RUNROOT>')
    .replaceAll(homedir(), '<HOME>')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[redacted]@')
    .replace(
      /((?:password|token|secret|authorization)\s*[=:]\s*)[^\s,;]+/gi,
      '$1[redacted]',
    )
    .slice(-1500);
}
