import { createApp } from './app.js';
import { readConfig } from './config.js';
import { createDatabase } from './database.js';

async function main() {
  const config = readConfig();
  const database = createDatabase(config.API_DATABASE_URL);
  const app = await createApp(database);
  try {
    await app.listen(config.API_PORT, '127.0.0.1');
    console.log(JSON.stringify({ event: 'api.started' }));
  } catch {
    await app.close();
    throw new Error('API startup failed');
  }
}

main().catch(() => {
  console.error(
    JSON.stringify({
      event: 'api.start_failed',
      code: 'STARTUP_FAILED',
      hint: 'Check API configuration and port availability.',
    }),
  );
  process.exitCode = 1;
});
