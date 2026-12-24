import { db, q, tx } from '@tf/db';
import { reviewFeedback, type FeedbackItem, type FeedbackReview } from '@tf/domain';
import { svc } from './infra';
import { notifyAdmins } from './notify';
import { DomainError } from './workflow';

/**
 * Reports (PRD §14 phase 3) and the weekly feedback review (PRD §7). Everything here is computed from
 * stored records on request; nothing is cached or estimated.
 */

/** Feedback from the last `days` days, each judged against the assessment it was given on. */
export async function feedbackReview(days = 7): Promise<FeedbackReview & { days: number }> {
  const rows = await q<{
    tender_id: string; title: string; relevant: boolean; reason: string | null; corrected_work_type: string | null;
    status: string | null; work_type: string | null; method: string | null; alert_level: string | null; title_rule: FeedbackItem['titleRule'];
  }>(
    db(),
    `select f.tender_id, t.title, f.relevant, f.reason, f.corrected_work_type,
            a.work_type_status as status, a.work_type, a.classification->'judgement'->>'method' as method, a.alert_level,
            tr.value as title_rule
       from feedback f
       join tenders t on t.id = f.tender_id
       left join assessments a on a.id = coalesce(f.assessment_id, t.latest_assessment_id)
       left join facts tr on tr.tender_id = f.tender_id and tr.field = 'title_rule' and tr.superseded_by is null
      where f.created_at >= now() - make_interval(days => $1)
      order by f.created_at desc, f.id desc`,
    [days],
  );
  const items: FeedbackItem[] = rows
    .filter((r) => r.status) // feedback given before any assessment says nothing about the rules
    .map((r) => ({
      tenderId: r.tender_id, title: r.title, relevant: r.relevant, reason: r.reason, correctedWorkType: r.corrected_work_type,
      decision: { status: r.status as 'score' | 'reject' | 'review', workType: r.work_type ?? 'unsure', method: r.method ?? 'unknown', alertLevel: r.alert_level },
      titleRule: r.title_rule && typeof r.title_rule === 'object' ? { rule: r.title_rule.rule ?? '', softwareTerms: r.title_rule.softwareTerms ?? [], nonSoftwareTerms: r.title_rule.nonSoftwareTerms ?? [] } : null,
    }));
  return { ...reviewFeedback(items), days };
}

export interface SourceReport {
  sourceId: string; name: string; status: string; listings: number; software: number; surfaced: number; interested: number; submitted: number; won: number;
}

/** Which sources produce useful tenders (PRD §14 phase 3: "switch off the rest"). Counted by first sighting in the period. */
export async function sourcesReport(days = 30): Promise<SourceReport[]> {
  return q<SourceReport>(
    db(),
    `with firsts as (
       select distinct on (s.tender_id) s.tender_id, s.source_id from tender_sightings s order by s.tender_id, s.first_seen_at
     ), manual as (
       select t.id as tender_id, 'manual' as source_id from tenders t where not exists (select 1 from tender_sightings s where s.tender_id = t.id)
     ), origin as (select * from firsts union all select * from manual)
     select src.id as "sourceId", src.name, src.status,
            count(t.id)::int as listings,
            count(t.id) filter (where t.pipeline_stage = 'assessed' and t.work_type not in ('hardware','resale','other_services'))::int as software,
            count(t.id) filter (where t.alert_level in ('instant','closing_soon','digest'))::int as surfaced,
            count(t.id) filter (where t.team_status in ('interested','preparing','ready_for_approval','approved','submitted','won','lost'))::int as interested,
            count(t.id) filter (where t.team_status in ('submitted','won','lost'))::int as submitted,
            count(t.id) filter (where t.team_status = 'won')::int as won
       from sources src
       left join origin o on o.source_id = src.id
       left join tenders t on t.id = o.tender_id and t.first_seen_at >= now() - make_interval(days => $1) and not (t.flags ? 'mergedInto') and not t.is_reverse_auction
      group by src.id, src.name, src.status
      order by listings desc, src.name`,
    [days],
  );
}

