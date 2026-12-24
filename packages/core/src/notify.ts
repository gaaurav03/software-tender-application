import { db, one, q, tx, type Queryable } from '@tf/db';
import { deliveryTime, makeSendKey } from '@tf/domain';
import { ProviderDownError, UncertainSendError, type Button } from '@tf/messaging';
import { enqueue, getSettings, JOBS, svc } from './infra';

export interface UserRow {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: 'admin' | 'reviewer' | 'member';
  active: boolean;
  whatsapp_consent: boolean;
  whatsapp_opted_out_at: Date | null;
  quiet_start: string;
  quiet_end: string;
  alert_prefs: { instant?: boolean; digest?: boolean; reminders?: boolean };
}

export const activeUsers = (c: Queryable, roles?: string[]) =>
  q<UserRow>(c, `select * from users where active ${roles ? 'and role = any($1)' : ''} order by name`, roles ? [roles] : []);

export const canWhatsApp = (u: UserRow) => u.active && !!u.phone && u.whatsapp_consent && !u.whatsapp_opted_out_at;

export interface NewMessage {
  recipient: UserRow;
  tenderId: string | null;
  type: string;
  text: string;
  subject?: string;
  buttons?: Button[];
  version: number | string;
  slot?: string | Date;
  urgent?: boolean;
  closingAt?: Date | null;
  /** WhatsApp, email, or both (closing reminders always go by both). */
  channels?: ('whatsapp' | 'email')[];
  meta?: Record<string, unknown>;
}

/**
 * Creates the message rows and queues delivery. The unique send key makes a second message with the
 * same key impossible, so a crash and retry can never send twice (PRD §9).
 */
export async function queueMessage(c: Queryable, m: NewMessage): Promise<string[]> {
  const settings = await getSettings(c);
  const now = new Date();
  const notBefore = deliveryTime(now, { quiet: { start: m.recipient.quiet_start, end: m.recipient.quiet_end }, urgent: m.urgent, closingAt: m.closingAt ?? null });
  const channels = m.channels ?? ['whatsapp'];
  const ids: string[] = [];
  for (const requested of channels) {
    // People without WhatsApp consent get email instead.
    const channel = requested === 'whatsapp' && !canWhatsApp(m.recipient) ? 'email' : requested;
    if (channel === 'email' && channels.includes('email') && requested === 'whatsapp') continue; // already covered
    const sendKey = makeSendKey({ channel, tenderId: m.tenderId ?? '-', version: m.version, type: m.type, recipientId: m.recipient.id, slot: m.slot });
    const row = await one<{ id: string }>(
      c,
      `insert into messages (recipient_id, tender_id, type, channel, send_key, body, not_before, state)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (send_key) do nothing returning id`,
      [m.recipient.id, m.tenderId, m.type, channel, sendKey, JSON.stringify({ text: m.text, subject: m.subject ?? m.text.split('\n')[0]!.replace(/\*/g, ''), buttons: m.buttons ?? [], meta: m.meta ?? {} }), notBefore, notBefore.getTime() > Date.now() + 5_000 ? 'held' : 'queued'],
    );
    if (!row) continue;
    ids.push(row.id);
    await enqueue(c, JOBS.messageSend, { messageId: row.id }, { startAfter: notBefore, singletonKey: `send:${row.id}` });
    if (channel === 'whatsapp') {
      const fallbackAt = new Date(Math.max(notBefore.getTime(), now.getTime()) + settings.whatsapp.fallbackAfterMinutes * 60_000);
      await enqueue(c, JOBS.messageCheck, { messageId: row.id, stage: 'fallback' }, { startAfter: fallbackAt });
      const deliveryAt = new Date(Math.max(notBefore.getTime(), now.getTime()) + settings.whatsapp.deliveryTimeoutMinutes * 60_000);
      await enqueue(c, JOBS.messageCheck, { messageId: row.id, stage: 'delivery' }, { startAfter: deliveryAt });
    }
  }
  return ids;
}

export async function notifyAdmins(c: Queryable, m: Omit<NewMessage, 'recipient'>) {
  for (const admin of await activeUsers(c, ['admin'])) await queueMessage(c, { ...m, recipient: admin });
}

interface MessageRow {
  id: string;
  recipient_id: string;
  tender_id: string | null;
  type: string;
  channel: 'whatsapp' | 'email';
  body: { text: string; subject: string; buttons: Button[]; meta?: Record<string, unknown> };
  state: string;
  attempts: number;
  not_before: Date;
  send_key: string;
}

