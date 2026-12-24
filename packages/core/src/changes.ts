import { one, q, type Queryable } from '@tf/db';
import { ACTIVE_PURSUIT, addWorkingHours, planReminders, type TeamStatus } from '@tf/domain';
import { composeReminder } from '@tf/messaging';
import { tenderUrl } from './infra';
import { activeUsers, queueMessage, type UserRow } from './notify';

export interface TenderRow {
  id: string;
  tender_number: string;
  title: string;
  title_en: string | null;
  buyer: string;
  department: string | null;
  state: string | null;
  bid_type: string | null;
  value_paise: number | null;
  deposit_paise: number | null;
  published_at: Date | null;
  start_at: Date | null;
  closing_at: Date | null;
  closing_time_stated: boolean;
  opening_at: Date | null;
  prebid_at: Date | null;
  query_deadline_at: Date | null;
  portal_status: string;
  team_status: TeamStatus;
  assignee_id: string | null;
  work_type: string | null;
  pipeline_stage: string;
  is_reverse_auction: boolean;
  is_limited: boolean;
  parent_tender_id: string | null;
  portal_url: string | null;
  quiet_import: boolean;
  flags: Record<string, unknown>;
  version: number;
  score: number | null;
  alert_level: string | null;
  eligibility: string | null;
  submission_ref: string | null;
  first_seen_at: Date;
}

export const getTender = (c: Queryable, id: string, lock = false) =>
  one<TenderRow>(c, `select * from tenders where id = $1 ${lock ? 'for update' : ''}`, [id]);

const TRACKED: (keyof TenderRow)[] = [
  'title', 'buyer', 'department', 'state', 'value_paise', 'deposit_paise', 'published_at', 'start_at', 'closing_at', 'closing_time_stated',
  'opening_at', 'prebid_at', 'query_deadline_at', 'portal_status', 'team_status', 'assignee_id', 'work_type', 'submission_ref',
];

const norm = (v: unknown) => (v instanceof Date ? v.toISOString() : v ?? null);

/**
 * Applies changes to a tender as one new version: updates the current row, appends to tender_versions
 * (never edited), and runs the side effects a date change needs (PRD §9, EC-14 to EC-19).
 */
export async function applyTenderChanges(
  c: Queryable,
  tenderId: string,
  patch: Partial<TenderRow>,
  reason: string,
  actorId: string | null = null,
): Promise<{ changed: { field: string; old: unknown; new: unknown }[]; tender: TenderRow }> {
  const t = await getTender(c, tenderId, true);
  if (!t) throw new Error(`Tender ${tenderId} not found`);
  const changed = TRACKED.filter((k) => k in patch && JSON.stringify(norm(patch[k])) !== JSON.stringify(norm(t[k]))).map((k) => ({ field: k, old: norm(t[k]), new: norm(patch[k]) }));
  const extra = Object.keys(patch).filter((k) => !TRACKED.includes(k as keyof TenderRow) && k !== 'version');
  if (!changed.length && !extra.length) return { changed, tender: t };
  const cols = [...changed.map((x) => x.field), ...extra];
  const sets = cols.map((k, i) => `${k} = $${i + 2}`);
  const vals = cols.map((k) => {
    const v = (patch as Record<string, unknown>)[k];
    return v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v;
  });
  const bump = changed.length > 0;
  const updated = (await one<TenderRow>(
    c,
    `update tenders set ${sets.join(', ')}${bump ? ', version = version + 1' : ''}, updated_at = now() where id = $1 returning *`,
    [tenderId, ...vals],
  ))!;
  if (bump) {
    await c.query('insert into tender_versions (tender_id, version, changes, reason, actor_id) values ($1,$2,$3,$4,$5)', [tenderId, updated.version, JSON.stringify(changed), reason, actorId]);
  }
  const closing = changed.find((x) => x.field === 'closing_at');
  if (closing) await onClosingChanged(c, t, updated, reason);
  const cancelled = changed.find((x) => x.field === 'portal_status' && x.new === 'cancelled');
  if (cancelled) await onCancelled(c, updated);
  if (bump && (closing || changed.some((x) => ['team_status', 'prebid_at', 'query_deadline_at'].includes(x.field)))) await replanReminders(c, updated);
  return { changed, tender: updated };
}

export async function followers(c: Queryable, tenderId: string): Promise<UserRow[]> {
  return q<UserRow>(
    c,
    `select distinct u.* from users u
      where u.active and (u.id in (select user_id from tender_followers where tender_id = $1)
                       or u.id = (select assignee_id from tenders where id = $1))`,
    [tenderId],
  );
}

export async function follow(c: Queryable, tenderId: string, userId: string, reason: string) {
  await c.query('insert into tender_followers (tender_id, user_id, reason) values ($1,$2,$3) on conflict do nothing', [tenderId, userId, reason]);
}