/** Why tenders were skipped, from the decision log (the reason given at the moment of skipping). */
export async function skipReasonsReport(days = 30) {
  return q<{ reason: string; count: number }>(
    db(),
    `select coalesce(nullif(split_part(d.reason, ':', 1), ''), 'No reason given') as reason, count(*)::int as count
       from decisions d
      where d.to_status = 'skipped' and d.created_at >= now() - make_interval(days => $1)
      group by 1 order by 2 desc, 1`,
    [days],
  );
}

/** Where the team's tenders ended up. Win rate counts only decided bids. */
export async function resultsReport(days = 90) {
  const rows = await q<{ status: string; count: number }>(
    db(),
    `select team_status as status, count(*)::int as count from tenders
      where first_seen_at >= now() - make_interval(days => $1) and not (flags ? 'mergedInto') and not is_reverse_auction
      group by 1`,
    [days],
  );
  const by = Object.fromEntries(rows.map((r) => [r.status, r.count])) as Record<string, number>;
  const won = by.won ?? 0;
  const lost = by.lost ?? 0;
  return { byStatus: by, won, lost, submitted: (by.submitted ?? 0) + won + lost, winRate: won + lost ? won / (won + lost) : null };
}

/** Accuracy over time, by IST week: instant alerts, their feedback, precision, and review queue intake. */
export async function accuracyReport(weeks = 8) {
  return q<{ week: string; alerts: number; withFeedback: number; relevant: number; precision: number | null; reviewItems: number; missedAdded: number }>(
    db(),
    `with weeks as (
       -- From the first week with any tender (at most $1 weeks back), so a new system shows no empty history.
       select generate_series(greatest(date_trunc('week', now() at time zone 'Asia/Kolkata') - make_interval(weeks => $1 - 1),
                                       coalesce((select date_trunc('week', min(first_seen_at) at time zone 'Asia/Kolkata') from tenders), date_trunc('week', now() at time zone 'Asia/Kolkata'))),
                              date_trunc('week', now() at time zone 'Asia/Kolkata'), interval '1 week') as wk
     ), alerted as (
       -- Tenders that reached the instant level, by the week first seen. A quiet first import or
       -- catch-up sends a summary instead of messages (EC-09, EC-10), so messages would undercount.
       select t.id as tender_id, date_trunc('week', t.first_seen_at at time zone 'Asia/Kolkata') as wk
         from tenders t where t.alert_level in ('instant','closing_soon') and not (t.flags ? 'mergedInto')
     ), fb as (
       select distinct on (f.tender_id) f.tender_id, f.relevant from feedback f order by f.tender_id, f.created_at desc, f.id desc
     )
     select to_char(w.wk, 'YYYY-MM-DD') as week,
            count(a.tender_id)::int as alerts,
            count(fb.tender_id)::int as "withFeedback",
            count(fb.tender_id) filter (where fb.relevant)::int as relevant,
            case when count(fb.tender_id) > 0 then round(count(fb.tender_id) filter (where fb.relevant)::numeric / count(fb.tender_id), 3)::float end as precision,
            (select count(*)::int from review_items r where date_trunc('week', r.created_at at time zone 'Asia/Kolkata') = w.wk) as "reviewItems",
            (select count(*)::int from tenders t where not exists (select 1 from tender_sightings s where s.tender_id = t.id) and date_trunc('week', t.first_seen_at at time zone 'Asia/Kolkata') = w.wk) as "missedAdded"
       from weeks w
       left join alerted a on a.wk = w.wk
       left join fb on fb.tender_id = a.tender_id
      group by w.wk order by w.wk`,
    [weeks],
  );
}

/** Monday 9 AM IST: the feedback review in one message to each admin, with a link to the full report. */
export async function sendWeeklyFeedbackReview() {
  const r = await feedbackReview(7);
  const pct = (x: number | null) => (x === null ? 'no feedback yet' : `${Math.round(x * 100)}%`);
  const top = r.causes.slice(0, 3).map((c) => `• ${c.label}: ${c.wrong} wrong${c.right ? `, ${c.right} right` : ''}`);
  const week = new Date().toISOString().slice(0, 10);
  const text = [
    '*Weekly feedback review*',
    `${r.counts.total} tenders got feedback this week.`,
    `Instant alerts marked relevant: ${pct(r.instantPrecision)} (target 80%).`,
    `False alerts: ${r.counts.false_alert} · Relevant tenders rejected: ${r.counts.missed}`,
    ...(top.length ? ['Rules and terms behind wrong results:', ...top] : ['No wrong results were reported.']),
    'Rule changes are made by a person and tested on the labelled set first.',
    `${svc().webUrl}/reports?tab=feedback`,
  ].join('\n');
  await tx((c) => notifyAdmins(c, { tenderId: null, type: 'feedback_review', version: 0, slot: week, text }));
  return r;
}

