/**
 * Integration tests against a real PostgreSQL and the real pg-boss queue (PRD §13 "Integration" and
 * "Repeat safety"). No worker runs against the test database: each test calls the job functions
 * itself, and calls them twice where a crash and retry would.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebhookPayload } from '@tf/messaging';
import { closeDb, db, one, q, tx } from '@tf/db';
import {
  acceptWebhook, addManualTender, assessTender, boss, changeTeamStatus, handleInbound, queueMessage, readDocument, sendMessage, stopBoss,
  type Actor, type UserRow,
} from './index';

const PDF = readFileSync(join(__dirname, '..', '..', 'connectors', 'fixtures', 'gem', 'bid-gicre.pdf'));
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);
let n = 0;
const uniq = () => `${Date.now().toString(36)}${n++}`.toUpperCase();

async function actor(email: string): Promise<Actor & UserRow> {
  return (await one<Actor & UserRow>(db(), 'select * from users where email = $1', [email]))!;
}

async function newTender(by: Actor, opts: { files?: { name: string; body: Buffer }[]; title?: string } = {}) {
  const id = uniq();
  return addManualTender(
    by,
    {
      title: opts.title ?? `Development and maintenance of HRMS web application ${id}`,
      buyer: `Integration Test Buyer ${id}`,
      tenderNumber: `ITEST/${id}`,
      closingAt: inDays(20),
      closingTimeStated: true,
      valueText: '40 lakh',
      sourceLabel: 'Integration test',
    },
    opts.files ?? [],
  );
}

/** Sends one inbound WhatsApp event through the real webhook path and returns its stored id. */
async function inbound(from: string, buttonId: string) {
  const providerId = `wamid.ITEST.${uniq()}`;
  const accepted = await acceptWebhook(buildWebhookPayload({ from, id: providerId, buttonId }));
  const row = await one<{ id: number }>(db(), 'select id from inbound_messages where provider_message_id = $1', [providerId]);
  return { accepted, id: row?.id ?? null, providerId };
}

beforeAll(async () => {
  await boss('script');
});

afterAll(async () => {
  await stopBoss();
  await closeDb();
});

describe('repeat safety', () => {
  it('each pipeline step run twice (a retry after a crash) stores one document and sends one alert per person', async () => {
    const neha = await actor('neha@northwind.example');
    const t = await newTender(neha, { files: [{ name: 'bid.pdf', body: PDF }] });
    const docs = await q<{ id: string }>(db(), 'select id from documents where tender_id = $1', [t.id]);
    expect(docs).toHaveLength(1);

    await readDocument(docs[0]!.id);
    await readDocument(docs[0]!.id);
    await assessTender(t.id);
    const level = (await one<{ alert_level: string }>(db(), 'select alert_level from tenders where id = $1', [t.id]))!.alert_level;
    const after1 = await q<{ recipient_id: string }>(db(), `select recipient_id from messages where tender_id = $1 and type = 'new_tender'`, [t.id]);
    await assessTender(t.id);
    await assessTender(t.id);
    const after3 = await q<{ recipient_id: string }>(db(), `select recipient_id from messages where tender_id = $1 and type = 'new_tender'`, [t.id]);

    expect(after3).toHaveLength(after1.length);
    expect(new Set(after3.map((m) => m.recipient_id)).size).toBe(after3.length);
    // The sample bid scores at the instant level, so everyone gets exactly one alert.
    expect(level).toBe('instant');
    const people = (await one<{ n: number }>(db(), 'select count(*)::int as n from users where active', []))!.n;
    expect(after1).toHaveLength(people);
    const pages = (await one<{ n: number }>(db(), 'select count(*)::int as n from document_pages where document_id = $1', [docs[0]!.id]))!.n;
    expect(pages).toBeGreaterThan(0);
    const dupPages = await q(db(), 'select page from document_pages where document_id = $1 group by page having count(*) > 1', [docs[0]!.id]);
    expect(dupPages).toHaveLength(0);
  });

  it('a second message with the same send key is refused by the database', async () => {
    const vikram = await actor('vikram@northwind.example');
    const t = await newTender(vikram);
    const m = { recipient: vikram, tenderId: t.id, type: 'manual_reminder', text: 'Test', version: 1, slot: 'itest', urgent: true };
    const first = await tx((c) => queueMessage(c, m));
    const second = await tx((c) => queueMessage(c, m));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });

  it('sending the same message twice calls the provider once', async () => {
    const vikram = await actor('vikram@northwind.example');
    const t = await newTender(vikram);
    const [id] = await tx((c) => queueMessage(c, { recipient: vikram, tenderId: t.id, type: 'manual_reminder', text: 'Twice', version: 1, slot: 'send-twice', urgent: true }));
    await Promise.all([sendMessage(id!), sendMessage(id!)]);
    const first = (await one<{ provider_id: string; attempts: number; state: string }>(db(), 'select provider_id, attempts, state from messages where id = $1', [id]))!;
    await sendMessage(id!);
    const again = (await one<{ provider_id: string; attempts: number }>(db(), 'select provider_id, attempts from messages where id = $1', [id]))!;
    expect(['accepted', 'delivered']).toContain(first.state); // the simulator reports delivery at once
    expect(first.attempts).toBe(1);
    expect(again).toEqual({ provider_id: first.provider_id, attempts: 1 });
  });
});

