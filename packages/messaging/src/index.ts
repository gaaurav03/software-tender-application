import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { formatINR, formatIST, formatTimeLeft, REMINDER_LABEL, WORK_TYPE_LABEL, type ReminderType, type WorkType } from '@tf/domain';

/**
 * Messaging through the official WhatsApp Business Cloud API, one person at a time (PRD §9).
 * The simulator provider stands in until Meta business verification and templates are approved;
 * it stores messages for the in-app phone preview and never pretends to reach a real phone.
 */

export interface Button { id: string; title: string; }
export interface OutboundWhatsApp {
  to: string; // E.164
  text: string;
  buttons?: Button[]; // max 3 for reply buttons; more become a list
  template?: { name: string; language: string; params: string[] };
}

export class UncertainSendError extends Error {}
export class ProviderDownError extends Error {}

export interface WhatsAppProvider {
  readonly mode: 'simulator' | 'cloud';
  send(m: OutboundWhatsApp): Promise<{ providerId: string }>;
}

/** Stores nothing itself: the caller saves the message row, which is what the simulator page shows. */
export class SimulatorWhatsApp implements WhatsAppProvider {
  readonly mode = 'simulator' as const;
  constructor(private isDown: () => Promise<boolean>) {}
  async send(_m: OutboundWhatsApp) {
    if (await this.isDown()) throw new ProviderDownError('WhatsApp simulator is set to unavailable (failure drill)');
    return { providerId: `wamid.SIM.${randomUUID()}` };
  }
}

