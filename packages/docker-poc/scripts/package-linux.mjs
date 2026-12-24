import { cp, mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const bundle = await mkdtemp(path.join(tmpdir(), 'deploydock-linux-bundle-'));
await mkdir(path.join(bundle, 'payload/packages/docker-poc'), {
  recursive: true,
});
await mkdir(path.join(bundle, 'payload/node_modules'), { recursive: true });
await mkdir(path.join(bundle, 'payload/tests/fixtures'), { recursive: true });
for (const name of ['dist', 'package.json'])
  await cp(
    path.join(repo, 'packages/docker-poc', name),
    path.join(bundle, 'payload/packages/docker-poc', name),
    { recursive: true },
  );
for (const name of ['yaml', 'zod'])
  await cp(
    await realpath(path.join(repo, 'packages/docker-poc/node_modules', name)),
    path.join(bundle, 'payload/node_modules', name),
    { recursive: true },
  );
await cp(
  path.join(repo, 'tests/fixtures/m0-02'),
  path.join(bundle, 'payload/tests/fixtures/m0-02'),
  { recursive: true },
);
for (const name of ['worker.Dockerfile', 'run-on-vm.sh'])
  await cp(
    path.join(repo, 'tests/fixtures/m0-02-linux', name),
    path.join(bundle, name),
  );
const archive = bundle + '.tar';
execFileSync('tar', ['-cf', archive, '-C', bundle, '.'], {
  env: { ...process.env, COPYFILE_DISABLE: '1' },
});
console.log(JSON.stringify({ bundle, archive }));
