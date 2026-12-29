import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { cleanEnv, command } from './git.js';
import { object, requireCheck } from './github-app.js';

export class RevocationFixture {
  readonly name: string;
  constructor(
    readonly root: string,
    readonly run: string,
  ) {
    this.name = `dd05b-${run}`;
  }
  docker(args: string[]) {
    return command(
      '/usr/bin/sudo',
      ['-n', 'docker', ...args],
      this.root,
      cleanEnv(this.root),
    );
  }
  async create() {
    const volumes = (
      await this.docker(['volume', 'ls', '--format', '{{.Name}}'])
    )
      .trim()
      .split('\n');
    const containers = (
      await this.docker(['ps', '-a', '--format', '{{.Names}}'])
    )
      .trim()
      .split('\n');
    requireCheck(
      !volumes.includes(this.name) && !containers.includes(this.name),
      'RESOURCE_ALREADY_EXISTS',
    );
    const images: unknown = JSON.parse(
      await this.docker(['image', 'inspect', 'node:22.19.0-bookworm-slim']),
    );
    requireCheck(
      Array.isArray(images) && images.length === 1,
      'FIXTURE_IMAGE_MISSING',
    );
    const image = object(images[0]);
    requireCheck(
      image['Architecture'] === 'arm64' &&
        Array.isArray(image['RepoDigests']) &&
        image['RepoDigests'].includes(
          'node@sha256:4a4884e8a44826194dff92ba316264f392056cbe243dcc9fd3551e71cea02b90',
        ) &&
        typeof image['Id'] === 'string',
      'FIXTURE_IMAGE_MISMATCH',
    );
    await this.docker([
      'volume',
      'create',
      '--label',
      `deploydock.m005b.run=${this.run}`,
      this.name,
    ]);
    const payload = JSON.stringify({
      fixture: 'M0-05 revocation sentinel',
      value: randomBytes(32).toString('hex'),
    });
    const script = `require('node:fs').writeFileSync('/data/business.json',${JSON.stringify(payload)},{flag:'wx',mode:0o600});setInterval(()=>{},1000);process.on('SIGTERM',()=>process.exit(0));`;
    const id = (
      await this.docker([
        'run',
        '-d',
        '--name',
        this.name,
        '--label',
        `deploydock.m005b.run=${this.run}`,
        '--network',
        'none',
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--memory',
        '64m',
        '--cpus',
        '0.25',
        '--pids-limit',
        '32',
        '--log-opt',
        'max-size=1m',
        '--mount',
        `type=volume,src=${this.name},dst=/data`,
        image['Id'],
        'node',
        '-e',
        script,
      ])
    ).trim();
    requireCheck(/^[a-f0-9]{64}$/.test(id), 'FIXTURE_CREATE_FAILED');
    await writeFile(`${this.root}/fixture-id`, id, { mode: 0o600, flag: 'wx' });
    return id;
  }
  async snapshot(id: string) {
    requireCheck(/^[a-f0-9]{64}$/.test(id), 'FIXTURE_ID_INVALID');
    const rows: unknown = JSON.parse(await this.docker(['inspect', id]));
    requireCheck(Array.isArray(rows) && rows.length === 1, 'FIXTURE_MISSING');
    const item = object(rows[0]);
    const state = object(item['State']);
    requireCheck(
      item['Id'] === id &&
        item['Name'] === `/${this.name}` &&
        object(object(item['Config'])['Labels'])['deploydock.m005b.run'] ===
          this.run,
      'FIXTURE_OWNERSHIP_MISMATCH',
    );
    requireCheck(
      state['Running'] === true &&
        Array.isArray(item['Mounts']) &&
        item['Mounts'].length === 1 &&
        object(item['Mounts'][0])['Name'] === this.name,
      'FIXTURE_STATE_MISMATCH',
    );
    const digest = (
      await this.docker([
        'exec',
        id,
        'node',
        '-e',
        "const fs=require('node:fs'),c=require('node:crypto');process.stdout.write(c.createHash('sha256').update(fs.readFileSync('/data/business.json')).digest('hex'))",
      ])
    ).trim();
    requireCheck(/^[a-f0-9]{64}$/.test(digest), 'DATA_DIGEST_INVALID');
    const volumes: unknown = JSON.parse(
      await this.docker(['volume', 'inspect', this.name]),
    );
    requireCheck(
      Array.isArray(volumes) && volumes.length === 1,
      'VOLUME_MISSING',
    );
    const volume = object(volumes[0]);
    requireCheck(
      object(volume['Labels'])['deploydock.m005b.run'] === this.run,
      'VOLUME_OWNERSHIP_MISMATCH',
    );
    return {
      containerId: id,
      name: this.name,
      running: true,
      startedAt: state['StartedAt'],
      restartCount: item['RestartCount'],
      imageId: item['Image'],
      volume: this.name,
      volumeCreatedAt: volume['CreatedAt'],
      dataSha256: digest,
    };
  }
}
