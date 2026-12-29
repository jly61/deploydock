import { mkdir } from 'node:fs/promises';
import { credentialFetch } from './git.js';

// Create an exclusive empty workspace before acquiring a credential. Failure
// propagates without an alternate identity, retry, or Git process.
export async function installationFetch(
  directory: string,
  url: string,
  sha: string,
  acquire: () => Promise<string>,
  observations: string[],
) {
  await mkdir(directory, { mode: 0o700 });
  const token = await acquire();
  return credentialFetch(directory, url, sha, token, 'app', observations);
}
