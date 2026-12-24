import { z } from 'zod';
import { db, one, q } from '@tf/db';
import { availableActions, DAY, startOfISTDay, TEAM_STATUSES, WORK_TYPES, type Role, type TeamStatus } from '@tf/domain';
import type { SessionUser } from './http';

// ---------- list ----------

const csv = <T extends z.ZodTypeAny>(item: T) =>
  z.preprocess((v) => (typeof v === 'string' && v ? v.split(',') : Array.isArray(v) ? v : undefined), z.array(item).optional());
const num = z.coerce.number().finite().optional();

export const ListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  view: z.enum(['software', 'rejected', 'all']).default('software'),
  workType: csv(z.enum(WORK_TYPES)),
  teamStatus: csv(z.enum(TEAM_STATUSES)),
  scoreMin: num,
  scoreMax: num,
  valueMinLakh: num,
  valueMaxLakh: num,
  state: z.string().max(80).optional(),
  closing: z.enum(['3d', '7d', '30d', 'open', 'closed']).optional(),
  source: z.string().max(40).optional(),
  assignee: z.string().max(40).optional(), // 'me' | 'none' | uuid
  eligibility: csv(z.enum(['pass', 'pass_relaxation', 'fail', 'unknown'])),
  unknown: csv(z.enum(['value', 'deposit', 'closing'])),
  alert: csv(z.enum(['instant', 'closing_soon', 'digest', 'dashboard'])),
  newToday: z.coerce.boolean().optional(),
  sort: z.enum(['newest', 'closing', 'score', 'value']).default('newest'),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type ListQuery = z.infer<typeof ListQuery>;

/** Sort expressions with unknown values last (PRD §10). Keyset paging on (expression, id). */
const SORTS = {
  newest: { expr: `extract(epoch from t.first_seen_at)`, dir: 'desc' },
  closing: { expr: `coalesce(extract(epoch from t.closing_at), 9e12)`, dir: 'asc' },
  score: { expr: `coalesce(t.score, -1)`, dir: 'desc' },
  value: { expr: `coalesce(t.value_paise, -1)`, dir: 'desc' },
} as const;

/** WHERE clause shared by the list, the counters and CSV export. */
export function buildWhere(f: ListQuery, user: SessionUser) {
  const where: string[] = [`not coalesce((t.flags ->> 'mergedInto') is not null, false)`];
  const params: unknown[] = [];
  const p = (v: unknown) => `$${params.push(v)}`;
  if (f.view === 'software') where.push(`t.pipeline_stage <> 'rejected'`);
  if (f.view === 'rejected') where.push(`t.pipeline_stage = 'rejected'`);
  if (f.q) {
    const like = p(`%${f.q}%`);
    const ts = p(f.q);
    where.push(`(t.search @@ plainto_tsquery('simple', ${ts}) or t.title ilike ${like} or t.buyer ilike ${like} or t.tender_number ilike ${like}
      or exists (select 1 from documents d join document_pages dp on dp.document_id = d.id where d.tender_id = t.id and dp.search @@ plainto_tsquery('simple', ${ts})))`);
  }
  if (f.workType?.length) where.push(`t.work_type = any(${p(f.workType)})`);
  if (f.teamStatus?.length) where.push(`t.team_status = any(${p(f.teamStatus)})`);
  if (f.scoreMin !== undefined) where.push(`t.score >= ${p(f.scoreMin)}`);
  if (f.scoreMax !== undefined) where.push(`t.score <= ${p(f.scoreMax)}`);
  if (f.valueMinLakh !== undefined) where.push(`t.value_paise >= ${p(Math.round(f.valueMinLakh * 1e7))}`);
  if (f.valueMaxLakh !== undefined) where.push(`t.value_paise <= ${p(Math.round(f.valueMaxLakh * 1e7))}`);
  if (f.state) where.push(`t.state ilike ${p(f.state)}`);
  if (f.closing === 'open') where.push(`t.closing_at > now()`);
  if (f.closing === 'closed') where.push(`t.closing_at <= now()`);
  if (f.closing && f.closing.endsWith('d')) where.push(`t.closing_at > now() and t.closing_at <= now() + ${p(`${parseInt(f.closing)} days`)}::interval`);
  if (f.source) where.push(`exists (select 1 from tender_sightings s where s.tender_id = t.id and s.source_id = ${p(f.source)})`);
  if (f.assignee === 'me') where.push(`t.assignee_id = ${p(user.id)}`);
  else if (f.assignee === 'none') where.push(`t.assignee_id is null`);
  else if (f.assignee && z.string().uuid().safeParse(f.assignee).success) where.push(`t.assignee_id = ${p(f.assignee)}`);
  if (f.eligibility?.length) where.push(`t.eligibility = any(${p(f.eligibility)})`);
  if (f.unknown?.includes('value')) where.push(`t.value_paise is null`);
  if (f.unknown?.includes('deposit')) where.push(`t.deposit_paise is null`);
  if (f.unknown?.includes('closing')) where.push(`(t.closing_at is null or t.closing_conflict or not t.closing_time_stated)`);
  if (f.alert?.length) where.push(`t.alert_level = any(${p(f.alert)})`);
  if (f.newToday) where.push(`t.first_seen_at >= ${p(startOfISTDay(new Date()))}`);
  return { where: where.join(' and '), params, p };
}

