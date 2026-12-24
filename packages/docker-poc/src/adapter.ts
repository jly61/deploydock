import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { Docker } from './docker.js';
import {
  confined,
  controlled,
  parseRaw,
  projectKey,
  validateEffective,
  validateTree,
} from './policy.js';
import { assertAbsent, identity, inspect } from './resources.js';
import type { Identity, Inventory } from './resources.js';
import { Rejected, requireSuccess } from './runner.js';

const actionSchema = z.enum(['stop', 'start', 'restart']);
interface Project {
  key: string;
  root: string;
  config: string;
  raw: string;
  approved: string;
  files: Record<string, string>;
  known?: Identity;
  uncertain: boolean;
}
export class Adapter {
  private readonly projects = new Map<string, Project>();
  constructor(
    private readonly docker: Docker,
    private readonly runId: string,
  ) {}
  private project(key: string): Project {
    projectKey(key);
    const project = this.projects.get(key);
    if (!project || project.uncertain) throw new Rejected('UNKNOWN_PROJECT');
    return project;
  }
  private compose(project: Project, args: string[]) {
    return [
      'compose',
      '--project-name',
      project.key,
      '--project-directory',
      project.root,
      '--env-file',
      path.join(project.root, 'empty.env'),
      '-f',
      project.config,
      ...args,
    ];
  }
  async register(
    key: string,
    root: string,
    file = 'compose.yaml',
  ): Promise<void> {
    projectKey(key);
    if (this.projects.has(key)) throw new Rejected('DUPLICATE_PROJECT');
    if (key !== `ddm002-${this.runId}-a` && key !== `ddm002-${this.runId}-b`)
      throw new Rejected('RUN_KEY');
    if (path.dirname(root) !== this.docker.root || path.basename(root) !== key)
      throw new Rejected('WORKDIR');
    if ((await lstat(root)).isSymbolicLink())
      throw new Rejected('WORKDIR_SYMLINK');
    const source = await confined(root, file);
    if ((await lstat(source)).size > 32768) throw new Rejected('YAML_SIZE');
    const raw = await readFile(source, 'utf8');
    const spec = parseRaw(raw);
    await validateTree(root, spec);
    const config = path.join(root, 'controlled.json');
    const approved = JSON.stringify(controlled(spec, key, this.runId));
    const files: Record<string, string> = {};
    for (const name of [
      'Dockerfile',
      'package.json',
      'package-lock.json',
      'server.mjs',
      'probe.mjs',
      '.dockerignore',
    ]) {
      const relative = `${spec.services.app.build.context}/${name}`;
      files[relative] = await readFile(await confined(root, relative), 'utf8');
    }
    await writeFile(path.join(root, 'empty.env'), '', {
      flag: 'wx',
      mode: 0o600,
    });
    await writeFile(config, approved, { flag: 'wx', mode: 0o600 });
    const project: Project = {
      key,
      root,
      config,
      raw,
      approved,
      files,
      uncertain: false,
    };
    const result = await this.docker.call(
      this.compose(project, ['config', '--format', 'json']),
    );
    const effective: unknown = JSON.parse(requireSuccess(result));
    validateEffective(effective, spec, key, this.runId, root);
    await assertAbsent(this.docker, key);
    this.projects.set(key, project);
  }
  private async unchanged(project: Project) {
    if ((await lstat(project.root)).isSymbolicLink())
      throw new Rejected('WORKDIR_SYMLINK');
    const spec = parseRaw(project.raw);
    await validateTree(project.root, spec);
    for (const [file, content] of Object.entries(project.files)) {
      if (
        (await readFile(await confined(project.root, file), 'utf8')) !== content
      )
        throw new Rejected('WORKTREE_CHANGED');
    }
    if (
      (await readFile(
        await confined(project.root, 'controlled.json'),
        'utf8',
      )) !== project.approved ||
      (await readFile(await confined(project.root, 'empty.env'), 'utf8')) !== ''
    )
      throw new Rejected('CONFIG_CHANGED');
  }
  async snapshot(key: string): Promise<Inventory> {
    const project = this.project(key);
    if (!project.known) throw new Rejected('NOT_CREATED');
    return inspect(this.docker, key, this.runId, project.known);
  }
  private async allOwned() {
    for (const project of this.projects.values())
      if (project.known) await this.snapshot(project.key);
  }
  async up(key: string): Promise<Inventory> {
    const project = this.project(key);
    if (project.known) throw new Rejected('ALREADY_CREATED');
    await this.unchanged(project);
    await this.allOwned();
    await assertAbsent(this.docker, key);
    const result = await this.docker.call(
      this.compose(project, [
        'up',
        '-d',
        '--build',
        '--wait',
        '--wait-timeout',
        '90',
      ]),
      240_000,
      512 * 1024,
    );
    if (result.outcome !== 'completed' || result.code !== 0) {
      project.uncertain = true;
      requireSuccess(result);
    }
    // Only a successful, uniquely claimed create can establish the identity ledger.
    try {
      const inventory = await inspect(this.docker, key, this.runId);
      project.known = identity(inventory);
      if (
        !inventory.containers.every(
          (c) => c.state === 'running' && c.health === 'healthy',
        )
      )
        throw new Rejected('NOT_HEALTHY');
      return inventory;
    } catch (error) {
      project.uncertain = true;
      throw error;
    }
  }
  async action(
    key: string,
    action: unknown,
    expectedContainerIds?: readonly string[],
  ): Promise<Inventory> {
    const parsed = actionSchema.safeParse(action);
    if (!parsed.success) throw new Rejected('ACTION');
    const project = this.project(key);
    await this.unchanged(project);
    const before = await this.snapshot(key);
    if (
      expectedContainerIds &&
      (expectedContainerIds.length !== 2 ||
        new Set(expectedContainerIds).size !== 2 ||
        expectedContainerIds.some(
          (id) => !before.containers.some((c) => c.id === id),
        ))
    )
      throw new Rejected('CROSS_PROJECT_ID');
    await this.allOwned();
    const result = await this.docker.call(
      this.compose(project, [parsed.data]),
      30_000,
    );
    if (result.outcome !== 'completed' || result.code !== 0) {
      project.uncertain = true;
      requireSuccess(result);
    }
    try {
      const observed = await this.snapshot(key);
      const wanted = parsed.data === 'stop' ? 'exited' : 'running';
      if (observed.containers.some((c) => c.state !== wanted))
        throw new Rejected('STATE_MISMATCH');
      return observed; // Health after start/restart may be starting; the caller must probe.
    } catch (error) {
      project.uncertain = true;
      throw error;
    }
  }
  async logs(key: string): Promise<string[]> {
    const project = this.project(key);
    await this.unchanged(project);
    await this.snapshot(key);
    const raw = requireSuccess(
      await this.docker.call(
        this.compose(project, ['logs', '--no-color', '--tail', '10', 'app']),
        10_000,
        8192,
      ),
    );
    // A trusted fixture has one approved log event. Never emit arbitrary program output.
    return raw
      .split('\n')
      .filter(Boolean)
      .map((line) =>
        /\bfixture\.ready$/.test(line) ? 'fixture.ready' : '[redacted]',
      );
  }
  async probe(
    key: string,
    action: 'health' | 'read' | 'write' | 'isolation',
    value?: string,
  ) {
    if (!['health', 'read', 'write', 'isolation'].includes(action))
      throw new Rejected('PROBE');
    if (action === 'write' && !['a', 'b'].includes(value ?? ''))
      throw new Rejected('MARKER');
    let target: string | undefined;
    if (action === 'isolation') {
      if (!value || value === key) throw new Rejected('PROBE_TARGET');
      const other = await this.snapshot(value);
      target = other.containers.find(
        (c) => c.labels['com.docker.compose.service'] === 'app',
      )?.networks[`${value}_default`]?.IPAddress;
      if (!target || !/^\d{1,3}(\.\d{1,3}){3}$/.test(target))
        throw new Rejected('PROBE_TARGET');
    }
    const project = this.project(key);
    await this.unchanged(project);
    await this.snapshot(key);
    const args = ['exec', '-T', 'app', 'node', 'probe.mjs', action];
    if (action === 'write' && value) args.push(value);
    if (target) args.push(target);
    const result = await this.docker.call(
      this.compose(project, args),
      8000,
      4096,
    );
    const data: unknown = JSON.parse(requireSuccess(result));
    if (action === 'read')
      return z
        .object({ marker: z.enum(['a', 'b']) })
        .strict()
        .parse(data);
    if (action === 'isolation')
      return z
        .object({
          reachable: z.literal(false),
          socketPresent: z.literal(false),
        })
        .strict()
        .parse(data);
    return z
      .object({ status: z.literal(action === 'write' ? 'written' : 'ok') })
      .strict()
      .parse(data);
  }
}