/** message.send job. Safe to run twice: only a queued or held message is sent. */
export async function sendMessage(messageId: string) {
  const c = db();
  const m = await one<MessageRow & { user_active: boolean; phone: string | null; email: string; consent: boolean; opted_out: Date | null }>(
    c,
    `select m.*, u.active as user_active, u.phone, u.email, u.whatsapp_consent as consent, u.whatsapp_opted_out_at as opted_out
       from messages m join users u on u.id = m.recipient_id where m.id = $1`,
    [messageId],
  );
  if (!m || !['queued', 'held'].includes(m.state)) return;
  if (m.not_before.getTime() > Date.now() + 1000) {
    await enqueue(null, JOBS.messageSend, { messageId }, { startAfter: m.not_before, singletonKey: `send:${messageId}` });
    return;
  }
  if (!m.user_active) return void (await c.query(`update messages set state = 'cancelled', error = 'recipient deactivated' where id = $1`, [messageId]));
  // Reminders re-check their date just before sending (PRD §9).
  const reminderId = m.body.meta?.reminderId as string | undefined;
  if (reminderId) {
    const r = await one<{ state: string; tender_version_ok: boolean }>(
      c,
      `select r.state, (r.tender_version = t.version or r.type in ('no_decision')) as tender_version_ok
         from reminders r join tenders t on t.id = r.tender_id where r.id = $1`,
      [reminderId],
    );
    if (!r || r.state === 'cancelled') return void (await c.query(`update messages set state = 'cancelled', error = 'reminder cancelled' where id = $1`, [messageId]));
  }
  const claimed = await one(c, `update messages set state = 'sending', attempts = attempts + 1 where id = $1 and state in ('queued','held') returning id`, [messageId]);
  if (!claimed) return;
  try {
    if (m.channel === 'whatsapp') {
      if (!m.phone || !m.consent || m.opted_out) throw new Error('Recipient has no WhatsApp consent');
      const { providerId } = await svc().whatsapp.send({ to: m.phone, text: m.body.text, buttons: m.body.buttons });
      await c.query(`update messages set state = 'accepted', provider_id = $2, sent_at = now(), error = null where id = $1`, [messageId, providerId]);
      if (svc().whatsapp.mode === 'simulator') {
        // The simulator "phone" receives instantly; record delivery through the same status path the webhook uses.
        await c.query(`update messages set state = 'delivered', delivered_at = now() where id = $1 and state = 'accepted'`, [messageId]);
      }
    } else {
      const { providerId } = await svc().email.send({ to: m.email, subject: m.body.subject, text: m.body.text.replace(/\*/g, '') });
      await c.query(`update messages set state = 'delivered', provider_id = $2, sent_at = now(), delivered_at = now(), error = null where id = $1`, [messageId, providerId]);
    }
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    if (e instanceof UncertainSendError) {
      // It may have been sent. Wait for a delivery update, then retry once with "Reminder:".
      await c.query(`update messages set state = 'uncertain', error = $2 where id = $1`, [messageId, err]);
      await enqueue(null, JOBS.messageCheck, { messageId, stage: 'uncertain' }, { startAfter: new Date(Date.now() + 10 * 60_000) });
      return;
    }
    await c.query(`update messages set state = 'failed', error = $2 where id = $1`, [messageId, err]);
    if (e instanceof ProviderDownError && m.attempts < 3) {
      await c.query(`update messages set state = 'queued' where id = $1`, [messageId]);
      await enqueue(null, JOBS.messageSend, { messageId }, { startAfter: new Date(Date.now() + 60_000 * (m.attempts + 1)), singletonKey: `send:${messageId}:${m.attempts + 1}` });
    }
  }
}

/** message.check job: email fallback when WhatsApp fails for 10 minutes or is accepted but not delivered for 15 (EC-48). */
export async function checkMessage(messageId: string, stage: 'fallback' | 'delivery' | 'uncertain') {
  const c = db();
  const m = await one<MessageRow>(c, 'select * from messages where id = $1', [messageId]);
  if (!m || m.channel !== 'whatsapp') return;
  const needsEmail =
    (stage === 'fallback' && ['queued', 'sending', 'failed', 'uncertain'].includes(m.state)) ||
    (stage === 'delivery' && m.state === 'accepted');
  if (stage === 'uncertain' && m.state === 'uncertain') {
    const retryKey = `${m.send_key}|retry`;
    const row = await one<{ id: string }>(
      c,
      `insert into messages (recipient_id, tender_id, type, channel, send_key, body, state, fallback_of)
       values ($1,$2,$3,'whatsapp',$4,$5,'queued',$6) on conflict (send_key) do nothing returning id`,
      [m.recipient_id, m.tender_id, m.type, retryKey, JSON.stringify({ ...m.body, text: `Reminder: ${m.body.text}` }), m.id],
    );
    if (row) await enqueue(null, JOBS.messageSend, { messageId: row.id });
    return;
  }
  if (!needsEmail || m.state === 'held') return;
  await tx(async (t) => {
    // Once the email goes out, a WhatsApp copy that has not left yet must not follow it later
    // ("no duplicates follow", PRD §13). An uncertain one may already be on the phone, so it is left alone.
    await t.query(`update messages set state = 'cancelled', error = 'Replaced by email fallback' where id = $1 and state in ('queued','failed')`, [m.id]);
    // Closing reminders already go by email as well: that email is the fallback, so none is added.
    const twin = await one(t, `select 1 from messages where send_key = $1`, [m.send_key.replace(/^whatsapp/, 'email')]);
    if (twin) return;
    const row = await one<{ id: string }>(
      t,
      `insert into messages (recipient_id, tender_id, type, channel, send_key, body, state, fallback_of)
       values ($1,$2,$3,'email',$4,$5,'queued',$6) on conflict (send_key) do nothing returning id`,
      [m.recipient_id, m.tender_id, m.type, `${m.send_key.replace(/^whatsapp/, 'email')}|fallback`, JSON.stringify(m.body), m.id],
    );
    if (row) await enqueue(t, JOBS.messageSend, { messageId: row.id }, { singletonKey: `send:${row.id}` });
  });
}
