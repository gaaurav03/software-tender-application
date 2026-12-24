import 'reflect-metadata';
import { Logger, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { env } from '@tf/config';
import { closeDb, db } from '@tf/db';
import { AdminController, AuthController } from './admin.controller';
import { AuthGuard, ErrorFilter, requestId } from './http';
import { TendersController } from './tenders.controller';
import { SimulatorController, WebhookController } from './whatsapp.controller';

@Module({
  controllers: [AuthController, TendersController, AdminController, WebhookController, SimulatorController],
  providers: [
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: ErrorFilter },
  ],
})
class ApiModule {}

async function main() {
  process.env.APP_NAME = 'tender-finder-api';
  // rawBody keeps the exact bytes for the webhook signature check.
  const app = await NestFactory.create<NestExpressApplication>(ApiModule, { rawBody: true, logger: ['log', 'warn', 'error'] });
  app.use(requestId);
  app.use(cookieParser());
  app.disable('x-powered-by');
  app.useBodyParser('json', { limit: '2mb' });
  app.enableShutdownHooks();
  app.getHttpAdapter().get('/health', async (_req, res) => {
    // For the outside uptime service: the API answers and the database responds.
    try {
      await db().query('select 1');
      (res as { json: (b: unknown) => void }).json({ ok: true });
    } catch {
      (res as { status: (n: number) => { json: (b: unknown) => void } }).status(503).json({ ok: false });
    }
  });
  await app.listen(env().API_PORT, '0.0.0.0');
  Logger.log(`API on http://localhost:${env().API_PORT}`, 'api');
  process.on('SIGTERM', () => void closeDb());
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
