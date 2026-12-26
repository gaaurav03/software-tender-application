import 'reflect-metadata';
import { Injectable, Logger, Module, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type PgBoss from 'pg-boss';
import { env } from '@tf/config';
import { closeDb } from '@tf/db';
import {
  alertDeadline, assessTender, boss, checkMessage, classifyTender, cleanup, downloadDocuments, handleInbound, JOBS, queueKeywordBatches,
  queueDueFastChecks, queueNightlyChecks, readDocument, recheckFollowed, recoverInterruptedJobs, runSourceCheck, sendDigest, sendMessage, sendWeeklyFeedbackReview, stopBoss, tick, type CheckType,
} from '@tf/core';

/** Cron entries. Each gets its own queue so pg-boss keeps one schedule per name. Times are IST. */
const CRONS = (demo: boolean) => [
  // Every minute; each source runs when its own interval from the sources table has passed.
  { name: 'cron.fast', cron: '* * * * *', run: () => queueDueFastChecks(demo) },
  { name: 'cron.keyword', cron: demo ? '*/10 * * * *' : '*/30 * * * *', run: () => queueKeywordBatches() },
  { name: 'cron.nightly', cron: '0 1 * * *', run: () => queueNightlyChecks() },
  { name: 'cron.tick', cron: '* * * * *', run: () => tick() },
  { name: 'cron.digest.morning', cron: '0 9 * * *', run: () => sendDigest('morning') },
  { name: 'cron.digest.evening', cron: '0 17 * * *', run: () => sendDigest('evening') },
  { name: 'cron.recheck', cron: '*/10 * * * *', run: () => recheckFollowed() },
  { name: 'cron.cleanup', cron: '30 3 * * *', run: () => cleanup() },
  { name: 'cron.feedback-review', cron: '0 9 * * 1', run: () => sendWeeklyFeedbackReview() }, // Mondays (PRD §7)
];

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

  private stopping = false;

  /**
   * Small-host mode (WORKER_SLOTS set, e.g. free Render with a pooled database of ~15 connections).
   * The normal mode runs about 26 jobs at once, and a job can hold a second connection while it holds a
   * first (a run lock, a transaction), so a small pool starves: every connection is held by a job waiting
   * for another. Here a few slots take one job at a time, and only when free: a job is never "active"
   * while it waits, so pg-boss's expiry and retries stay correct. Slot 0 takes everything; the others
   * skip the long jobs (portal checks, document reading) so replies, messages and scoring never queue
   * behind them.
   */
  private async runSlots(b: PgBoss, slots: number, crons: { name: string; run: () => Promise<unknown> }[]) {
    const LONG = new Set<string>([JOBS.sourceCheck, JOBS.read, JOBS.download]);
    // Order is priority: people's replies and messages first, then the pipeline, then the scheduled jobs.
    const order: { name: string; fn: Handler; cron: boolean }[] = [
      ...[JOBS.inbound, JOBS.messageSend, JOBS.classify, JOBS.assess, JOBS.alertDeadline, JOBS.messageCheck, JOBS.download, JOBS.read, JOBS.sourceCheck]
        .map((name) => ({ name, fn: this.handlers[name]!.fn, cron: false })),
      ...crons.map((c) => ({ name: c.name, fn: () => c.run(), cron: true })),
    ];
    const slot = async (i: number) => {
      const queues = i === 0 ? order : order.filter((q) => !LONG.has(q.name));
      while (!this.stopping) {
        let ran = false;
        for (const q of queues) {
          const [job] = await b.fetch<Record<string, unknown>>(q.name, { batchSize: 1 }).catch(() => []);
          if (!job) continue;
          ran = true;
          try {
            await q.fn(job.data);
            await b.complete(q.name, job.id);
          } catch (e) {
            this.log.error(`${q.name} ${job.id} failed: ${e instanceof Error ? e.message : e}`);
            // Scheduled jobs log and move on, as in the normal mode; pipeline jobs retry with growing delays.
            await (q.cron ? b.complete(q.name, job.id) : b.fail(q.name, job.id, { message: e instanceof Error ? e.message : String(e) })).catch(() => undefined);
          }
          break; // back to the top: the most urgent queue goes first again
        }
        if (!ran) await new Promise((r) => setTimeout(r, 1000));
      }
    };
    for (let i = 0; i < slots; i++) void slot(i);
  }

  async onApplicationBootstrap() {
    const b = await boss('worker');
    const recovered = await recoverInterruptedJobs();
    if (recovered) this.log.warn(`${recovered} job(s) were cut off by the last shutdown and will be retried now`);
    const slots = env().WORKER_SLOTS;
    if (slots > 0) {
      const crons = CRONS(env().DEMO_FAST_SCHEDULES);
      for (const c of crons) {
        await b.createQueue(c.name, { name: c.name, retryLimit: 0 }).catch(() => undefined);
        await b.schedule(c.name, c.cron, {}, { tz: 'Asia/Kolkata' });
      }
      await this.runSlots(b, slots, crons);
      await queueDueFastChecks(env().DEMO_FAST_SCHEDULES).catch((e) => this.log.error(`fast checks: ${e}`));
      this.log.log(`Worker started in small-host mode: ${slots} job slots`);
      return;
    }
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
    // Run due fast checks and a tick straight away instead of waiting for the first minute.
    await queueDueFastChecks(env().DEMO_FAST_SCHEDULES).catch((e) => this.log.error(`fast checks: ${e}`));
    await tick().catch((e) => this.log.error(`tick: ${e}`));
    this.log.log(`Worker started (fast checks follow each source's interval${env().DEMO_FAST_SCHEDULES ? ', five times faster for the demo' : ''})`);
  }

  async onApplicationShutdown() {
    this.stopping = true;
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
