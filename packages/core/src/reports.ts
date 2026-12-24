import { db, q, tx } from '@tf/db';
import { reviewFeedback, type FeedbackItem, type FeedbackReview } from '@tf/domain';
import { svc } from './infra';
import { notifyAdmins } from './notify';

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
