import { audit, db, one, q, tx, type Queryable } from '@tf/db';
import { checkTransition, deliveryTime, SKIP_REASON_LABEL, TEAM_STATUS_LABEL, type Role, type SkipReason, type TeamStatus } from '@tf/domain';
import { composeReminder } from '@tf/messaging';
import { applyTenderChanges, follow, getTender, type TenderRow } from './changes';
import { currentProfile, enqueue, getSettings, JOBS, tenderUrl } from './infra';
import { upsertSimpleFact } from './ingest';
import { activeUsers, notifyAdmins, queueMessage, type UserRow } from './notify';

export class DomainError extends Error {
  constructor(readonly code: string, message: string, readonly status = 422, readonly details?: unknown) {
    super(message);
  }
}

export interface Actor { id: string; role: Role; name: string; }

export interface StatusChange {
  tenderId: string;
  to: TeamStatus;
  expectedVersion?: number;
  reason?: string | null;
  submissionRef?: string | null;
  submittedAt?: Date | null;
  channel: 'dashboard' | 'whatsapp' | 'system';
}

/**
 * Changes the team status. Optimistic locking on the tender version (409 when outdated), the status
 * table in the domain package (422 when not allowed), an append-only decision and audit row.
 */
export async function changeTeamStatus(actor: Actor | 'system', ch: StatusChange): Promise<TenderRow> {
  return tx(async (c) => {
    const t = await getTender(c, ch.tenderId, true);
    if (!t) throw new DomainError('NOT_FOUND', 'Tender not found', 404);
    // A joined tender is kept for history only; decisions happen on the tender it was joined into.
    if (t.flags?.mergedInto && actor !== 'system') throw new DomainError('JOINED', 'This tender was joined into another. Decide on that one.', 422);
    if (ch.expectedVersion !== undefined && ch.expectedVersion !== t.version) {
      const latest = await one<{ to_status: string; name: string | null; created_at: Date }>(c, `select d.to_status, u.name, d.created_at from decisions d left join users u on u.id = d.user_id where d.tender_id = $1 order by d.created_at desc limit 1`, [t.id]);
      throw new DomainError('VERSION_CONFLICT', 'This tender changed since you opened it', 409, { currentVersion: t.version, teamStatus: t.team_status, lastDecision: latest });
    }
    const openRequired = (await one<{ n: number }>(c, `select count(*)::int as n from checklist_items where tender_id = $1 and required and state = 'todo'`, [t.id]))!.n;
    const check = checkTransition({
      from: t.team_status, to: ch.to, actor: actor === 'system' ? 'system' : { role: actor.role }, channel: ch.channel, reason: ch.reason,
      assigneeId: t.assignee_id, openRequiredItems: openRequired, submissionRef: ch.submissionRef, submittedAt: ch.submittedAt, closingAt: t.closing_at,
      portalStatus: t.portal_status, now: new Date(),
    });
    if (!check.ok) throw new DomainError(check.code, check.message, check.code === 'FORBIDDEN' || check.code === 'ADMIN_ONLY' ? 403 : 422);
    const userId = actor === 'system' ? null : actor.id;
    const patch: Partial<TenderRow> = { team_status: ch.to };
    if (ch.to === 'submitted') {
      patch.submission_ref = ch.submissionRef ?? null;
      (patch as Record<string, unknown>).submitted_at = ch.submittedAt ?? null;
    }
    const { tender } = await applyTenderChanges(c, t.id, patch, 'team', userId);
    await c.query('insert into decisions (tender_id, from_status, to_status, reason, user_id, channel) values ($1,$2,$3,$4,$5,$6)', [t.id, t.team_status, ch.to, ch.reason ?? null, userId, ch.channel]);
    await audit(c, { userId, action: 'tender.status', recordType: 'tender', recordId: t.id, before: { teamStatus: t.team_status, version: t.version }, after: { teamStatus: ch.to, version: tender.version, reason: ch.reason } });
    if (userId) await follow(c, t.id, userId, 'decided');
    if (ch.to === 'interested') await ensureChecklist(c, t.id);
    return tender;
  });
}

