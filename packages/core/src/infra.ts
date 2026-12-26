import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import PgBoss from 'pg-boss';
import { env, STARTER_GLOSSARY_HI, STARTER_RULES } from '@tf/config';
import { db, one, q, type Queryable } from '@tf/db';
import type { CompanyProfileData, RulesConfig } from '@tf/domain';
import { ClaudeReader, DeterministicReader, type AiReader } from '@tf/documents';
import { GemSource, NicHomeSource, NprocureSource, PoliteClient, type TenderSource } from '@tf/connectors';
import { CloudApiWhatsApp, OutboxEmail, SimulatorWhatsApp, type EmailProvider, type WhatsAppProvider } from '@tf/messaging';

// ---------- queue ----------

/** Job names. Each job is safe to run twice and carries only record IDs (PRD §12). */
export const JOBS = {
  sourceCheck: 'source.check',
  classify: 'tender.classify',
  download: 'document.download',
  read: 'document.read',
  assess: 'tender.assess',
  alertDeadline: 'alert.deadline',
  messageSend: 'message.send',
  messageCheck: 'message.check',
  inbound: 'inbound.handle',
  tick: 'system.tick',
  digest: 'digest.send',
  recheck: 'tender.recheck',
  cleanup: 'system.cleanup',
} as const;
export type JobName = (typeof JOBS)[keyof typeof JOBS];

let bossPromise: Promise<PgBoss> | null = null;

const JOB_EXPIRY_SECONDS: Record<string, number> = {
  'source.check': 15 * 60, // nightly and catch-up runs read many pages at the polite request rate
  'document.download': 5 * 60,
  'document.read': 5 * 60,
  'digest.send': 5 * 60,
};

/** pg-boss on the same PostgreSQL. Workers run maintenance and schedules; the API only sends. */
export function boss(role: 'worker' | 'api' | 'script' = 'api'): Promise<PgBoss> {
  if (!bossPromise) {
    bossPromise = (async () => {
      const b = new PgBoss({
        connectionString: env().DATABASE_URL, schema: 'pgboss', application_name: `tender-finder-${role}`,
        supervise: role === 'worker', schedule: role === 'worker', max: env().PGBOSS_POOL_MAX,
      });
      b.on('error', (e) => console.error('[pg-boss]', e.message));
      await b.start();
      for (const name of Object.values(JOBS)) {
        // Expiry is how long a job may run before pg-boss treats its worker as gone and retries it. It
        // bounds the delay a crash adds, so it follows each job's real length (documents: the PRD's
        // 5-minute limit) instead of one long default that would hold an alert back for 15 minutes.
        const opts = { name, retryLimit: 5, retryDelay: 15, retryBackoff: true, expireInSeconds: JOB_EXPIRY_SECONDS[name] ?? 120 };
        await b.createQueue(name, opts).catch(() => undefined); // no-op when it exists
        await b.updateQueue(name, opts); // so an existing queue also gets the current settings
      }
      return b;
    })();
  }
  return bossPromise;
}

/**
 * On worker start: a job still marked active was cut off by a worker that stopped mid-run (crash,
 * deploy, restart). The PRD runs exactly one worker process, so none of them can still be running.
 * Fail them now so pg-boss retries at once from the last saved step, instead of after their expiry.
 * Every job is safe to run twice, so a retry can never send a second alert.
 */
export async function recoverInterruptedJobs(): Promise<number> {
  const b = await boss('worker');
  const rows = await q<{ id: string; name: string }>(db(), `select id, name from pgboss.job where state = 'active' and name = any($1::text[])`, [Object.values(JOBS)]);
  const byName = new Map<string, string[]>();
  for (const r of rows) byName.set(r.name, [...(byName.get(r.name) ?? []), r.id]);
  for (const [name, ids] of byName) for (const id of ids) await b.fail(name, id, { message: 'Worker restarted while this job was running; retried from the last saved step' });
  return rows.length;
}

export async function stopBoss() {
  if (bossPromise) {
    const b = await bossPromise;
    await b.stop({ graceful: true, wait: true, timeout: 10_000 });
    bossPromise = null;
  }
}

/**
 * Queue a job inside the caller's transaction when one is given, so saving a record and queueing
 * its next step succeed or fail together. `singletonKey` collapses duplicates of pending work.
 */
