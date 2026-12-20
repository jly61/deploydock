import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { readConfig } from './config.js';
import { createDatabase } from './database.js';
import { WorkerLifecycle } from './lifecycle.js';

async function main() {
  const config = readConfig();
  const worker = new WorkerLifecycle(
    createDatabase(config.WORKER_DATABASE_URL),
    config.WORKER_CHECK_INTERVAL_MS,
    (event) => console.log(JSON.stringify(event)),
  );
  @Module({
    providers: [
      {
        provide: 'lifecycle',
        useValue: {
          onModuleInit: () => worker.start(),
          onApplicationShutdown: () => worker.stop(),
        },
      },
    ],
  })
  class WorkerModule {}
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: false,
    abortOnError: false,
  });
  app.enableShutdownHooks();
}

main().catch(() => {
  console.error(
    JSON.stringify({
      event: 'worker.start_failed',
      code: 'STARTUP_FAILED',
      hint: 'Check Worker configuration.',
    }),
  );
  process.exitCode = 1;
});