// ---------- targets and monitoring (PRD §1, §12) ----------

export interface DelayStat { n: number; p95Seconds: number | null; withinTarget: number | null; targetMinutes: number; }

export interface TargetsReport {
  discovery: DelayStat & { note: string };
  alert: DelayStat & { heldForQuietHours: number };
  precision: { alerts: number; marked: number; relevant: number; share: number | null };
  recall: { sampleId: number | null; closedAt: string | null; labelledRelevant: number; caught: number; share: number | null; open: { id: number; labelled: number; total: number } | null };
  closingDates: { correctedByPerson: number; openConflicts: number; remindersOnOutdatedVersion: number };
  silentFailures: { sourcesFailingWithoutAlarm: string[]; alarmsRaised: number };
  operations: {
    runFailures24h: number; possibleGaps7d: number; oldestQueuedJobSeconds: number | null; queuedJobs: number;
    reviewQueueOpen: number; oldestReviewItemHours: number | null; aiCostTodayPaise: number; aiCost7dPaise: number; messageFailures24h: number;
  };
}

const share = (part: number, whole: number) => (whole ? part / whole : null);

/**
 * The PRD's targets, measured the way §1 says they are measured, plus the §12 monitoring list.
 * Discovery and alert delays count only tenders found by a normal check: a first import or a catch-up
 * finds tenders published before the system was looking (flags.foundInImport), so their delay says nothing about the checks.
 */