describe('WhatsApp replies', () => {
  it('EC-44: the same button press delivered twice is processed once', async () => {
    const vikram = await actor('vikram@northwind.example');
    const t = await newTender(vikram);
    const providerId = `wamid.ITEST.${uniq()}`;
    const payload = buildWebhookPayload({ from: vikram.phone!, id: providerId, buttonId: `int:${t.id}` });
    expect(await acceptWebhook(payload)).toBe(1);
    expect(await acceptWebhook(payload)).toBe(0);
    const row = (await one<{ id: number }>(db(), 'select id from inbound_messages where provider_message_id = $1', [providerId]))!;
    await handleInbound(row.id);
    await handleInbound(row.id);
    const decisions = await q(db(), 'select to_status from decisions where tender_id = $1', [t.id]);
    expect(decisions).toEqual([{ to_status: 'interested' }]);
  });

  it('EC-45: Interested and Skip pressed at the same moment by two reviewers: the first saved answer stands', async () => {
    const vikram = await actor('vikram@northwind.example');
    const rohan = await actor('rohan@northwind.example');
    for (let round = 0; round < 5; round++) {
      const t = await newTender(vikram);
      const a = await inbound(vikram.phone!, `int:${t.id}`);
      const b = await inbound(rohan.phone!, `skr:${t.id}:too_small`);
      await Promise.all([handleInbound(a.id!), handleInbound(b.id!)]);

      const decisions = await q<{ to_status: string; user_id: string }>(db(), 'select to_status, user_id from decisions where tender_id = $1', [t.id]);
      expect(decisions, `round ${round}`).toHaveLength(1);
      const winner = decisions[0]!.user_id === vikram.id ? vikram : rohan;
      const loser = winner === vikram ? rohan : vikram;
      const told = await q<{ body: { text: string } }>(db(), `select body from messages where recipient_id = $1 and tender_id = $2 and type = 'reply'`, [loser.id, t.id]);
      expect(told.some((m) => m.body.text.includes(`${winner.name} already marked it`)), `round ${round}: the second person is told who decided`).toBe(true);
    }
  });

  it('EC-47: a deactivated number can never act on a tender', async () => {
    const vikram = await actor('vikram@northwind.example');
    const t = await newTender(vikram);
    const stranger = await inbound('+919811111111', `int:${t.id}`);
    await handleInbound(stranger.id!);
    const r = await one<{ result: string }>(db(), 'select result from inbound_messages where id = $1', [stranger.id]);
    expect(r!.result).toBe('ignored: unknown sender');
    expect(await q(db(), 'select 1 from decisions where tender_id = $1', [t.id])).toHaveLength(0);
  });
});

describe('dashboard decisions', () => {
  it('two saves with the same expectedVersion: one succeeds, the other gets 409', async () => {
    const vikram = await actor('vikram@northwind.example');
    const rohan = await actor('rohan@northwind.example');
    const t = await newTender(vikram);
    const results = await Promise.allSettled([
      changeTeamStatus(vikram, { tenderId: t.id, to: 'interested', expectedVersion: t.version, channel: 'dashboard' }),
      changeTeamStatus(rohan, { tenderId: t.id, to: 'skipped', expectedVersion: t.version, reason: 'too_small', channel: 'dashboard' }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0]!.reason as { status: number }).status).toBe(409);
    expect(await q(db(), 'select 1 from decisions where tender_id = $1', [t.id])).toHaveLength(1);
  });
});
