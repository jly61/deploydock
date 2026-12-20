import 'reflect-metadata';
import {
  Catch,
  Controller,
  Get,
  HttpException,
  Inject,
  Module,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  ArgumentsHost,
  ExceptionFilter,
  OnApplicationShutdown,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { DatabaseProbe } from './database.js';

const DATABASE = Symbol('DATABASE');

@Controller('health')
export class HealthController implements OnApplicationShutdown {
  constructor(@Inject(DATABASE) private readonly database: DatabaseProbe) {}

  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready() {
    if (!(await this.database.check())) {
      throw new ServiceUnavailableException();
    }
    return { status: 'ok' };
  }

  async onApplicationShutdown() {
    await this.database.close();
  }
}

@Catch()
class SafeErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const response = host.switchToHttp().getResponse<{
      status(code: number): { json(body: unknown): void };
    }>();
    response.status(status).json({
      status: 'error',
      code:
        status === 503
          ? 'DEPENDENCY_UNAVAILABLE'
          : status === 404
            ? 'NOT_FOUND'
            : 'REQUEST_FAILED',
    });
  }
}

export async function createApp(database: DatabaseProbe) {
  @Module({
    controllers: [HealthController],
    providers: [{ provide: DATABASE, useValue: database }],
  })
  class AppModule {}
  const app = await NestFactory.create(AppModule, {
    logger: false,
    abortOnError: false,
  });
  app.useGlobalFilters(new SafeErrorFilter());
  app.enableShutdownHooks();
  return app;
}
