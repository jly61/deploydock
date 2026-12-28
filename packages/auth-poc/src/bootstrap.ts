import { readFile } from 'node:fs/promises';
import { AuthStore, pool } from './store.js';

// Local-only entry: password on stdin, database config in owner-only fixture file.
const configFile = process.argv[2];
if (!configFile) throw new Error('CONFIG_REQUIRED');
const config: unknown = JSON.parse(await readFile(configFile, 'utf8'));
if (
  !config ||
  typeof config !== 'object' ||
  !('connectionString' in config) ||
  typeof config.connectionString !== 'string'
)
  throw new Error('INVALID_CONFIG');
const db = pool(config.connectionString);
try {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024) throw new Error('INPUT_LIMIT');
    chunks.push(Buffer.from(chunk));
  }
  const success = await new AuthStore(db).initialize(
    'admin',
    Buffer.concat(chunks).toString('utf8'),
  );
  process.stdout.write(success ? 'INITIALIZED\n' : 'CLOSED\n');
} catch {
  process.stdout.write('BOOTSTRAP_FAILED\n');
  process.exitCode = 1;
} finally {
  await db.end();
}
