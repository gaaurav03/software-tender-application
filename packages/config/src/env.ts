import { existsSync } from 'node:fs';
import { z } from 'zod';

/** Validated settings. Secrets come from the environment (a secret manager in production), never from code. */
// z.coerce.boolean() would read the string 'false' as true; parse flags explicitly.
const flag = (dflt: boolean) => z.enum(['true', 'false', '1', '0']).optional().transform((v) => (v === undefined ? dflt : v === 'true' || v === '1'));

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().default('postgres://tender:tender@localhost:5433/tender_finder'),
  API_PORT: z.coerce.number().default(4300),
  WEB_URL: z.string().default('http://localhost:3000').transform((u) => u.replace(/\/+$/, '')), // links add their own '/'
  SESSION_SECRET: z.string().min(16).default('dev-only-session-secret-change-me'),
  STORAGE_DIR: z.string().default('./var/storage'),
  /**
   * Where documents and uploads live. 'db' keeps them in PostgreSQL, for hosts whose disk is wiped on
   * restart (a free Render instance). Raw portal pages stay on the local disk either way: they are only
   * debugging copies, and keeping them in the database would fill a free plan's storage in days.
   */
  FILE_STORE: z.enum(['local', 'db']).default('local'),
  /** Connections per process. A hosted pooler (Supabase's free session pooler) allows only about 15 in all. */
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  PGBOSS_POOL_MAX: z.coerce.number().int().min(1).max(20).default(5),
  /** Small-host mode for the worker: run this many jobs at a time (0 = the normal per-queue concurrency). */
  WORKER_SLOTS: z.coerce.number().int().min(0).max(16).default(0),
  /** Comma-separated host names documents may be downloaded from. */
  APPROVED_DOCUMENT_HOSTS: z.string().default('localhost,127.0.0.1,bidplus.gem.gov.in'),
  GEM_BASE_URL: z.string().default('http://localhost:4100'),
  // Phase 2 portals. Like GEM_BASE_URL, these point at the local sample server until each portal's policy review.
  MAHATENDERS_BASE_URL: z.string().default('http://localhost:4100/nic/mahatenders'),
  NPROCURE_BASE_URL: z.string().default('http://localhost:4100/nprocure'),
  CONTACT_EMAIL: z.string().default('tenders-bot@example.com'),
  /** Set true only after a policy review allows automated reading of a private-network host (the fake GeM server). */
  ALLOW_PRIVATE_HOSTS: flag(true),
  /** OCR for scanned pages and images (Tesseract, English and Hindi, local). */
  OCR_ENABLED: flag(true),
  WHATSAPP_MODE: z.enum(['simulator', 'cloud']).default('simulator'),
  WHATSAPP_TOKEN: z.string().optional(),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  WHATSAPP_APP_SECRET: z.string().default('dev-whatsapp-app-secret'),
  WHATSAPP_VERIFY_TOKEN: z.string().default('dev-verify-token'),
  ANTHROPIC_API_KEY: z.string().optional(),
  AI_MODEL: z.string().default('claude-sonnet-5-5'),
  /** Speeds up schedules for local demos: the fast check every minute instead of every 5. */
  DEMO_FAST_SCHEDULES: flag(true),
  /**
   * The person-picker sign-in. On by default outside production. A hosted demo turns it on explicitly,
   * because real company SSO (PRD §12) needs the company's Google or Microsoft account.
   */
  DEMO_SIGN_IN: z.enum(['true', 'false', '1', '0']).optional(),
});
export type Env = z.infer<typeof Env>;

/** Whether the person-picker sign-in is allowed: explicit setting first, else only outside production. */
export function demoSignIn(e: Env = env()): boolean {
  if (e.DEMO_SIGN_IN !== undefined) return e.DEMO_SIGN_IN === 'true' || e.DEMO_SIGN_IN === '1';
  return e.NODE_ENV !== 'production';
}

let cached: Env | null = null;
export function env(): Env {
  if (!cached) {
    // Local development reads .env from the repo root (Node 22 built-in). Production uses a secret manager.
    if (existsSync('.env')) process.loadEnvFile('.env');
    const parsed = Env.safeParse(process.env);
    if (!parsed.success) {
      throw new Error(`Invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    cached = parsed.data;
  }
  return cached;
}
