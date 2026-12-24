import 'reflect-metadata';
import { Injectable, Logger, Module, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type PgBoss from 'pg-boss';
import { env } from '@tf/config';
import { closeDb } from '@tf/db';
import {
  alertDeadline, assessTender, boss, checkMessage, classifyTender, cleanup, downloadDocuments, handleInbound, JOBS, queueKeywordBatches,
  readDocument, recheckFollowed, recoverInterruptedJobs, runSourceCheck, sendDigest, sendMessage, sendWeeklyFeedbackReview, stopBoss, tick, type CheckType,
} from '@tf/core';

/** Cron entries. Each gets its own queue so pg-boss keeps one schedule per name. Times are IST. */
const CRONS = (demo: boolean) => [
  { name: 'cron.fast', cron: demo ? '* * * * *' : '*/5 * * * *', run: () => enqueueCheck('fast', 10) },
  { name: 'cron.keyword', cron: demo ? '*/10 * * * *' : '*/30 * * * *', run: () => queueKeywordBatches() },
  { name: 'cron.nightly', cron: '0 1 * * *', run: () => enqueueCheck('nightly', 0) },
  { name: 'cron.tick', cron: '* * * * *', run: () => tick() },
  { name: 'cron.digest.morning', cron: '0 9 * * *', run: () => sendDigest('morning') },
  { name: 'cron.digest.evening', cron: '0 17 * * *', run: () => sendDigest('evening') },
  { name: 'cron.recheck', cron: '*/10 * * * *', run: () => recheckFollowed() },
  { name: 'cron.cleanup', cron: '30 3 * * *', run: () => cleanup() },
  { name: 'cron.feedback-review', cron: '0 9 * * 1', run: () => sendWeeklyFeedbackReview() }, // Mondays (PRD §7)
];

async function enqueueCheck(checkType: CheckType, priority: number) {
  const b = await boss('worker');
  // The fast check always goes first: higher priority than keyword batches.
  await b.send(JOBS.sourceCheck, { sourceId: 'gem', checkType }, { priority, singletonKey: `check:gem:${checkType}`, singletonSeconds: 50 });
}

type Handler = (data: Record<string, unknown>) => Promise<unknown>;

@Injectable()
class JobRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('worker');

  private handlers: Record<string, { fn: Handler; concurrency: number }> = {
    [JOBS.sourceCheck]: { fn: (d) => runSourceCheck(String(d.sourceId), d.checkType as CheckType, { keywordBatch: d.keywordBatch as string[] | undefined }), concurrency: 2 },
    [JOBS.classify]: { fn: (d) => classifyTender(String(d.tenderId)), concurrency: 4 },
    [JOBS.download]: { fn: (d) => downloadDocuments(String(d.tenderId)), concurrency: 2 },
    // Heavy PDF work runs here, never in the API process.
    [JOBS.read]: { fn: (d) => readDocument(String(d.documentId)), concurrency: 2 },
    [JOBS.assess]: { fn: (d) => assessTender(String(d.tenderId)), concurrency: 4 },
    [JOBS.alertDeadline]: { fn: (d) => alertDeadline(String(d.tenderId)), concurrency: 2 },
    [JOBS.messageSend]: { fn: (d) => sendMessage(String(d.messageId)), concurrency: 4 },
    [JOBS.messageCheck]: { fn: (d) => checkMessage(String(d.messageId), d.stage as 'fallback'), concurrency: 2 },
    [JOBS.inbound]: { fn: (d) => handleInbound(Number(d.inboundId)), concurrency: 2 },
  };

  async onApplicationBootstrap() {
    const b = await boss('worker');
    const recovered = await recoverInterruptedJobs();
    if (recovered) this.log.warn(`${recovered} job(s) were cut off by the last shutdown and will be retried now`);
    for (const [name, h] of Object.entries(this.handlers)) {
      for (let i = 0; i < h.concurrency; i++) {
        await b.work(name, { batchSize: 1, pollingIntervalSeconds: 1 }, async (jobs: PgBoss.Job<Record<string, unknown>>[]) => {
          for (const job of jobs) {
            const started = Date.now();
            try {
              await h.fn(job.data);
              this.log.debug(`${name} ${job.id} done in ${Date.now() - started} ms`);
            } catch (e) {
              // Rethrow so pg-boss retries with growing delays; after five it stays failed for the admin screen.
              this.log.error(`${name} ${job.id} failed: ${e instanceof Error ? e.message : e}`);
              throw e;
            }
          }
        });
      }
    }
    for (const c of CRONS(env().DEMO_FAST_SCHEDULES)) {
      try {
        await b.createQueue(c.name, { name: c.name, retryLimit: 0 });
      } catch {
        /* exists */
      }
      await b.schedule(c.name, c.cron, {}, { tz: 'Asia/Kolkata' });
      await b.work(c.name, { batchSize: 1, pollingIntervalSeconds: 2 }, async () => {
        try {
          await c.run();
        } catch (e) {
          this.log.error(`${c.name} failed: ${e instanceof Error ? e.message : e}`);
        }
      });
    }
    // Run the fast check and a tick straight away instead of waiting for the first minute.
    await enqueueCheck('fast', 10);
    await tick().catch((e) => this.log.error(`tick: ${e}`));
    this.log.log(`Worker started (${env().DEMO_FAST_SCHEDULES ? 'demo schedules: fast check every minute' : 'fast check every 5 minutes'})`);
  }

  async onApplicationShutdown() {
    await stopBoss();
    await closeDb();
  }
}

@Module({ providers: [JobRunner] })
class WorkerModule {}

async function main() {
  process.env.APP_NAME = 'tender-finder-worker';
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['log', 'warn', 'error'] });
  app.enableShutdownHooks();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