const LIST_COLUMNS = `t.id, t.tender_number, t.title, t.buyer, t.state, t.value_paise, t.deposit_paise, t.closing_at, t.closing_time_stated, t.closing_conflict,
  t.start_at, t.portal_status, t.team_status, t.work_type, t.score, t.alert_level, t.eligibility, t.pipeline_stage, t.is_reverse_auction, t.is_limited,
  t.first_seen_at, t.version, t.assignee_id, u.name as assignee_name,
  (select string_agg(distinct s.source_id, ',') from tender_sightings s where s.tender_id = t.id) as sources,
  (select count(*)::int from review_items r where r.tender_id = t.id and r.state = 'open') as open_reviews`;

export async function listTenders(f: ListQuery, user: SessionUser) {
  const { where, params, p } = buildWhere(f, user);
  const sort = SORTS[f.sort];
  let keyset = '';
  if (f.cursor) {
    try {
      const [k, id] = JSON.parse(Buffer.from(f.cursor, 'base64url').toString()) as [number, string];
      if (typeof k === 'number' && z.string().uuid().safeParse(id).success) {
        keyset = ` and (${sort.expr}, t.id) ${sort.dir === 'desc' ? '<' : '>'} (${p(k)}, ${p(id)})`;
      }
    } catch {
      /* a bad cursor reads from the start */
    }
  }
  const limit = f.limit;
  const rows = await q<Record<string, unknown> & { id: string; sort_key: number }>(
    db(),
    `select ${LIST_COLUMNS}, ${sort.expr}::float8 as sort_key from tenders t left join users u on u.id = t.assignee_id
      where ${where}${keyset} order by ${sort.expr} ${sort.dir}, t.id ${sort.dir} limit ${limit + 1}`,
    params,
  );
  const more = rows.length > limit;
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  const nextCursor = more && last ? Buffer.from(JSON.stringify([last.sort_key, last.id])).toString('base64url') : null;
  const total = f.cursor ? null : (await one<{ n: number }>(db(), `select count(*)::int as n from tenders t where ${where}`, params))!.n;
  return { items: items.map(({ sort_key: _s, ...r }) => r), nextCursor, total };
}

export async function exportRows(f: ListQuery, user: SessionUser) {
  const { where, params } = buildWhere(f, user);
  const sort = SORTS[f.sort];
  return q<Record<string, unknown>>(db(), `select ${LIST_COLUMNS} from tenders t left join users u on u.id = t.assignee_id where ${where} order by ${sort.expr} ${sort.dir}, t.id limit 5000`, params);
}

// ---------- detail ----------