export class CloudApiWhatsApp implements WhatsAppProvider {
  readonly mode = 'cloud' as const;
  constructor(private token: string, private phoneNumberId: string, private apiVersion = 'v21.0') {}
  async send(m: OutboundWhatsApp) {
    const body = m.template
      ? {
          messaging_product: 'whatsapp', to: m.to.replace('+', ''), type: 'template',
          template: { name: m.template.name, language: { code: m.template.language }, components: [{ type: 'body', parameters: m.template.params.map((text) => ({ type: 'text', text })) }] },
        }
      : m.buttons?.length
        ? {
            messaging_product: 'whatsapp', to: m.to.replace('+', ''), type: 'interactive',
            interactive: m.buttons.length <= 3
              ? { type: 'button', body: { text: m.text.slice(0, 1024) }, action: { buttons: m.buttons.map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) } }
              : { type: 'list', body: { text: m.text.slice(0, 1024) }, action: { button: 'Choose', sections: [{ title: 'Options', rows: m.buttons.slice(0, 10).map((b) => ({ id: b.id, title: b.title.slice(0, 24) })) }] } },
          }
        : { messaging_product: 'whatsapp', to: m.to.replace('+', ''), type: 'text', text: { body: m.text } };
    let res: Response;
    try {
      res = await fetch(`https://graph.facebook.com/${this.apiVersion}/${this.phoneNumberId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      // A timeout means the message may still have been sent (PRD §9 "Delivery and failures").
      if ((e as Error).name === 'TimeoutError') throw new UncertainSendError('WhatsApp API timed out');
      throw new ProviderDownError(String(e));
    }
    if (res.status >= 500) throw new ProviderDownError(`WhatsApp API ${res.status}`);
    const json = (await res.json()) as { messages?: { id: string }[]; error?: { message: string } };
    if (!res.ok || !json.messages?.[0]) throw new Error(`WhatsApp API rejected the message: ${json.error?.message ?? res.status}`);
    return { providerId: json.messages[0].id };
  }
}

export interface EmailProvider { send(m: { to: string; subject: string; text: string }): Promise<{ providerId: string }>; }
/** Development outbox: email rows are stored and shown in the dashboard; no SMTP. */
export class OutboxEmail implements EmailProvider {
  async send() {
    return { providerId: `email.OUTBOX.${randomUUID()}` };
  }
}

// ---------- webhook ----------

/** Meta signs the raw body with the app secret: X-Hub-Signature-256: sha256=<hex>. */
export function signWebhook(rawBody: string | Buffer, appSecret: string): string {
  return `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
}

export function verifyWebhookSignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = Buffer.from(signWebhook(rawBody, appSecret));
  const got = Buffer.from(header);
  return expected.length === got.length && timingSafeEqual(expected, got);
}

export type InboundEvent =
  | { kind: 'message'; providerMessageId: string; from: string; at: Date; text: string | null; buttonId: string | null; contextId: string | null }
  | { kind: 'status'; providerMessageId: string; status: 'sent' | 'delivered' | 'read' | 'failed'; at: Date; error: string | null };

interface MetaPayload {
  entry?: {
    changes?: {
      value?: {
        messages?: { from: string; id: string; timestamp: string; type: string; text?: { body: string }; interactive?: { button_reply?: { id: string }; list_reply?: { id: string } }; button?: { payload: string }; context?: { id: string } }[];
        statuses?: { id: string; status: string; timestamp: string; errors?: { title: string }[] }[];
      };
    }[];
  }[];
}

/** Normalises the webhook body. Unknown shapes produce no events rather than throwing. */
export function parseWebhook(body: unknown): InboundEvent[] {
  const out: InboundEvent[] = [];
  const p = body as MetaPayload;
  for (const e of p?.entry ?? []) {
    for (const c of e.changes ?? []) {
      for (const m of c.value?.messages ?? []) {
        if (!m?.id || !m.from) continue;
        out.push({
          kind: 'message', providerMessageId: m.id, from: `+${m.from.replace(/^\+/, '')}`, at: new Date(Number(m.timestamp) * 1000 || Date.now()),
          text: m.text?.body ?? null,
          buttonId: m.interactive?.button_reply?.id ?? m.interactive?.list_reply?.id ?? m.button?.payload ?? null,
          contextId: m.context?.id ?? null,
        });
      }
      for (const s of c.value?.statuses ?? []) {
        if (!s?.id || !['sent', 'delivered', 'read', 'failed'].includes(s.status)) continue;
        out.push({ kind: 'status', providerMessageId: s.id, status: s.status as 'sent', at: new Date(Number(s.timestamp) * 1000 || Date.now()), error: s.errors?.[0]?.title ?? null });
      }
    }
  }
  return out;
}

/** Builds a Meta-shaped payload; used by the simulator so replies travel through the real webhook path. */
export function buildWebhookPayload(e: { from: string; id: string; text?: string; buttonId?: string; contextId?: string } | { statusFor: string; status: string }) {
  const ts = String(Math.floor(Date.now() / 1000));
  const value = 'statusFor' in e
    ? { statuses: [{ id: e.statusFor, status: e.status, timestamp: ts }] }
    : {
        messages: [{
          from: e.from.replace('+', ''), id: e.id, timestamp: ts,
          ...(e.buttonId ? { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: e.buttonId, title: '' } } } : { type: 'text', text: { body: e.text ?? '' } }),
          ...(e.contextId ? { context: { id: e.contextId } } : {}),
        }],
      };
  return { object: 'whatsapp_business_account', entry: [{ id: 'SIMULATOR', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', ...value } }] }] };
}

// ---------- message text ----------

export interface AlertView {
  tenderId: string;
  score: number | null;
  title: string;
  buyer: string;
  office: string | null;
  valuePaise: number | null;
  valueTaxNote: string | null;
  depositPaise: number | null;
  closingAt: Date | null;
  closingTimeStated: boolean;
  eligibilityLabel: string | null;
  eligibilityNote: string | null;
  checks: string[]; // "On-site requirement not confirmed", ...
  tenderNumber: string;
  workType: WorkType | null;
  dashboardUrl: string;
  documentsPending: boolean;
  label?: 'Closing soon' | null;
}

const line = (label: string, v: string) => `*${label}:* ${v}`;

/** The "New tender alert" from PRD §9. Unknown values say "Not stated" and are never guessed. */
export function composeTenderAlert(a: AlertView): OutboundWhatsApp & { title: string } {
  const head = `${a.label === 'Closing soon' ? 'Closing soon · ' : 'New software tender · '}${a.score ?? '—'}/100`;
  const parts = [
    `*${head}*`,
    a.title,
    line('Buyer', [a.buyer, a.office].filter(Boolean).join(', ')),
    line('Value', a.valuePaise === null ? 'Not stated' : `${formatINR(a.valuePaise)}${a.valueTaxNote ? ` ${a.valueTaxNote}` : ''}`),
    line('Deposit', a.depositPaise === null ? 'Not stated' : a.depositPaise === 0 ? 'Not required' : formatINR(a.depositPaise)),
    line('Closes', formatIST(a.closingAt, a.closingTimeStated)),
    line('Eligibility', a.eligibilityLabel ? `${a.eligibilityLabel}${a.eligibilityNote ? ` (${a.eligibilityNote})` : ''}` : 'Not checked yet'),
    ...a.checks.slice(0, 2).map((c) => line('Check', c)),
    line('Tender no.', a.tenderNumber),
  ];
  if (a.documentsPending) parts.push('_Documents still being read_');
  parts.push(a.dashboardUrl);
  return {
    to: '',
    title: head,
    text: parts.join('\n'),
    buttons: [
      { id: `int:${a.tenderId}`, title: 'Interested' },
      { id: `skip:${a.tenderId}`, title: 'Skip' },
      { id: `nr:${a.tenderId}`, title: 'Not relevant' },
    ],
    template: undefined,
  };
}

export const SKIP_REASON_BUTTONS = (tenderId: string): Button[] => [
  { id: `skr:${tenderId}:too_small`, title: 'Too small' },
  { id: `skr:${tenderId}:too_large`, title: 'Too large' },
  { id: `skr:${tenderId}:not_eligible`, title: 'Not eligible' },
  { id: `skr:${tenderId}:too_little_time`, title: 'Too little time' },
  { id: `skr:${tenderId}:location`, title: 'Location' },
  { id: `skr:${tenderId}:other`, title: 'Other' },
];

export function composeReminder(r: { type: ReminderType | 'date_changed' | 'cancelled' | 'manual'; title: string; tenderNumber: string; closingAt: Date | null; closingTimeStated: boolean; url: string; now: Date; oldClosingAt?: Date | null; urgent?: boolean; note?: string }) {
  const heads: Record<string, string> = {
    ...REMINDER_LABEL,
    date_changed: r.urgent ? 'URGENT: closing date moved earlier' : 'Closing date changed',
    cancelled: 'Tender cancelled on the portal',
    manual: 'Reminder from your team',
  };
  const lines = [`*${heads[r.type] ?? 'Reminder'}*`, r.title, line('Tender no.', r.tenderNumber)];
  if (r.type === 'date_changed' && r.oldClosingAt) lines.push(line('Was', formatIST(r.oldClosingAt, r.closingTimeStated)), line('Now', formatIST(r.closingAt, r.closingTimeStated)));
  else if (r.type !== 'cancelled') lines.push(line('Closes', `${formatIST(r.closingAt, r.closingTimeStated)} (${formatTimeLeft(r.closingAt, r.now)} left)`));
  if (r.note) lines.push(r.note);
  lines.push(r.url);
  return lines.join('\n');
}

export function composeDigest(items: { title: string; score: number | null; closingAt: Date | null; eligibility: string | null; url: string; workType: WorkType | null }[], slot: string) {
  const lines = [`*Tender digest · ${slot}*`, `${items.length} tender${items.length === 1 ? '' : 's'} worth a look:`];
  items.slice(0, 15).forEach((t, i) => {
    lines.push(`${i + 1}. ${t.title} · ${t.score ?? '—'}/100 · closes ${formatIST(t.closingAt)}${t.eligibility ? ` · ${t.eligibility}` : ''}${t.workType ? ` · ${WORK_TYPE_LABEL[t.workType]}` : ''}`);
  });
  if (items.length > 15) lines.push(`…and ${items.length - 15} more in the dashboard.`);
  return lines.join('\n');
}

/** Meta templates to submit early (PRD §9). Kept factual so they qualify as utility messages. */
export const TEMPLATES = ['new_tender_alert', 'tender_digest', 'closing_reminder', 'date_changed', 'tender_cancelled', 'no_decision_yet', 'assignment', 'source_failure'] as const;