export async function targetsReport(days = 7): Promise<TargetsReport> {
  const pool = db();
  const since = `now() - ($1 || ' days')::interval`;
  // GeM: start time to first seen, relevant (software) bids only. GeM's own search can lag up to 15
  // minutes behind the start time; that is outside our control, so the 10-minute target allows for it.
  const disc = (await q<{ n: number; p95: number | null; within_share: number | null }>(pool,
    `select count(*)::int n,
            percentile_cont(0.95) within group (order by extract(epoch from t.first_seen_at - t.start_at)) p95,
            avg((t.first_seen_at - t.start_at <= interval '25 minutes')::int)::float within_share
       from tenders t
      where exists (select 1 from tender_sightings s where s.tender_id = t.id and s.source_id = 'gem')
        and t.first_seen_at > ${since} and t.flags->>'foundInImport' is null and not t.is_reverse_auction
        and t.start_at is not null and t.start_at <= t.first_seen_at
        and t.work_type in ('custom_build','support','testing_integration','staffing','mixed')`, [days]))[0]!;
  // First seen to the first WhatsApp alert the provider accepted. Alerts held for quiet hours are counted apart.
  const alerts = await q<{ delay: number; held: boolean }>(pool,
    `select extract(epoch from min(m.sent_at) - t.first_seen_at)::float delay, bool_or(m.not_before > m.created_at + interval '1 minute') held
       from tenders t join messages m on m.tender_id = t.id and m.type = 'new_tender' and m.channel = 'whatsapp' and m.sent_at is not null
      where t.first_seen_at > ${since} and t.flags->>'foundInImport' is null group by t.id`, [days]);
  const timely = alerts.filter((a) => !a.held).map((a) => a.delay).sort((a, b) => a - b);
  const p95 = (xs: number[]) => (xs.length ? xs[Math.min(xs.length - 1, Math.ceil(xs.length * 0.95) - 1)]! : null);

  const prec = (await q<{ alerts: number; marked: number; relevant: number }>(pool,
    `select count(*)::int alerts, count(f.relevant)::int marked, count(*) filter (where f.relevant)::int relevant
       from tenders t left join lateral (select relevant from feedback where tender_id = t.id order by created_at desc limit 1) f on true
      where t.alert_level = 'instant' and t.first_seen_at > now() - interval '30 days'`))[0]!;

  const closed = (await q<{ id: number; closed_at: Date; relevant: number; caught: number }>(pool,
    `select s.id, s.closed_at, count(*) filter (where i.label)::int relevant, count(*) filter (where i.label and i.system_verdict <> 'rejected')::int caught
       from recall_samples s join recall_sample_items i on i.sample_id = s.id where s.closed_at is not null group by s.id order by s.closed_at desc limit 1`))[0];
  const open = (await q<{ id: number; labelled: number; total: number }>(pool,
    `select s.id, count(i.label)::int labelled, count(*)::int total from recall_samples s join recall_sample_items i on i.sample_id = s.id
      where s.closed_at is null group by s.id order by s.id desc limit 1`))[0] ?? null;

  const dates = (await q<{ corrected: number; conflicts: number; outdated: number }>(pool,
    `select (select count(*)::int from facts where field = 'closing_at' and method = 'person' and created_at > now() - interval '30 days') corrected,
            (select count(*)::int from tenders where closing_conflict and closing_at > now()) conflicts,
            -- A reminder must be checked against the current date just before sending (PRD §9): none may go out for an older version.
            (select count(*)::int from reminders r join tender_versions v on v.tender_id = r.tender_id and v.version > r.tender_version
              where r.state = 'sent' and r.handled_at > v.seen_at and v.changes::text like '%closing_at%') outdated`))[0]!;

  // Zero silent failures: an active source with no success for 30 minutes (or two of its own intervals) must have raised an alarm.
  const silent = await q<{ name: string }>(pool,
    `select s.name from sources s
      where s.status = 'active' and s.type = 'portal' and s.last_success_at is not null
        and s.last_success_at < now() - greatest(interval '30 minutes', (coalesce((s.check_intervals->>'fast')::int, 5) * 2 || ' minutes')::interval)
        and not exists (select 1 from messages m where m.type in ('source_failure') and m.created_at > s.last_success_at and m.body::text like '%' || s.name || '%')`);
  const alarms = (await q<{ n: number }>(pool, `select count(distinct created_at)::int n from messages where type = 'source_failure' and created_at > ${since}`, [days]))[0]!.n;

  const ops = (await q<TargetsReport['operations']>(pool,
    `select (select count(*)::int from source_runs where status = 'failed' and started_at > now() - interval '24 hours') "runFailures24h",
            (select count(*)::int from source_runs where possible_gap and started_at > now() - interval '7 days') "possibleGaps7d",
            (select extract(epoch from now() - min(created_on))::int from pgboss.job where state in ('created','retry') and start_after <= now()) "oldestQueuedJobSeconds",
            (select count(*)::int from pgboss.job where state in ('created','retry') and start_after <= now()) "queuedJobs",
            (select count(*)::int from review_items where state = 'open') "reviewQueueOpen",
            (select round(extract(epoch from now() - min(created_at)) / 3600, 1)::float from review_items where state = 'open') "oldestReviewItemHours",
            (select coalesce(sum(cost_paise), 0)::int from ai_calls where created_at > date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata') "aiCostTodayPaise",
            (select coalesce(sum(cost_paise), 0)::int from ai_calls where created_at > now() - interval '7 days') "aiCost7dPaise",
            (select count(*)::int from messages where state in ('failed','uncertain') and created_at > now() - interval '24 hours') "messageFailures24h"`))[0]!;

  return {
    discovery: { n: disc.n, p95Seconds: disc.p95 === null ? null : Math.round(disc.p95), withinTarget: disc.within_share, targetMinutes: 10, note: 'From the GeM start time, allowing GeM’s own search delay of up to 15 minutes' },
    alert: { n: timely.length, p95Seconds: p95(timely) === null ? null : Math.round(p95(timely)!), withinTarget: share(timely.filter((d) => d <= 300).length, timely.length), targetMinutes: 5, heldForQuietHours: alerts.length - timely.length },
    precision: { ...prec, share: share(prec.relevant, prec.marked) },
    recall: {
      sampleId: closed?.id ?? null, closedAt: closed?.closed_at.toISOString() ?? null, labelledRelevant: closed?.relevant ?? 0, caught: closed?.caught ?? 0,
      share: closed ? share(closed.caught, closed.relevant) : null, open,
    },
    closingDates: { correctedByPerson: dates.corrected, openConflicts: dates.conflicts, remindersOnOutdatedVersion: dates.outdated },
    silentFailures: { sourcesFailingWithoutAlarm: silent.map((s) => s.name), alarmsRaised: alarms },
    operations: ops,
  };
}