export async function tenderDetail(id: string, user: SessionUser) {
  const c = db();
  const t = await one<Record<string, unknown> & { id: string; team_status: TeamStatus; assignee_id: string | null; closing_at: Date | null; portal_status: string; latest_assessment_id: string | null; parent_tender_id: string | null }>(
    c,
    `select t.*, u.name as assignee_name, ab.name as added_by_name from tenders t left join users u on u.id = t.assignee_id left join users ab on ab.id = t.added_by where t.id = $1`,
    [id],
  );
  if (!t) return null;
  const [sightings, assessment, facts, documents, checklist, comments, versions, decisions, reminders, reviews, followers, related, messages, feedback, joined] = await Promise.all([
    q(c, `select s.source_id, so.name as source_name, s.last_listing ->> 'source' as label, s.source_ref, s.url, s.first_seen_at, s.last_seen_at from tender_sightings s join sources so on so.id = s.source_id where s.tender_id = $1 order by s.first_seen_at`, [id]),
    t.latest_assessment_id ? one(c, 'select * from assessments where id = $1', [t.latest_assessment_id]) : null,
    q(c, `select f.id, f.field, f.value, f.display, f.page, f.quote, f.confidence, f.method, f.certainty, f.source_rank, f.flags, f.needs_reconfirmation,
            f.correction_reason, f.created_at, f.document_id, d.file_name, cu.name as corrected_by_name,
            (select json_agg(json_build_object('display', o.display, 'page', o.page, 'quote', o.quote, 'method', o.method, 'fileName', od.file_name, 'documentId', o.document_id) order by o.created_at desc)
               from facts o left join documents od on od.id = o.document_id where o.tender_id = f.tender_id and o.field = f.field and o.superseded_by = f.id) as earlier
          from facts f left join documents d on d.id = f.document_id left join users cu on cu.id = f.corrected_by
         where f.tender_id = $1 and f.superseded_by is null order by f.field`, [id]),
    q(c, `select d.id, d.kind, d.file_name, d.url, d.size_bytes, d.pages, d.mime, d.format, d.notes, d.parent_document_id, d.read_status, d.error, d.created_at, d.read_at,
             (select count(*)::int from document_pages p where p.document_id = d.id and p.method = 'ocr') as ocr_pages,
             (select round(avg(p.confidence)::numeric, 2)::float from document_pages p where p.document_id = d.id and p.method = 'ocr') as ocr_confidence
           from documents d where d.tender_id = $1 order by d.created_at`, [id]),
    q(c, `select ci.*, u.name as assignee_name from checklist_items ci left join users u on u.id = ci.assignee_id where ci.tender_id = $1 order by ci.origin = 'standing', ci.sort, ci.created_at`, [id]),
    q(c, `select cm.id, cm.body, cm.created_at, u.name as user_name, u.id as user_id from comments cm join users u on u.id = cm.user_id where cm.tender_id = $1 order by cm.created_at`, [id]),
    q(c, `select v.version, v.changes, v.seen_at, v.reason, u.name as actor_name from tender_versions v left join users u on u.id = v.actor_id where v.tender_id = $1 order by v.version desc`, [id]),
    q(c, `select d.from_status, d.to_status, d.reason, d.channel, d.created_at, u.name as user_name from decisions d left join users u on u.id = d.user_id where d.tender_id = $1 order by d.created_at desc`, [id]),
    q(c, `select id, type, due_at, state, audience from reminders where tender_id = $1 and state = 'pending' order by due_at`, [id]),
    q(c, `select id, kind, detail, created_at from review_items where tender_id = $1 and state = 'open'`, [id]),
    q(c, `select u.id, u.name, f.reason from tender_followers f join users u on u.id = f.user_id where f.tender_id = $1`, [id]),
    q(c, `select id, tender_number, title, relation, team_status from tenders where (id = $2 or parent_tender_id = $1) and id <> $1`, [id, t.parent_tender_id]),
    q(c, `select m.type, m.channel, m.state, m.created_at, u.name as recipient from messages m left join users u on u.id = m.recipient_id where m.tender_id = $1 order by m.created_at desc limit 30`, [id]),
    q(c, `select fb.relevant, fb.reason, fb.created_at, u.name as user_name from feedback fb left join users u on u.id = fb.user_id where fb.tender_id = $1 order by fb.created_at desc`, [id]),
    // Both directions of a join: tenders merged into this one, and the one this was merged into.
    q(c, `select id, tender_number, title, buyer, team_status, 'merged_here' as direction from tenders where flags ->> 'mergedInto' = $1
          union all
          select o.id, o.tender_number, o.title, o.buyer, o.team_status, 'merged_into' from tenders o where o.id::text = (select flags ->> 'mergedInto' from tenders where id::text = $1)`, [id]),
  ]);
  const openRequired = (checklist as { required: boolean; state: string }[]).filter((x) => x.required && x.state === 'todo').length;
  const actions = availableActions({
    from: t.team_status, actor: { role: user.role as Role }, channel: 'dashboard', assigneeId: t.assignee_id, openRequiredItems: openRequired,
    closingAt: t.closing_at, portalStatus: t.portal_status as never, now: new Date(),
  });
  return { tender: t, sightings, assessment, facts, documents, checklist, comments, versions, decisions, reminders, reviews, followers, related, messages, feedback, joined, actions };
}

