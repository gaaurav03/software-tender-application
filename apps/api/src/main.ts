import 'reflect-metadata';
import { Logger, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { env } from '@tf/config';
import { closeDb, db } from '@tf/db';
import { AdminController, AuthController } from './admin.controller';
import { AuthGuard, ErrorFilter, requestId } from './http';
import { DemoController } from './demo.controller';
import { TendersController } from './tenders.controller';
import { SimulatorController, WebhookController } from './whatsapp.controller';

@Module({
  controllers: [AuthController, TendersController, AdminController, WebhookController, SimulatorController, DemoController],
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
    // For the outside uptime service (PRD §12): the API answers, the database responds and the worker has
    // checked in within 5 minutes. So the team hears when collection stops, not only when the site is down.
    const reply = res as { status: (n: number) => { json: (b: unknown) => void } };
    try {
      const r = await db().query<{ age: number | null }>(`select extract(epoch from now() - (value->>'worker')::timestamptz)::int as age from settings where key = 'heartbeat'`);
      const age = r.rows[0]?.age ?? null; // null: a fresh install whose worker has not started yet
      const workerOk = age === null || age < 300;
      reply.status(workerOk ? 200 : 503).json({ ok: workerOk, database: 'ok', worker: age === null ? 'starting' : workerOk ? 'ok' : 'stale', workerSecondsSinceCheckIn: age });
    } catch {
      reply.status(503).json({ ok: false, database: 'unreachable' });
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