async function ensureChecklist(c: Queryable, tenderId: string) {
  const n = (await one<{ n: number }>(c, 'select count(*)::int as n from checklist_items where tender_id = $1', [tenderId]))!.n;
  if (n) return;
  const profile = await currentProfile(c);
  for (const [i, d] of profile.data.standingDocuments.entries()) {
    await c.query(`insert into checklist_items (tender_id, title, origin, required, expires_on, sort) values ($1,$2,'standing',true,$3,$4)`, [tenderId, d.title, d.expiresOn, i]);
  }
}

export async function assignTender(actor: Actor, tenderId: string, assigneeId: string | null, expectedVersion?: number) {
  return tx(async (c) => {
    const t = await getTender(c, tenderId, true);
    if (!t) throw new DomainError('NOT_FOUND', 'Tender not found', 404);
    if (expectedVersion !== undefined && expectedVersion !== t.version) throw new DomainError('VERSION_CONFLICT', 'This tender changed since you opened it', 409, { currentVersion: t.version });
    const assignee = assigneeId ? await one<UserRow>(c, 'select * from users where id = $1 and active', [assigneeId]) : null;
    if (assigneeId && !assignee) throw new DomainError('INVALID_ASSIGNEE', 'That person is not an active user', 422);
    const { tender } = await applyTenderChanges(c, tenderId, { assignee_id: assigneeId }, 'team', actor.id);
    await audit(c, { userId: actor.id, action: 'tender.assign', recordType: 'tender', recordId: tenderId, before: { assigneeId: t.assignee_id }, after: { assigneeId } });
    if (assignee) {
      await follow(c, tenderId, assignee.id, 'assignee');
      if (assignee.id !== actor.id) {
        await queueMessage(c, {
          recipient: assignee, tenderId, type: 'assignment', version: tender.version, closingAt: tender.closing_at,
          text: `*You were assigned a tender*\n${tender.title}\nBy ${actor.name}\n${tenderUrl(tenderId)}`,
        });
      }
    }
    return tender;
  });
}

/** A reviewer corrects a fact and must give a reason. The person's value is kept during later reads. */
export async function correctFact(actor: Actor, tenderId: string, field: string, value: unknown, display: string, reason: string) {
  if (!reason.trim()) throw new DomainError('REASON_REQUIRED', 'A correction needs a reason', 422);
  return tx(async (c) => {
    const before = await one(c, 'select value, display from facts where tender_id = $1 and field = $2 and superseded_by is null', [tenderId, field]);
    await upsertSimpleFact(c, tenderId, { field, value, display, method: 'person', rank: 0, userId: actor.id, reason, quote: `Corrected by ${actor.name}: ${reason}`, certainty: 'certain' });
    await audit(c, { userId: actor.id, action: 'fact.correct', recordType: 'tender', recordId: tenderId, before, after: { field, value, reason } });
    const patch: Record<string, unknown> = {};
    if (field === 'closing_at') patch.closing_at = new Date((value as { at: string }).at);
    if (field === 'estimated_value') patch.value_paise = value;
    if (field === 'emd') patch.deposit_paise = value;
    if (Object.keys(patch).length) await applyTenderChanges(c, tenderId, patch as Partial<TenderRow>, 'fact_correction', actor.id);
    if (field === 'work_type') await c.query(`update tenders set pipeline_stage = 'assessed' where id = $1 and pipeline_stage in ('review','rejected')`, [tenderId]);
    await c.query(`update review_items set state = 'resolved', resolution = $3, resolved_by = $2, resolved_at = now() where tender_id = $1 and state = 'open' and (kind = 'conflict' or (kind = 'unsure_work_type' and $4))`, [tenderId, actor.id, `Corrected ${field}`, field === 'work_type']);
    await enqueue(c, JOBS.assess, { tenderId }, { singletonKey: `assess:${tenderId}` });
  });
}

