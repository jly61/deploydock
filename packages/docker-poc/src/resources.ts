import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { Rejected } from './runner.js';
import { runLabel } from './policy.js';
import type { Docker } from './docker.js';

const labels = z.record(z.string(), z.string());
const containerSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string(),
  labels,
  state: z.string(),
  health: z.string(),
  startedAt: z.string(),
  restartCount: z.number().int().nonnegative(),
  image: z.string(),
  networks: z.record(
    z.string(),
    z.object({ NetworkID: z.string(), IPAddress: z.string() }),
  ),
  mounts: z.array(
    z.object({
      Type: z.string(),
      Name: z.string().optional(),
      Destination: z.string(),
    }),
  ),
  privileged: z.boolean(),
  networkMode: z.string(),
  pidMode: z.string(),
  ipcMode: z.string(),
  ports: z.record(z.string(), z.unknown()).nullable(),
});
const networkSchema = z.object({
  id: z.string(),
  name: z.string(),
  labels,
  created: z.string(),
  driver: z.string(),
  internal: z.boolean(),
  containers: z.record(z.string(), z.unknown()),
});
const volumeSchema = z.object({
  name: z.string(),
  labels,
  created: z.string(),
  driver: z.string(),
  options: z.unknown(),
});
export type Container = z.infer<typeof containerSchema>;
export interface Inventory {
  containers: Container[];
  network: z.infer<typeof networkSchema>;
  volume: z.infer<typeof volumeSchema>;
}
export interface Identity {
  containers: { id: string; name: string; service: string; image: string }[];
  network: { id: string; created: string };
  volume: { name: string; created: string };
}
const containerFormat =
  '{"id":{{json .Id}},"name":{{json .Name}},"labels":{{json .Config.Labels}},"state":{{json .State.Status}},"health":{{with index .State "Health"}}{{json .Status}}{{else}}"none"{{end}},"startedAt":{{json .State.StartedAt}},"restartCount":{{json .RestartCount}},"image":{{json .Image}},"networks":{{json .NetworkSettings.Networks}},"mounts":{{json .Mounts}},"privileged":{{json .HostConfig.Privileged}},"networkMode":{{json .HostConfig.NetworkMode}},"pidMode":{{json .HostConfig.PidMode}},"ipcMode":{{json .HostConfig.IpcMode}},"ports":{{json .HostConfig.PortBindings}}}';
const networkFormat =
  '{"id":{{json .Id}},"name":{{json .Name}},"labels":{{json .Labels}},"created":{{json .Created}},"driver":{{json .Driver}},"internal":{{json .Internal}},"containers":{{json .Containers}}}';
const volumeFormat =
  '{"name":{{json .Name}},"labels":{{json .Labels}},"created":{{json .CreatedAt}},"driver":{{json .Driver}},"options":{{json .Options}}}';
