import { DAY, HOUR } from './dates';
import { ACTIVE_PURSUIT, type TeamStatus } from './types';

export type ReminderType =
  | 'closing_3d' | 'closing_1d' | 'closing_4h' | 'closing_soon'
  | 'not_approved_1d' | 'prebid_1d' | 'prebid_2h' | 'query_1d' | 'query_2h' | 'no_decision';

export interface PlannedReminder {
  type: ReminderType;
  dueAt: Date;
  audience: 'assignee' | 'assignee_and_admin' | 'admin' | 'reviewers';
}

export const REMINDER_LABEL: Record<ReminderType, string> = {
  closing_3d: 'Closes in 3 days', closing_1d: 'Closes in 1 day', closing_4h: 'Closes in 4 hours', closing_soon: 'Closing soon',
  not_approved_1d: 'Not yet approved, closes in 1 day', prebid_1d: 'Pre-bid meeting tomorrow', prebid_2h: 'Pre-bid meeting in 2 hours',
  query_1d: 'Question deadline tomorrow', query_2h: 'Question deadline in 2 hours', no_decision: 'No decision yet',
};

/**
 * Reminders for a tender in its current state (PRD §9). Called whenever dates or status change;
 * the caller cancels old pending reminders and saves these in the same transaction.
 * Reminder times already passed when planned collapse into one "Closing soon" message.
 */
export function planReminders(t: {
  teamStatus: TeamStatus;
  closingAt: Date | null;
  prebidAt?: Date | null;
  queryDeadlineAt?: Date | null;
  now: Date;
  /** True if a closing reminder for this closing date was already sent; then no catch-up message. */
  closingReminderAlreadySent?: boolean;
}): PlannedReminder[] {
  if (!ACTIVE_PURSUIT.includes(t.teamStatus)) return [];
  const out: PlannedReminder[] = [];
  const now = t.now.getTime();
  if (t.closingAt && t.closingAt.getTime() > now) {
    const c = t.closingAt.getTime();
    const closing: PlannedReminder[] = [
      { type: 'closing_3d', dueAt: new Date(c - 3 * DAY), audience: 'assignee' },
      { type: 'closing_1d', dueAt: new Date(c - DAY), audience: 'assignee_and_admin' },
      { type: 'closing_4h', dueAt: new Date(c - 4 * HOUR), audience: 'assignee_and_admin' },
    ];
    const future = closing.filter((r) => r.dueAt.getTime() > now);
    out.push(...future);
    if (future.length < closing.length && !t.closingReminderAlreadySent) {
      out.push({ type: 'closing_soon', dueAt: new Date(now), audience: 'assignee_and_admin' });
    }
    if (t.teamStatus !== 'approved' && c - DAY > now) out.push({ type: 'not_approved_1d', dueAt: new Date(c - DAY), audience: 'admin' });
  }
  for (const [at, d1, h2] of [
    [t.prebidAt, 'prebid_1d', 'prebid_2h'],
    [t.queryDeadlineAt, 'query_1d', 'query_2h'],
  ] as const) {
    if (!at) continue;
    const a = at.getTime();
    if (a - DAY > now) out.push({ type: d1, dueAt: new Date(a - DAY), audience: 'assignee' });
    if (a - 2 * HOUR > now) out.push({ type: h2, dueAt: new Date(a - 2 * HOUR), audience: 'assignee' });
  }
  return out;
}

/** Unique send key: tender, version, type, recipient, plus the slot (due time) so two reminders of a type never collide. */
export function makeSendKey(p: { tenderId: string; version: number | string; type: string; recipientId: string; channel: 'whatsapp' | 'email'; slot?: string | Date }): string {
  const slot = p.slot instanceof Date ? p.slot.toISOString() : (p.slot ?? '');
  return [p.channel, p.tenderId, `v${p.version}`, p.type, p.recipientId, slot].join('|');
}