async function onClosingChanged(c: Queryable, before: TenderRow, after: TenderRow, reason: string) {
  if (!before.closing_at || !after.closing_at) return;
  const earlier = after.closing_at.getTime() < before.closing_at.getTime();
  const now = new Date();
  // EC-16: Missed returns to Reviewing; Skipped stays skipped but the person who skipped is told once.
  if (after.team_status === 'missed' && after.closing_at.getTime() > now.getTime()) {
    await c.query(`update tenders set team_status = 'reviewing', version = version + 1 where id = $1`, [after.id]);
    await c.query(`insert into decisions (tender_id, from_status, to_status, reason, channel) values ($1,'missed','reviewing',$2,'system')`, [after.id, 'Closing date extended']);
    await c.query(`insert into tender_versions (tender_id, version, changes, reason) values ($1, $2, $3, 'extension_reopen')`, [after.id, after.version + 1, JSON.stringify([{ field: 'team_status', old: 'missed', new: 'reviewing' }])]);
  }
  let recipients = await followers(c, after.id);
  if (after.team_status === 'skipped') {
    const skipper = await one<UserRow>(c, `select u.* from decisions d join users u on u.id = d.user_id where d.tender_id = $1 and d.to_status = 'skipped' order by d.created_at desc limit 1`, [after.id]);
    recipients = skipper ? [skipper] : [];
  }
  const text = composeReminder({
    type: 'date_changed', title: after.title, tenderNumber: after.tender_number, closingAt: after.closing_at, closingTimeStated: after.closing_time_stated,
    oldClosingAt: before.closing_at, url: tenderUrl(after.id), now, urgent: earlier,
    note: after.team_status === 'submitted' ? 'You already submitted. Check whether a resubmission is needed (EC-19).' : after.team_status === 'skipped' ? 'You skipped this tender earlier; it is still skipped.' : undefined,
  });
  for (const u of recipients) {
    // The slot is the new closing date, so each distinct change notifies once and the skipper is told once.
    await queueMessage(c, { recipient: u, tenderId: after.id, type: after.team_status === 'skipped' ? 'date_changed_skipped' : 'date_changed', text, version: after.version, slot: after.team_status === 'skipped' ? 'once' : after.closing_at, urgent: earlier, closingAt: after.closing_at, channels: ['whatsapp', 'email'], meta: { reason } });
  }
  if (after.team_status === 'submitted') {
    for (const a of await activeUsers(c, ['admin'])) {
      await queueMessage(c, { recipient: a, tenderId: after.id, type: 'changed_after_submission', text, version: after.version, urgent: true, closingAt: after.closing_at });
    }
  }
}

async function onCancelled(c: Queryable, t: TenderRow) {
  await c.query(`update reminders set state = 'cancelled', handled_at = now(), note = 'tender cancelled' where tender_id = $1 and state = 'pending'`, [t.id]);
  const text = composeReminder({ type: 'cancelled', title: t.title, tenderNumber: t.tender_number, closingAt: t.closing_at, closingTimeStated: t.closing_time_stated, url: tenderUrl(t.id), now: new Date() });
  for (const u of await followers(c, t.id)) await queueMessage(c, { recipient: u, tenderId: t.id, type: 'cancelled', text, version: t.version, urgent: true });
}

/**
 * Cancels pending reminders and creates the current set in the same transaction. Unique on
 * tender + type + due time, so replanning twice is harmless.
 */
export async function replanReminders(c: Queryable, t: TenderRow) {
  const sentForThisClosing = await one(c, `select 1 from reminders where tender_id = $1 and state = 'sent' and type like 'closing%' and note = $2 limit 1`, [t.id, t.closing_at?.toISOString() ?? '']);
  const plan = ACTIVE_PURSUIT.includes(t.team_status)
    ? planReminders({ teamStatus: t.team_status, closingAt: t.closing_at, prebidAt: t.prebid_at, queryDeadlineAt: t.query_deadline_at, now: new Date(), closingReminderAlreadySent: !!sentForThisClosing })
    : [];
  await c.query(`update reminders set state = 'cancelled', handled_at = now(), note = coalesce(note, 'replanned') where tender_id = $1 and state = 'pending' and type <> 'no_decision'`, [t.id]);
  for (const r of plan) {
    await c.query(
      `insert into reminders (tender_id, type, due_at, tender_version, audience, note) values ($1,$2,$3,$4,$5,$6)
       on conflict (tender_id, type, due_at) do update set state = case when reminders.state = 'cancelled' then 'pending' else reminders.state end, tender_version = excluded.tender_version`,
      [t.id, r.type, r.dueAt, t.version, r.audience, t.closing_at?.toISOString() ?? null],
    );
  }
  if (!['new', 'reviewing'].includes(t.team_status)) {
    await c.query(`update reminders set state = 'cancelled', handled_at = now() where tender_id = $1 and state = 'pending' and type = 'no_decision'`, [t.id]);
  }
}

export async function scheduleNoDecision(c: Queryable, t: TenderRow, from: Date) {
  await c.query(
    `insert into reminders (tender_id, type, due_at, tender_version, audience) values ($1,'no_decision',$2,$3,'reviewers') on conflict do nothing`,
    [t.id, addWorkingHours(from, 4), t.version],
  );
}
