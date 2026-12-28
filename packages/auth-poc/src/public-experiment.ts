import { mkdtemp } from 'node:fs/promises';
import { anonymousGit } from './git.js';

// Optional proxy is restricted to an unauthenticated existing loopback HTTP proxy.
// This never reads or changes host Git/proxy/SSH configuration.
const root = await mkdtemp('/tmp/dd05-public-');
try {
  const result = await anonymousGit(root, process.argv[2]);
  process.stdout.write(
    JSON.stringify(
      {
        environment: `${process.platform}/${process.arch}`,
        node: process.version,
        root,
        result,
      },
      null,
      2,
    ) + '\n',
  );
} catch {
  process.stdout.write(
    JSON.stringify({
      status: 'BLOCKED',
      root,
      reason: 'Anonymous transport unavailable; no credential fallback',
    }) + '\n',
  );
  process.exitCode = 1;
}