export function identity(inventory: Inventory): Identity {
  return {
    containers: inventory.containers
      .map((c) => ({
        id: c.id,
        name: c.name,
        service: c.labels['com.docker.compose.service'] ?? '',
        image: c.image,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    network: { id: inventory.network.id, created: inventory.network.created },
    volume: { name: inventory.volume.name, created: inventory.volume.created },
  };
}
export function verifyOwnership(
  value: Inventory,
  key: string,
  runId: string,
  known?: Identity,
): void {
  const all = [...value.containers, value.network, value.volume];
  if (
    all.some(
      (resource) =>
        resource.labels[runLabel] !== runId ||
        resource.labels['com.docker.compose.project'] !== key,
    )
  )
    throw new Rejected('RESOURCE_LABEL');
  if (
    value.containers.length !== 2 ||
    new Set(value.containers.map((c) => c.labels['com.docker.compose.service']))
      .size !== 2
  )
    throw new Rejected('RESOURCE_COUNT');
  for (const container of value.containers) {
    const service = container.labels['com.docker.compose.service'];
    if (
      !['app', 'db'].includes(service ?? '') ||
      container.name !== `/${key}-${service}-1`
    )
      throw new Rejected('RESOURCE_NAME');
    if (
      container.privileged ||
      container.pidMode ||
      !['private', ''].includes(container.ipcMode) ||
      container.networkMode !== `${key}_default` ||
      (container.ports && Object.keys(container.ports).length)
    )
      throw new Rejected('RESOURCE_PRIVILEGE');
    const connections = Object.entries(container.networks);
    if (
      connections.some(
        ([name, network]) =>
          name !== `${key}_default` ||
          (network.NetworkID && network.NetworkID !== value.network.id),
      )
    )
      throw new Rejected('RESOURCE_NETWORK');
    if (
      container.state === 'running' &&
      (connections.length !== 1 ||
        connections[0]?.[1].NetworkID !== value.network.id)
    )
      throw new Rejected('RESOURCE_NETWORK');
    if (service === 'app' && container.mounts.length !== 0)
      throw new Rejected('RESOURCE_MOUNT');
    if (
      service === 'db' &&
      (container.mounts.length !== 1 ||
        container.mounts[0]?.Type !== 'volume' ||
        container.mounts[0]?.Name !== `${key}_pgdata` ||
        container.mounts[0]?.Destination !== '/var/lib/postgresql/data')
    )
      throw new Rejected('RESOURCE_MOUNT');
  }
  if (
    value.network.name !== `${key}_default` ||
    value.volume.name !== `${key}_pgdata` ||
    value.network.driver !== 'bridge' ||
    value.network.internal ||
    value.volume.driver !== 'local' ||
    (value.volume.options && Object.keys(value.volume.options).length)
  )
    throw new Rejected('RESOURCE_STORAGE');
  if (
    Object.keys(value.network.containers).some(
      (id) => !value.containers.some((c) => c.id === id),
    )
  )
    throw new Rejected('FOREIGN_NETWORK_MEMBER');
  if (known && !isDeepStrictEqual(identity(value), known))
    throw new Rejected('RESOURCE_ID_CHANGED');
}
function lines(output: string) {
  return output.trim().split('\n').filter(Boolean).sort();
}
export async function discoverIds(docker: Docker, key: string) {
  return {
    containers: lines(
      await docker.text([
        'container',
        'ls',
        '-aq',
        '--no-trunc',
        '--filter',
        `label=com.docker.compose.project=${key}`,
      ]),
    ),
    networks: lines(
      await docker.text([
        'network',
        'ls',
        '-q',
        '--no-trunc',
        '--filter',
        `label=com.docker.compose.project=${key}`,
      ]),
    ),
    volumes: lines(
      await docker.text([
        'volume',
        'ls',
        '-q',
        '--filter',
        `label=com.docker.compose.project=${key}`,
      ]),
    ),
  };
}
export async function assertAbsent(docker: Docker, key: string): Promise<void> {
  const ids = await discoverIds(docker, key);
  const namedContainers = await docker.text([
    'container',
    'ls',
    '-aq',
    '--filter',
    `name=^/${key}-(app|db)-1$`,
  ]);
  const namedNetwork = await docker.text([
    'network',
    'ls',
    '--format',
    '{{.Name}}',
    '--filter',
    `name=^${key}_default$`,
  ]);
  const namedVolume = await docker.text([
    'volume',
    'ls',
    '--format',
    '{{.Name}}',
    '--filter',
    `name=^${key}_pgdata$`,
  ]);
  if (
    Object.values(ids).some((list) => list.length) ||
    namedContainers.trim() ||
    namedNetwork.trim() ||
    namedVolume.trim()
  )
    throw new Rejected('EXISTING_RESOURCE');
}
export async function inspect(
  docker: Docker,
  key: string,
  runId: string,
  known?: Identity,
): Promise<Inventory> {
  const ids = await discoverIds(docker, key);
  if (
    ids.containers.length !== 2 ||
    ids.networks.length !== 1 ||
    ids.volumes.length !== 1
  )
    throw new Rejected('RESOURCE_SET');
  const containers: Container[] = [];
  for (const id of ids.containers)
    containers.push(
      containerSchema.parse(
        JSON.parse(
          await docker.text([
            'container',
            'inspect',
            '--format',
            containerFormat,
            id,
          ]),
        ),
      ),
    );
  const network = networkSchema.parse(
    JSON.parse(
      await docker.text([
        'network',
        'inspect',
        '--format',
        networkFormat,
        `${key}_default`,
      ]),
    ),
  );
  const volume = volumeSchema.parse(
    JSON.parse(
      await docker.text([
        'volume',
        'inspect',
        '--format',
        volumeFormat,
        `${key}_pgdata`,
      ]),
    ),
  );
  const inventory = { containers, network, volume };
  verifyOwnership(inventory, key, runId, known);
  if (
    !isDeepStrictEqual(ids.networks, [network.id]) ||
    !isDeepStrictEqual(ids.volumes, [volume.name])
  )
    throw new Rejected('RESOURCE_SET');
  return inventory;
}