export async function recordFeedback(actor: Actor, tenderId: string, relevant: boolean, reason: string | null, correctedWorkType: string | null, channel = 'dashboard') {
  return tx(async (c) => {
    const t = await getTender(c, tenderId);
    if (!t) throw new DomainError('NOT_FOUND', 'Tender not found', 404);
    const a = await one<{ id: string }>(c, 'select latest_assessment_id as id from tenders where id = $1', [tenderId]);
    await c.query('insert into feedback (tender_id, user_id, relevant, reason, corrected_work_type, assessment_id, channel) values ($1,$2,$3,$4,$5,$6,$7)', [tenderId, actor.id, relevant, reason, correctedWorkType, a?.id ?? null, channel]);
  });
}

/** Manual "Send reminder": once every 2 hours per tender and per person (PRD §9). */
export async function sendManualReminder(actor: Actor, tenderId: string, recipientIds: string[] | null, note: string | null) {
  return tx(async (c) => {
    const t = await getTender(c, tenderId);
    if (!t) throw new DomainError('NOT_FOUND', 'Tender not found', 404);
    const s = await getSettings(c);
    const targets = recipientIds?.length
      ? await q<UserRow>(c, 'select * from users where id = any($1) and active', [recipientIds])
      : await q<UserRow>(c, 'select * from users where active and id = $1', [t.assignee_id]);
    if (!targets.length) throw new DomainError('NO_RECIPIENT', 'Assign someone first, or choose who to remind', 422);
    const slot = new Date(Math.floor(Date.now() / (s.alerts.manualReminderHours * 3_600_000)) * s.alerts.manualReminderHours * 3_600_000);
    const sent: string[] = [];
    const limited: string[] = [];
    for (const u of targets) {
      const recent = await one(c, `select 1 from messages where tender_id = $1 and recipient_id = $2 and type = 'manual_reminder' and created_at > now() - ($3 || ' hours')::interval`, [tenderId, u.id, s.alerts.manualReminderHours]);
      if (recent) {
        limited.push(u.name);
        continue;
      }
      const text = composeReminder({ type: 'manual', title: t.title, tenderNumber: t.tender_number, closingAt: t.closing_at, closingTimeStated: t.closing_time_stated, url: tenderUrl(t.id), now: new Date(), note: note ? `${actor.name}: ${note}` : `From ${actor.name}` });
      const ids = await queueMessage(c, { recipient: u, tenderId, type: 'manual_reminder', text, version: t.version, slot, urgent: true });
      if (ids.length) sent.push(u.name);
      else limited.push(u.name);
    }
    await audit(c, { userId: actor.id, action: 'tender.remind', recordType: 'tender', recordId: tenderId, after: { sent, limited } });
    return { sent, limited };
  });
}

// ---------- scheduled housekeeping ----------

/** Due reminders become messages. The date is checked again when the message is sent. */
export async function processDueReminders() {
  return tx(async (c) => {
    const due = await q<{ id: string; tender_id: string; type: string; due_at: Date; audience: string; tender_version: number }>(
      c, `select * from reminders where state = 'pending' and due_at <= now() order by due_at limit 100 for update skip locked`,
    );
    for (const r of due) {
      const t = (await getTender(c, r.tender_id))!;
      const stillValid = r.type === 'no_decision' ? ['new', 'reviewing'].includes(t.team_status) : ['interested', 'preparing', 'ready_for_approval', 'approved'].includes(t.team_status) && (!t.closing_at || t.closing_at.getTime() > Date.now());
      if (!stillValid) {
        await c.query(`update reminders set state = 'skipped', handled_at = now() where id = $1`, [r.id]);
        continue;
      }
      const admins = await activeUsers(c, ['admin']);
      const reviewers = await activeUsers(c, ['reviewer', 'admin']);
      const assignee = t.assignee_id ? await one<UserRow>(c, 'select * from users where id = $1 and active', [t.assignee_id]) : null;
      const recipients = r.audience === 'admin' ? admins : r.audience === 'reviewers' ? reviewers : r.audience === 'assignee_and_admin' ? [...(assignee ? [assignee] : []), ...admins] : assignee ? [assignee] : admins;
      const text = composeReminder({ type: r.type as never, title: t.title, tenderNumber: t.tender_number, closingAt: t.closing_at, closingTimeStated: t.closing_time_stated, url: tenderUrl(t.id), now: new Date() });
      const closing = r.type.startsWith('closing') || r.type === 'not_approved_1d';
      for (const u of new Map(recipients.map((x) => [x.id, x])).values()) {
        // Closing reminders always go by both WhatsApp and email.
        await queueMessage(c, { recipient: u, tenderId: t.id, type: `reminder:${r.type}`, text, version: r.tender_version, slot: r.due_at, closingAt: t.closing_at, channels: closing ? ['whatsapp', 'email'] : ['whatsapp'], meta: { reminderId: r.id } });
      }
      await c.query(`update reminders set state = 'sent', handled_at = now() where id = $1`, [r.id]);
    }
    return due.length;
  });
}

