/**
 * PRD §13 failure drills for the AI step, run against the real database and queue with a fake AI
 * provider (PRD §13 "Integration": fake portal, AI and WhatsApp servers):
 *   - "Make the AI provider unavailable. Listings still arrive and basic alerts still work."
 *   - "Reach the AI spending cap. Collection continues and the admin is told."
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DeterministicReader, type AiReader, type AiResult } from '@tf/documents';
import { closeDb, db, one, q } from '@tf/db';
import {
  addManualTender, aiSpendWatch, aiSpentTodayPaise, assessTender, boss, overrideServices, readDocument, setSetting, stopBoss,
  type Actor,
} from './index';

const PDF = readFileSync(join(__dirname, '..', '..', 'connectors', 'fixtures', 'gem', 'bid-gicre.pdf'));
let n = 0;
const uniq = () => `${Date.now().toString(36)}${n++}`.toUpperCase();

/** Answers like the rule-based reader, but can be switched off or made to cost money. */
class FakeAi implements AiReader {
  readonly provider = 'fake-ai';
  readonly model = 'fake-model';
  readonly promptVersion: string;
  calls = 0;
  private inner = new DeterministicReader({});
  constructor(private mode: 'down' | 'costly', costPaise = 0) {
    this.promptVersion = `fake-${uniq()}`; // fresh per test, so no cached answer is reused
    this.cost = costPaise;
  }
  private cost: number;
  private async wrap<T>(r: Promise<AiResult<T>>): Promise<AiResult<T>> {
    this.calls++;
    if (this.mode === 'down') return { ok: false, error: 'provider unavailable (drill)', usage: { inputTokens: 0, outputTokens: 0, costPaise: 0 } };
    const v = await r;
    return v.ok ? { ...v, usage: { inputTokens: 1000, outputTokens: 200, costPaise: this.cost } } : v;
  }
  classifyListing(i: Parameters<AiReader['classifyListing']>[0], r: Parameters<AiReader['classifyListing']>[1]) { return this.wrap(this.inner.classifyListing(i, r)); }
  readFreeForm(i: Parameters<AiReader['readFreeForm']>[0], r: Parameters<AiReader['readFreeForm']>[1]) { return this.wrap(this.inner.readFreeForm(i, r)); }
  translate(t: string) { return this.wrap(this.inner.translate(t)); }
}

async function tenderWithDocument() {
  const neha = (await one<Actor>(db(), `select * from users where email = 'neha@northwind.example'`))!;
  const id = uniq();
  const t = await addManualTender(
    neha,
    { title: `Development and maintenance of HRMS web application ${id}`, buyer: `AI Drill Buyer ${id}`, tenderNumber: `AIDRILL/${id}`, closingAt: new Date(Date.now() + 20 * 86_400_000), closingTimeStated: true, valueText: '40 lakh', sourceLabel: 'Integration test' },
    [{ name: 'bid.pdf', body: PDF }],
  );
  const [doc] = await q<{ id: string }>(db(), 'select id from documents where tender_id = $1', [t.id]);
  await readDocument(doc!.id);
  await assessTender(t.id);
  return t.id;
}

let restore: (() => void) | null = null;
beforeAll(async () => { await boss('script'); });
afterEach(async () => {
  restore?.();
  restore = null;
  await setSetting(db(), 'ai', { dailyCapPaise: 50_000, paused: false }, null);
});
afterAll(async () => { await stopBoss(); await closeDb(); });

describe('PRD drill: AI provider unavailable', () => {
  it('reads on rules, still scores, and still sends basic alerts', async () => {
    const fake = new FakeAi('down');
    restore = overrideServices({ ai: fake });
    const tenderId = await tenderWithDocument();

    expect(fake.calls).toBeGreaterThan(0); // the provider was tried...
    const failed = await one<{ n: number }>(db(), `select count(*)::int n from ai_calls where tender_id = $1 and provider = 'fake-ai' and not ok`, [tenderId]);
    expect(failed!.n).toBeGreaterThan(0); // ...its failure was logged...
    const t = (await one<{ pipeline_stage: string; alert_level: string; score: number | null }>(db(), 'select pipeline_stage, alert_level, score from tenders where id = $1', [tenderId]))!;
    expect(t.pipeline_stage).toBe('assessed'); // ...and reading carried on without it
    expect(t.alert_level).toBe('instant');
    const closing = await one<{ certainty: string; method: string }>(db(), `select certainty, method from facts where tender_id = $1 and field = 'closing_at' and superseded_by is null`, [tenderId]);
    expect(closing?.certainty).toBe('certain'); // code-read fields do not depend on the AI
    const alerts = await one<{ n: number }>(db(), `select count(*)::int n from messages where tender_id = $1 and type = 'new_tender'`, [tenderId]);
    expect(alerts!.n).toBeGreaterThan(0);
  });
});

