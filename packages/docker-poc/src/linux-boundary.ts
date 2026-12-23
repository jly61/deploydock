import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Docker } from './docker.js';
import type { Inventory } from './resources.js';
import { nodeImage, pgImage, runLabel } from './policy.js';
import { Rejected } from './runner.js';

// Trusted test harness only. These platform declarations never enter the user Compose allowlist.
const boundaryProbe = `
const net=require('node:net'),fs=require('node:fs');
(async()=>{
const targets=JSON.parse(process.argv[1]);
const tcp=[];
for(const t of targets) tcp.push(await new Promise(resolve=>{
const s=net.connect({host:t.host,port:t.port});
const done=v=>{s.destroy();resolve(v)};
s.setTimeout(1500,()=>done(false));s.once('connect',()=>done(true));s.once('error',()=>done(false));
}));
console.log(JSON.stringify({tcp,uid:process.getuid(),gid:process.getgid(),groups:process.getgroups(),
socket:fs.existsSync('/var/run/docker.sock'),docker:fs.existsSync('/usr/local/bin/docker')||fs.existsSync('/usr/bin/docker'),
platformFile:fs.existsSync('/platform/master.fixture'),platformEnv:Object.keys(process.env).some(k=>/^(DOCKER_|PLATFORM_)/.test(k)),
capEff:fs.readFileSync('/proc/self/status','utf8').match(/^CapEff:\\s*(.+)$/m)[1],
noNewPrivs:fs.readFileSync('/proc/self/status','utf8').match(/^NoNewPrivs:\\s*(.+)$/m)[1]}));
})().catch(()=>process.exit(1));`;
const probeSchema = z
  .object({
    tcp: z.array(z.boolean()),
    uid: z.number(),
    gid: z.number(),
    groups: z.array(z.number()),
    socket: z.boolean(),
    docker: z.boolean(),
    platformFile: z.boolean(),
    platformEnv: z.boolean(),
    capEff: z.string(),
    noNewPrivs: z.string(),
  })
  .strict();
const stateSchema = z.object({
  id: z.string(),
  name: z.string(),
  image: z.string(),
  labels: z.record(z.string(), z.string()),
  state: z.string(),
  exitCode: z.number().int(),
  health: z.string(),
  user: z.string(),
  privileged: z.boolean(),
  caps: z.array(z.string()).nullable(),
  security: z.array(z.string()).nullable(),
  networkMode: z.string(),
  ports: z.unknown(),
  mounts: z.array(
    z.object({
      Type: z.string(),
      Source: z.string(),
      Destination: z.string(),
      RW: z.boolean(),
      Name: z.string().optional(),
    }),
  ),
  networks: z.record(
    z.string(),
    z.object({ IPAddress: z.string(), NetworkID: z.string() }),
  ),
});
const stateFormat =
  '{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}},"labels":{{json .Config.Labels}},"state":{{json .State.Status}},"exitCode":{{json .State.ExitCode}},"health":{{with index .State "Health"}}{{json .Status}}{{else}}"none"{{end}},"user":{{json .Config.User}},"privileged":{{json .HostConfig.Privileged}},"caps":{{json .HostConfig.CapDrop}},"security":{{json .HostConfig.SecurityOpt}},"networkMode":{{json .HostConfig.NetworkMode}},"ports":{{json .HostConfig.PortBindings}},"mounts":{{json .Mounts}},"networks":{{json .NetworkSettings.Networks}}}';