export async function enqueue(c: Queryable | null, name: JobName, data: object, opts: PgBoss.SendOptions = {}) {
  const b = await boss();
  const withDb = c ? { db: { executeSql: (text: string, values: unknown[]) => c.query(text, values) } } : {};
  return b.send(name, data, { ...opts, ...withDb } as PgBoss.SendOptions);
}

// ---------- settings ----------

export interface Settings {
  ai: { dailyCapPaise: number; warnPercent: number; pricePaisePerMTok: { input: number; output: number }; paused: boolean };
  whatsapp: { simulateOutage: boolean; fallbackAfterMinutes: number; deliveryTimeoutMinutes: number };
  schedules: { fastMinutes: number; keywordMinutes: number; followedMinutes: number; followedFinalMinutes: number };
  health: { maxRejectedPercent: number; maxTotalChangePercent: number; noNewTenderMinutes: number; maxPagesPerRun: number; consecutiveFailuresToPause: number; maxClockDriftSeconds: number; catchupAfterMinutes: number };
  alerts: { alertWaitMinutes: number; manualReminderHours: number; helpEveryHours: number; reviewQueueAlertHours: number; catchupInstantDays: number };
}

export const DEFAULT_SETTINGS: Settings = {
  ai: { dailyCapPaise: 50_000, warnPercent: 80, pricePaisePerMTok: { input: 25_000, output: 125_000 }, paused: false },
  whatsapp: { simulateOutage: false, fallbackAfterMinutes: 10, deliveryTimeoutMinutes: 15 },
  schedules: { fastMinutes: 5, keywordMinutes: 30, followedMinutes: 30, followedFinalMinutes: 10 },
  health: { maxRejectedPercent: 5, maxTotalChangePercent: 40, noNewTenderMinutes: 60, maxPagesPerRun: 40, consecutiveFailuresToPause: 5, maxClockDriftSeconds: 120, catchupAfterMinutes: 60 },
  alerts: { alertWaitMinutes: 5, manualReminderHours: 2, helpEveryHours: 24, reviewQueueAlertHours: 4, catchupInstantDays: 5 },
};

/** AI spend for the current IST calendar day, in paise. One definition for the cap, the warning and the screen. */
export async function aiSpentTodayPaise(c: Queryable = db()): Promise<number> {
  const r = await one<{ paise: string | number }>(c, `select coalesce(sum(cost_paise),0)::bigint as paise from ai_calls where created_at >= date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'`);
  return Number(r?.paise ?? 0);
}

export async function getSettings(c: Queryable = db()): Promise<Settings> {
  const rows = await q<{ key: string; value: unknown }>(c, 'select key, value from settings');
  const out = structuredClone(DEFAULT_SETTINGS) as unknown as Record<string, Record<string, unknown>>;
  for (const r of rows) if (r.key in out) out[r.key] = { ...out[r.key], ...(r.value as object) };
  return out as unknown as Settings;
}