/** Missed is set automatically when the closing time passes; portal status becomes Closed. */
export async function markClosed() {
  const rows = await q<{ id: string; team_status: TeamStatus }>(db(), `select id, team_status from tenders where closing_at < now() and portal_status in ('open','upcoming','unknown') limit 200`);
  for (const r of rows) {
    await tx(async (c) => {
      await applyTenderChanges(c, r.id, { portal_status: 'closed' }, 'closing_passed');
      if (['new', 'reviewing', 'interested', 'preparing', 'ready_for_approval', 'approved'].includes(r.team_status)) {
        await c.query(`update tenders set team_status = 'missed', version = version + 1 where id = $1`, [r.id]);
        await c.query(`insert into decisions (tender_id, from_status, to_status, reason, channel) values ($1,$2,'missed','Closing time passed','system')`, [r.id, r.team_status]);
        const v = (await one<{ version: number }>(c, 'select version from tenders where id = $1', [r.id]))!.version;
        await c.query(`insert into tender_versions (tender_id, version, changes, reason) values ($1,$2,$3,'closing_passed')`, [r.id, v, JSON.stringify([{ field: 'team_status', old: r.team_status, new: 'missed' }])]);
      }
      await c.query(`update reminders set state = 'cancelled', handled_at = now() where tender_id = $1 and state = 'pending'`, [r.id]);
    });
  }
  return rows.length;
}

/** EC-46: when an assignee is deactivated, their open tenders become unassigned and the admin is told. */
export async function deactivateUser(actor: Actor, userId: string) {
  return tx(async (c) => {
    const u = await one<UserRow>(c, 'select * from users where id = $1', [userId]);
    if (!u) throw new DomainError('NOT_FOUND', 'User not found', 404);
    if (u.id === actor.id) throw new DomainError('SELF', 'You cannot deactivate yourself', 422);
    await c.query('update users set active = false where id = $1', [userId]);
    const open = await q<{ id: string; title: string }>(c, `select id, title from tenders where assignee_id = $1 and team_status not in ('submitted','won','lost','skipped','missed')`, [userId]);
    for (const t of open) await applyTenderChanges(c, t.id, { assignee_id: null }, 'assignee_deactivated', actor.id);
    await audit(c, { userId: actor.id, action: 'user.deactivate', recordType: 'user', recordId: userId, before: { active: true }, after: { active: false, unassigned: open.length } });
    if (open.length) {
      await notifyAdmins(c, { tenderId: null, type: 'unassigned', version: 0, slot: userId, text: `*${open.length} tender(s) are now unassigned*\n${u.name} was deactivated.\n${open.map((t) => `• ${t.title}`).slice(0, 8).join('\n')}` });
    }
    return { unassigned: open.length };
  });
}

export const skipReasonLabel = (r: string) => SKIP_REASON_LABEL[r as SkipReason] ?? r;
export const statusLabel = (s: TeamStatus) => TEAM_STATUS_LABEL[s];
export { deliveryTime };