type State = z.infer<typeof stateSchema>;
export class LinuxBoundary {
  readonly evidence: Record<string, unknown> = {};
  private readonly owned: State[] = [];
  private readonly prefix: string;
  constructor(
    private readonly docker: Docker,
    private readonly runId: string,
  ) {
    this.prefix = `ddm002-${runId}`;
  }
  private async inspect(id: string) {
    return stateSchema.parse(
      JSON.parse(
        await this.docker.text([
          'container',
          'inspect',
          '--format',
          stateFormat,
          id,
        ]),
      ),
    );
  }
  private async fresh(kind: 'network' | 'volume', name: string) {
    if (
      (
        await this.docker.text([
          kind,
          'ls',
          '--format',
          '{{.Name}}',
          '--filter',
          `name=^${name}$`,
        ])
      ).trim()
    )
      throw new Rejected('PLATFORM_RESOURCE_EXISTS');
  }
  private async create(
    role: string,
    options: string[],
    image: string,
    command: string[],
  ) {
    const name = `${this.prefix}-${role}`;
    const id = (
      await this.docker.text(
        [
          'container',
          'create',
          '--name',
          name,
          '--label',
          `${runLabel}=${this.runId}`,
          '--label',
          'io.deploydock.poc.role=' + role,
          '--log-opt',
          'max-size=1m',
          '--log-opt',
          'max-file=1',
          ...options,
          image,
          ...command,
        ],
        30_000,
      )
    ).trim();
    if (!/^[a-f0-9]{64}$/.test(id))
      throw new Rejected('PLATFORM_CREATE_UNKNOWN');
    const value = await this.inspect(id);
    if (
      value.id !== id ||
      value.name !== `/${name}` ||
      value.labels[runLabel] !== this.runId
    )
      throw new Rejected('PLATFORM_ID');
    this.owned.push(value);
    await this.docker.text(['container', 'start', id]);
    return id;
  }
  private async probe(id: string, targets: { host: string; port: number }[]) {
    return probeSchema.parse(
      JSON.parse(
        await this.docker.text(
          ['exec', id, 'node', '-e', boundaryProbe, JSON.stringify(targets)],
          15_000,
        ),
      ),
    );
  }
  async run(projects: Inventory[]) {
    const management = `${this.prefix}-management`,
      apiNet = `${this.prefix}-api`,
      volume = `${this.prefix}-sentinel-pgdata`;
    for (const name of [management, apiNet]) {
      await this.fresh('network', name);
      await this.docker.text([
        'network',
        'create',
        '--internal',
        '--label',
        `${runLabel}=${this.runId}`,
        name,
      ]);
    }
    await this.fresh('volume', volume);
    await this.docker.text([
      'volume',
      'create',
      '--label',
      `${runLabel}=${this.runId}`,
      volume,
    ]);
    this.evidence.resourceNames = { management, apiNet, volume };
    const pg = await this.create(
      'sentinel-pg',
      [
        '--network',
        management,
        '--memory',
        '256m',
        '--env',
        'POSTGRES_PASSWORD=fixture_only_placeholder',
        '--env',
        'POSTGRES_USER=fixture',
        '--mount',
        `type=volume,src=${volume},dst=/var/lib/postgresql/data`,
        '--health-cmd',
        'pg_isready -U fixture',
        '--health-interval',
        '2s',
        '--health-timeout',
        '3s',
        '--health-retries',
        '30',
      ],
      pgImage,
      [],
    );
    const restricted = [
      '--user',
      '1000:1000',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--read-only',
      '--memory',
      '128m',
      '--pids-limit',
      '64',
    ];
    const admin = await this.create(
      'sentinel-admin',
      [...restricted, '--network', management],
      nodeImage,
      [
        'node',
        '-e',
        "process.on('SIGTERM',()=>process.exit(0));require('node:http').createServer((q,s)=>s.end('fixture')).listen(9090,'0.0.0.0')",
      ],
    );
    const api = await this.create(
      'api-probe',
      [...restricted, '--network', apiNet],
      nodeImage,
      [
        'node',
        '-e',
        "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)",
      ],
    );
    for (let n = 0; n < 30; n++) {
      if ((await this.inspect(pg)).health === 'healthy') break;
      if (n === 29) throw new Rejected('SENTINEL_HEALTH');
      await new Promise((r) => setTimeout(r, 1000));
    }
    const pgState = await this.inspect(pg),
      adminState = await this.inspect(admin);
    const pgIP = pgState.networks[management]?.IPAddress,
      adminIP = adminState.networks[management]?.IPAddress;
    if (!pgIP || !adminIP) throw new Rejected('SENTINEL_IP');
    const targets = [
      { host: pgIP, port: 5432 },
      { host: adminIP, port: 9090 },
    ];
    const positive = await this.probe(admin, targets);
    if (!positive.tcp.every(Boolean))
      throw new Rejected('SENTINEL_POSITIVE_CONTROL');
    const negatives = [];
    for (const id of [
      api,
      ...projects.map(
        (p) =>
          p.containers.find(
            (c) => c.labels['com.docker.compose.service'] === 'app',
          )?.id,
      ),
    ]) {
      if (!id) throw new Rejected('APP_MISSING');
      const value = await this.probe(id, targets),
        actual = await this.inspect(id);
      if (
        value.tcp.some(Boolean) ||
        value.socket ||
        value.docker ||
        value.platformFile ||
        value.platformEnv ||
        value.uid !== 1000 ||
        actual.privileged ||
        actual.mounts.length ||
        Object.keys(actual.networks).includes(management)
      )
        throw new Rejected('BOUNDARY_FAILED');
      if (
        id === api &&
        (value.capEff !== '0000000000000000' || value.noNewPrivs !== '1')
      )
        throw new Rejected('API_CAPABILITIES');
      negatives.push({ id, probe: value, actual });
    }
    this.evidence.management = {
      targets,
      positive,
      negatives,
      pg: pgState,
      admin: adminState,
    };
    const file = path.join(this.docker.root, 'mapping.fixture');
    await writeFile(file, `mapping:${this.runId}`, { mode: 0o600, flag: 'wx' });
    const bind = await this.create(
      'bind-probe',
      [
        ...restricted,
        '--network',
        'none',
        '--mount',
        `type=bind,src=${file},dst=/probe,readonly`,
      ],
      nodeImage,
      [
        'node',
        '-e',
        "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)",
      ],
    );
    const mappingScript =
      "const fs=require('node:fs');let writeCode;try{fs.writeFileSync('/probe','changed')}catch(e){writeCode=e.code}const s=fs.statSync('/probe');console.log(JSON.stringify({value:fs.readFileSync('/probe','utf8'),uid:s.uid,gid:s.gid,mode:s.mode&511,writeCode}))";
    const mapping = z
      .object({
        value: z.literal(`mapping:${this.runId}`),
        uid: z.literal(1000),
        gid: z.literal(1000),
        mode: z.literal(0o600),
        writeCode: z.literal('EROFS'),
      })
      .parse(
        JSON.parse(
          await this.docker.text(['exec', bind, 'node', '-e', mappingScript]),
        ),
      );
    const denied = JSON.parse(
      await this.docker.text([
        'exec',
        '--user',
        '2000:2000',
        bind,
        'node',
        '-e',
        "try{require('node:fs').readFileSync('/probe');process.exitCode=1}catch(e){console.log(JSON.stringify({code:e.code,uid:process.getuid()}))}",
      ]),
    );
    z.object({ code: z.literal('EACCES'), uid: z.literal(2000) }).parse(denied);
    if ((await readFile(file, 'utf8')) !== `mapping:${this.runId}`)
      throw new Rejected('MAPPING_CHANGED');
    const directory = await stat(this.docker.root);
    this.evidence.mapping = {
      hostPath: file,
      workerPath: file,
      probePath: '/probe',
      mapping,
      denied,
      directory: {
        uid: directory.uid,
        gid: directory.gid,
        mode: directory.mode & 0o777,
      },
      actual: await this.inspect(bind),
    };
    const worker = await this.inspect(`${this.prefix}-worker`);
    if (
      worker.user !== '1000:1000' ||
      worker.privileged ||
      worker.networkMode !== 'none' ||
      worker.mounts.length !== 2 ||
      !worker.mounts.some(
        (m) =>
          m.Source === this.docker.root &&
          m.Destination === this.docker.root &&
          m.RW,
      ) ||
      !worker.mounts.some(
        (m) =>
          m.Source === '/var/run/docker.sock' &&
          m.Destination === '/var/run/docker.sock',
      )
    )
      throw new Rejected('WORKER_BOUNDARY');
    this.evidence.pgPermissions = [];
    const pgPermissions: { id: string; owner: string; processUid: string }[] =
      [];
    for (const id of [
      pg,
      ...projects.flatMap((p) =>
        p.containers
          .filter((c) => c.labels['com.docker.compose.service'] === 'db')
          .map((c) => c.id),
      ),
    ]) {
      const owner = (
        await this.docker.text([
          'exec',
          id,
          'stat',
          '-c',
          '%u:%g:%a',
          '/var/lib/postgresql/data',
        ])
      ).trim();
      const status = await this.docker.text([
        'exec',
        id,
        'cat',
        '/proc/1/status',
      ]);
      const processUid = status.match(/^Uid:\s*(.+)$/m)?.[1] ?? '';
      if (
        owner !== '999:999:700' ||
        processUid
          .trim()
          .split(/\s+/)
          .some((id) => id !== '999')
      )
        throw new Rejected('PG_PERMISSIONS');
      pgPermissions.push({ id, owner, processUid });
    }
    this.evidence.pgPermissions = pgPermissions;
    this.evidence.worker = {
      uid: process.getuid?.(),
      gid: process.getgid?.(),
      groups: process.getgroups?.(),
      actual: worker,
    };
    const images: unknown[] = [];
    this.evidence.images = images;
    for (const image of [
      nodeImage,
      pgImage,
      ...projects.map(
        (p) =>
          p.containers.find(
            (c) => c.labels['com.docker.compose.service'] === 'app',
          )?.image,
      ),
    ]) {
      if (!image) throw new Rejected('IMAGE_MISSING');
      const actual = z
        .object({
          id: z.string(),
          arch: z.literal('arm64'),
          os: z.literal('linux'),
          digests: z.array(z.string()).nullable(),
        })
        .parse(
          JSON.parse(
            await this.docker.text([
              'image',
              'inspect',
              '--format',
              '{"id":{{json .Id}},"arch":{{json .Architecture}},"os":{{json .Os}},"digests":{{json .RepoDigests}}}',
              image,
            ]),
          ),
        );
      images.push(actual);
    }
  }
  async stop() {
    const stopped = [];
    for (const known of this.owned) {
      const actual = await this.inspect(known.id);
      if (
        actual.id !== known.id ||
        actual.name !== known.name ||
        actual.image !== known.image ||
        actual.labels[runLabel] !== this.runId
      )
        throw new Rejected('PLATFORM_STOP_ID');
      await this.docker.text(
        ['container', 'stop', '--time', '10', known.id],
        20_000,
      );
      const after = await this.inspect(known.id);
      if (after.state !== 'exited' || after.exitCode !== 0)
        throw new Rejected('PLATFORM_STOP_STATE');
      stopped.push(after);
    }
    this.evidence.stopped = stopped;
  }
}