describe('PRD drill: AI spending cap reached', () => {
  it('pauses AI reading, keeps assessing and alerting, and tells the admin', async () => {
    const spentBefore = await aiSpentTodayPaise();
    // One paid read costs 100 rupees and the cap leaves room for less than that.
    await setSetting(db(), 'ai', { dailyCapPaise: spentBefore + 5_000 }, null);
    const fake = new FakeAi('costly', 10_000);
    restore = overrideServices({ ai: fake });

    const first = await tenderWithDocument();
    const callsAfterFirst = fake.calls;
    expect(callsAfterFirst).toBeGreaterThan(0);
    expect(await aiSpentTodayPaise()).toBeGreaterThanOrEqual(spentBefore + 10_000); // the cost was recorded

    const second = await tenderWithDocument();
    expect(fake.calls).toBe(callsAfterFirst); // over the cap: the paid provider is not called again
    // Read on the rule-based reader (or its cached answer for this same PDF): nothing paid for.
    const paid = await one<{ n: number }>(db(), `select count(*)::int n from ai_calls where tender_id = $1 and provider <> 'deterministic'`, [second]);
    expect(paid!.n).toBe(0);
    for (const id of [first, second]) {
      const t = (await one<{ pipeline_stage: string; alert_level: string }>(db(), 'select pipeline_stage, alert_level from tenders where id = $1', [id]))!;
      expect(t.pipeline_stage).toBe('assessed');
      expect(t.alert_level).toBe('instant');
    }

    await aiSpendWatch();
    await aiSpendWatch(); // the per-minute tick runs again: still one message per admin
    const told = await q<{ text: string }>(db(), `select body->>'text' as text from messages where type = 'ai_budget' and created_at > now() - interval '5 minutes'`);
    const admins = (await one<{ n: number }>(db(), `select count(*)::int n from users where active and role = 'admin'`))!.n;
    expect(told.filter((m) => m.text.includes('cap reached')).length).toBe(admins);
  });

  it('serves a repeated input from the answer cache instead of paying again (PRD §12)', async () => {
    const fake = new FakeAi('costly', 1_000);
    restore = overrideServices({ ai: fake });
    await tenderWithDocument();
    const calls = fake.calls;
    const spent = await aiSpentTodayPaise();
    await tenderWithDocument(); // same PDF, another tender
    expect(fake.calls).toBe(calls);
    expect(await aiSpentTodayPaise()).toBe(spent);
  });
});

describe('EC-12 Hindi title translation inside the title checks', () => {
  // Regression: the translation's cost log was written on another connection while the title checks
  // held the tender row, and its foreign key waited on that lock forever.
  it('translates and logs without waiting on its own lock', { timeout: 15_000 }, async () => {
    const neha = (await one<Actor>(db(), `select * from users where email = 'neha@northwind.example'`))!;
    const id = uniq();
    const t = await addManualTender(
      neha,
      { title: `वेब पोर्टल का विकास एवं रखरखाव ${id}`, buyer: `Hindi Buyer ${id}`, tenderNumber: `HINDI/${id}`, closingAt: new Date(Date.now() + 20 * 86_400_000), closingTimeStated: true, valueText: '40 lakh', sourceLabel: 'Integration test' },
      [],
    );
    const row = await one<{ title_en: string | null }>(db(), 'select title_en from tenders where id = $1', [t.id]);
    expect(row?.title_en).toMatch(/web portal/i);
    const logged = await one<{ n: number }>(db(), `select count(*)::int n from ai_calls where tender_id = $1 and kind = 'translate'`, [t.id]);
    expect(logged!.n).toBe(1);
  });
});