export async function setSetting(c: Queryable, key: keyof Settings, value: object, userId: string | null) {
  await c.query(
    `insert into settings (key, value, updated_by, updated_at) values ($1, $2, $3, now())
     on conflict (key) do update set value = settings.value || excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
    [key, JSON.stringify(value), userId],
  );
}

// ---------- versioned rules and profile ----------

export async function currentRules(c: Queryable = db()): Promise<RulesConfig> {
  const r = await one<{ version: number; data: RulesConfig }>(c, 'select version, data from rules_versions order by version desc limit 1');
  return r ? { ...r.data, version: r.version } : STARTER_RULES;
}

export async function currentProfile(c: Queryable = db()): Promise<{ version: number; data: CompanyProfileData }> {
  const r = await one<{ version: number; data: CompanyProfileData }>(c, 'select version, data from company_profiles order by version desc limit 1');
  if (!r) throw new Error('No company profile. Run the seed.');
  return r;
}

// ---------- files ----------

/** S3-compatible storage in production; a private local folder in development. Same interface. */
export interface FileStore {
  put(key: string, body: Uint8Array | string): Promise<void>;
  get(key: string): Promise<Buffer>;
}
export class LocalFileStore implements FileStore {
  constructor(private root: string) {}
  private path(key: string) {
    const p = resolve(this.root, key);
    if (!p.startsWith(resolve(this.root))) throw new Error('Invalid storage key');
    return p;
  }
  async put(key: string, body: Uint8Array | string) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
  }
  async get(key: string) {
    return readFile(this.path(key));
  }
}

/**
 * For hosts whose disk is wiped on restart: documents and uploads go to PostgreSQL (file_blobs), so the
 * tender page can still open them after a restart. Raw portal pages stay on local disk: they are debugging
 * copies only, never shown in the dashboard, and in the database they would fill a free plan in days.
 */
export class DbFileStore implements FileStore {
  constructor(private local: FileStore) {}
  private static onDisk(key: string) {
    return key.startsWith('raw/');
  }
  async put(key: string, body: Uint8Array | string) {
    if (DbFileStore.onDisk(key)) return this.local.put(key, body);
    const buf = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body);
    // Keys are content-addressed (a hash), so a second put of the same key is the same bytes.
    await db().query('insert into file_blobs (key, body, bytes) values ($1, $2, $3) on conflict (key) do nothing', [key, buf, buf.length]);
  }
  async get(key: string) {
    if (DbFileStore.onDisk(key)) return this.local.get(key);
    const r = await one<{ body: Buffer }>(db(), 'select body from file_blobs where key = $1', [key]);
    if (!r) throw new Error(`File not found: ${key}`);
    return r.body;
  }
}

// ---------- service registry ----------

export interface Services {
  files: FileStore;
  sources: Record<string, TenderSource>;
  ai: AiReader;
  fallbackAi: AiReader;
  whatsapp: WhatsAppProvider;
  email: EmailProvider;
  webUrl: string;
}

let services: Services | null = null;
export function svc(): Services {
  if (!services) {
    const e = env();
    const http = new PoliteClient({
      userAgent: `TenderFinderBot/0.1 (internal tender monitoring; contact ${e.CONTACT_EMAIL})`,
      approvedHosts: e.APPROVED_DOCUMENT_HOSTS.split(',').map((h) => h.trim()).filter(Boolean),
      allowPrivateHosts: e.ALLOW_PRIVATE_HOSTS,
      policy: e.DEMO_FAST_SCHEDULES ? { retryDelaysMs: [2_000, 5_000, 10_000], minGapMs: 300, jitterMs: 200 } : {},
    });
    const deterministic = new DeterministicReader(STARTER_GLOSSARY_HI);
    services = {
      files: e.FILE_STORE === 'db' ? new DbFileStore(new LocalFileStore(join(process.cwd(), e.STORAGE_DIR))) : new LocalFileStore(join(process.cwd(), e.STORAGE_DIR)),
      sources: {
        gem: new GemSource(e.GEM_BASE_URL, http),
        mahatenders: new NicHomeSource('mahatenders', e.MAHATENDERS_BASE_URL, 'Maharashtra', http),
        nprocure: new NprocureSource(e.NPROCURE_BASE_URL, http),
      },
      ai: e.ANTHROPIC_API_KEY ? new ClaudeReader(e.ANTHROPIC_API_KEY, e.AI_MODEL, DEFAULT_SETTINGS.ai.pricePaisePerMTok, deterministic) : deterministic,
      fallbackAi: deterministic,
      whatsapp:
        e.WHATSAPP_MODE === 'cloud' && e.WHATSAPP_TOKEN && e.WHATSAPP_PHONE_NUMBER_ID
          ? new CloudApiWhatsApp(e.WHATSAPP_TOKEN, e.WHATSAPP_PHONE_NUMBER_ID)
          : new SimulatorWhatsApp(async () => (await getSettings()).whatsapp.simulateOutage),
      email: new OutboxEmail(),
      webUrl: e.WEB_URL,
    };
  }
  return services;
}

/** Tests and drills only: swap a provider (for example a fake AI that fails) and get a function that puts it back. */
export function overrideServices(patch: Partial<Services>): () => void {
  const cur = svc();
  const prev = { ...cur };
  Object.assign(cur, patch);
  return () => void Object.assign(cur, prev);
}

export const tenderUrl = (id: string) => `${svc().webUrl}/tenders/${id}`;