// ---------- weekly recall sample (PRD §1, §13) ----------

/**
 * Draws up to `size` raw listings first seen in the last 7 days, at random, and records what the system
 * decided for each. The labeller never sees that decision until the sample closes, so the label is blind.
 * The review queue counts as found (PRD §13).
 */
export async function createRecallSample(userId: string, size = 200) {
  return tx(async (c) => {
    const open = await q<{ id: number }>(c, 'select id from recall_samples where closed_at is null');
    if (open.length) throw new DomainError('SAMPLE_OPEN', 'A sample is already open. Finish labelling it first.', 409);
    const s = (await q<{ id: number }>(c, `insert into recall_samples (created_by, period_from, period_to) values ($1, now() - interval '7 days', now()) returning id`, [userId]))[0]!;
    await c.query(
      `insert into recall_sample_items (sample_id, tender_id, position, system_verdict)
       select $1, t.id, row_number() over (), case
           when t.work_type in ('custom_build','support','testing_integration','staffing','mixed') then 'software'
           when t.work_type = 'unsure' or t.work_type is null or exists (select 1 from review_items r where r.tender_id = t.id and r.kind = 'unsure_work_type' and r.state = 'open') then 'review'
           else 'rejected' end
         from (select * from tenders where first_seen_at > now() - interval '7 days' and not is_reverse_auction and flags->>'mergedInto' is null order by random() limit $2) t`,
      [s.id, size],
    );
    const n = (await q<{ n: number }>(c, 'select count(*)::int n from recall_sample_items where sample_id = $1', [s.id]))[0]!.n;
    if (!n) throw new DomainError('NOTHING_TO_SAMPLE', 'No listings were first seen in the last 7 days.', 422);
    return s.id;
  });
}

export async function getRecallSample(id?: number) {
  const pool = db();
  const s = (await q<{ id: number; created_at: Date; closed_at: Date | null; created_by_name: string }>(pool,
    `select s.id, s.created_at, s.closed_at, u.name created_by_name from recall_samples s join users u on u.id = s.created_by ${id ? 'where s.id = $1' : ''} order by s.id desc limit 1`, id ? [id] : []))[0];
  if (!s) return null;
  const items = await q<{ tender_id: string; position: number; title: string; buyer: string; source: string; label: boolean | null; system_verdict: string }>(pool,
    `select i.tender_id, i.position, t.title, t.buyer, (select src.name from tender_sightings ts join sources src on src.id = ts.source_id where ts.tender_id = t.id order by ts.first_seen_at limit 1) source,
            i.label, i.system_verdict
       from recall_sample_items i join tenders t on t.id = i.tender_id where i.sample_id = $1 order by i.position`, [s.id]);
  // Blind labelling: what the system decided stays hidden until the sample is closed.
  return { ...s, items: items.map((i) => (s.closed_at ? i : { ...i, system_verdict: null })) };
}

export async function labelRecallItem(sampleId: number, tenderId: string, label: boolean, userId: string) {
  const r = await db().query(
    `update recall_sample_items i set label = $3, labelled_by = $4, labelled_at = now()
      from recall_samples s where s.id = i.sample_id and s.closed_at is null and i.sample_id = $1 and i.tender_id = $2`,
    [sampleId, tenderId, label, userId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function closeRecallSample(sampleId: number, userId: string) {
  return tx(async (c) => {
    const left = (await q<{ n: number }>(c, 'select count(*)::int n from recall_sample_items where sample_id = $1 and label is null', [sampleId]))[0]!.n;
    if (left) throw new DomainError('SAMPLE_INCOMPLETE', `${left} listings are not labelled yet.`, 422);
    const r = await c.query('update recall_samples set closed_at = now(), closed_by = $2 where id = $1 and closed_at is null', [sampleId, userId]);
    return (r.rowCount ?? 0) > 0;
  });
}