// ---------- home ----------

export async function homeSummary(user: SessionUser) {
  const c = db();
  const today = startOfISTDay(new Date());
  const ist = new Date(Date.now() + 5.5 * 3_600_000);
  const monthStart = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 5.5 * 3_600_000);
  const live = `t.pipeline_stage <> 'rejected' and not t.is_reverse_auction and (t.flags ->> 'mergedInto') is null`;
  const counts = (await one<Record<string, number>>(
    c,
    `select
       count(*) filter (where ${live} and t.first_seen_at >= $1)::int as new_today,
       count(*) filter (where ${live} and t.team_status in ('new','reviewing') and t.alert_level in ('instant','closing_soon','digest') and t.closing_at > now())::int as waiting,
       count(*) filter (where ${live} and t.team_status in ('interested','preparing','ready_for_approval','approved') and t.closing_at > now())::int as preparing,
       count(*) filter (where ${live} and t.closing_at > now() and t.closing_at <= now() + interval '3 days' and t.team_status not in ('skipped','missed','submitted','won','lost') and t.portal_status not in ('cancelled','closed'))::int as closing_3d,
       count(*) filter (where t.submitted_at >= $2)::int as submitted_month,
       count(*) filter (where t.team_status = 'ready_for_approval')::int as awaiting_approval
     from tenders t`,
    [today, monthStart],
  ))!;
  const needsAction = await q(
    c,
    `select t.id, t.tender_number, t.title, t.buyer, t.score, t.alert_level, t.eligibility, t.team_status, t.closing_at, t.closing_time_stated, t.value_paise, t.work_type,
            u.name as assignee_name,
            case when t.team_status = 'ready_for_approval' then 'Waiting for approval'
                 when t.team_status in ('new','reviewing') then 'Needs a decision'
                 when t.team_status = 'interested' and t.assignee_id is null then 'Needs an assignee'
                 else 'In preparation' end as why
       from tenders t left join users u on u.id = t.assignee_id
      where ${live} and t.closing_at > now() and t.portal_status not in ('cancelled','closed')
        and ((t.team_status in ('new','reviewing') and t.alert_level in ('instant','closing_soon','digest')) or t.team_status in ('interested','preparing','ready_for_approval','approved'))
      order by t.closing_at asc limit 8`,
  );
  const reviewQueue = (await one<{ n: number; oldest: Date | null }>(c, `select count(*)::int as n, min(created_at) as oldest from review_items where state = 'open'`))!;
  const mine = (await one<{ n: number }>(c, `select count(*)::int as n from tenders where assignee_id = $1 and team_status in ('interested','preparing','ready_for_approval','approved') and closing_at > now()`, [user.id]))!.n;
  const recent = await q(c, `select t.id, t.title, t.score, t.alert_level, t.first_seen_at, t.work_type, t.pipeline_stage from tenders t where ${live} order by t.first_seen_at desc limit 6`);
  return { counts: { ...counts, mine }, needsAction, reviewQueue, recent, sources: await sourceHealth() };
}

/** An empty list must never look the same as a broken source (PRD §10). */
export async function sourceHealth() {
  const rows = await q<{ id: string; name: string; type: string; status: string; paused_reason: string | null; last_success_at: Date | null; last_failure_at: Date | null; last_error: string | null; consecutive_failures: number; last_new_tender_at: Date | null; next_run_at: Date | null; policy_review: Record<string, unknown> | null; check_intervals: Record<string, number> }>(
    db(),
    `select id, name, type, status, paused_reason, last_success_at, last_failure_at, last_error, consecutive_failures, last_new_tender_at, next_run_at, policy_review, check_intervals from sources order by type = 'portal' desc, name`,
  );
  return rows.map((s) => {
    const stale = s.status === 'active' && (!s.last_success_at || Date.now() - s.last_success_at.getTime() > 30 * 60_000);
    const failing = s.status === 'paused' || (s.status === 'active' && (s.consecutive_failures > 0 || stale));
    return { ...s, health: s.status === 'disabled' ? 'off' : failing ? 'failing' : 'ok', stale };
  });
}

export const DAY_MS = DAY;
