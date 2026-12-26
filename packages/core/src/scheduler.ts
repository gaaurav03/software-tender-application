import { db, one, q, tx } from '@tf/db';
import { addWorkingHours, DEFAULT_WORKING_HOURS, formatIST, isWithinWorkingHours, type WorkType } from '@tf/domain';
import { composeDigest } from '@tf/messaging';
import { applyTenderChanges } from './changes';
import { aiSpentTodayPaise, currentRules, enqueue, getSettings, JOBS, svc, tenderUrl } from './infra';
import { activeUsers, notifyAdmins, queueMessage, type UserRow } from './notify';
import { markClosed, processDueReminders } from './workflow';

/** Every minute: reminders, closing, watchdog, paused-source retests, burst summaries, review queue age, heartbeat. */
export async function tick() {
  const c = db();
  await c.query(`insert into settings (key, value) values ('heartbeat', jsonb_build_object('worker', now())) on conflict (key) do update set value = jsonb_build_object('worker', now()), updated_at = now()`);
  await processDueReminders();
  await markClosed();
  await releaseHeld();
  await watchdog();
  await retestPausedSources();
  await reviewQueueAge();
  await flushBurstSummaries();
  await aiSpendWatch();
}

/** Daily AI spending cap: warn the admin at 80%, and say so at 100% when AI reading pauses (PRD §8). */
export async function aiSpendWatch() {
  const s = await getSettings();
  if (s.ai.dailyCapPaise <= 0) return;
  const spent = await aiSpentTodayPaise();
  const pct = (spent / s.ai.dailyCapPaise) * 100;
  if (pct < s.ai.warnPercent) return;
  const day = formatIST(new Date()).slice(0, 11);
  const rupees = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  const atCap = pct >= 100;
  await tx((t) => notifyAdmins(t, {
    tenderId: null, type: 'ai_budget', version: 0, slot: `${atCap ? 'cap' : 'warn'}:${day}`,
    text: atCap
      ? `*AI spending cap reached*\n${rupees(spent)} of ${rupees(s.ai.dailyCapPaise)} today. AI reading is paused until midnight IST. Collection continues with title rules, code-read fields and basic alerts.\n${svc().webUrl}/settings`
      : `*AI spending at ${Math.floor(pct)}% of today's cap*\n${rupees(spent)} of ${rupees(s.ai.dailyCapPaise)}. At 100% AI reading pauses and collection continues on rules.\n${svc().webUrl}/settings`,
  }));
}

/** Held messages whose quiet hours are over move back to the queue. */
async function releaseHeld() {
  const rows = await q<{ id: string }>(db(), `update messages set state = 'queued' where state = 'held' and type <> 'summary_item' and not_before <= now() returning id`);
  for (const r of rows) await enqueue(null, JOBS.messageSend, { messageId: r.id }, { singletonKey: `send:${r.id}` });
}

/** No new tender from GeM for 60 minutes between 10 AM and 6 PM on a working day is treated as a failure. */
async function watchdog() {
  const s = await getSettings();
  const now = new Date();
  if (!isWithinWorkingHours(now, { ...DEFAULT_WORKING_HOURS, endHour: 18 })) return;
  const quiet = await q<{ id: string; name: string; last_new_tender_at: Date | null }>(
    db(),
    `select id, name, last_new_tender_at from sources where status = 'active' and id = 'gem' and last_success_at is not null
       and coalesce(last_new_tender_at, created_at) < now() - ($1 || ' minutes')::interval`,
    [s.health.noNewTenderMinutes],
  );
  for (const src of quiet) {
    const day = now.toISOString().slice(0, 10);
    const already = await one(db(), `select 1 from source_runs where source_id = $1 and check_type = 'watchdog' and started_at::date = $2::date`, [src.id, day]);
    if (already) continue;
    const msg = `No new tender from ${src.name} for ${s.health.noNewTenderMinutes} minutes during working hours (last new: ${src.last_new_tender_at ? formatIST(src.last_new_tender_at) : 'never'})`;
    await tx(async (t) => {
      await t.query(`insert into source_runs (source_id, check_type, status, ended_at, error) values ($1,'watchdog','failed',now(),$2)`, [src.id, msg]);
      await t.query(`update sources set last_error = $2, last_failure_at = now() where id = $1`, [src.id, msg]);
      await notifyAdmins(t, { tenderId: null, type: 'source_failure', version: 0, slot: `watchdog:${day}`, text: `*Possible silent failure*\n${msg}\n${svc().webUrl}/sources` });
    });
  }
}

/** After five failed runs in a row the connector is paused and tested once every 15 minutes. */
async function retestPausedSources() {
  const due = await q<{ id: string }>(db(), `select id from sources where status = 'paused' and paused_reason like 'Auto:%' and coalesce(last_failure_at, now() - interval '1 hour') < now() - interval '15 minutes'`);
  for (const s of due) await enqueue(null, JOBS.sourceCheck, { sourceId: s.id, checkType: 'manual' }, { singletonKey: `retest:${s.id}` });
}

/** Alert the admin if a review item waits more than 4 working hours. */
async function reviewQueueAge() {
  const s = await getSettings();
  const items = await q<{ id: string; tender_id: string; created_at: Date; title: string }>(
    db(), `select r.id, r.tender_id, r.created_at, t.title from review_items r join tenders t on t.id = r.tender_id where r.state = 'open' and r.created_at < now() - interval '1 hour' limit 50`,
  );
  const old = items.filter((i) => addWorkingHours(i.created_at, s.alerts.reviewQueueAlertHours).getTime() < Date.now());
  if (!old.length) return;
  await tx((t) => notifyAdmins(t, {
    tenderId: null, type: 'review_queue_age', version: 0, slot: new Date().toISOString().slice(0, 10),
    text: `*${old.length} review item(s) waiting more than ${s.alerts.reviewQueueAlertHours} working hours*\n${old.slice(0, 5).map((i) => `• ${i.title}`).join('\n')}\n${svc().webUrl}/review`,
  }));
}

/** EC-49: tenders over the hourly individual-alert limit are sent as one summary per person. */
async function flushBurstSummaries() {
  const held = await q<{ id: string; recipient_id: string; tender_id: string; body: { text: string } }>(db(), `select id, recipient_id, tender_id, body from messages where type = 'summary_item' and state = 'held' and created_at < now() - interval '2 minutes'`);
  if (!held.length) return;
  const byUser = new Map<string, typeof held>();
  for (const h of held) byUser.set(h.recipient_id, [...(byUser.get(h.recipient_id) ?? []), h]);
  await tx(async (t) => {
    for (const [userId, items] of byUser) {
      const u = (await one<UserRow>(t, 'select * from users where id = $1', [userId]))!;
      await queueMessage(t, { recipient: u, tenderId: null, type: 'summary', version: 0, slot: items.map((i) => i.id).sort()[0], text: `*${items.length} more good tenders found*\n${items.slice(0, 20).map((i, n) => `${n + 1}. ${i.body.text}\n   ${tenderUrl(i.tender_id)}`).join('\n')}` });
      await t.query(`update messages set state = 'cancelled', error = 'included in summary' where id = any($1)`, [items.map((i) => i.id)]);
    }
  });
}

/** The 9 AM and 5 PM digest: scores 50–69, tenders failing eligibility (never hidden), and quiet imports. */
export async function sendDigest(slot: 'morning' | 'evening' | 'manual' = 'manual') {
  const items = await q<{ id: string; title: string; score: number | null; closing_at: Date | null; eligibility: string | null; work_type: WorkType | null }>(
    db(),
    `select id, title, score, closing_at, eligibility, work_type from tenders
      where closing_at > now() and team_status in ('new','reviewing') and not coalesce((flags->>'digested')::boolean, false)
        and (alert_level = 'digest' or (quiet_import and alert_level in ('instant','closing_soon')))
      order by score desc nulls last limit 50`,
  );
  if (!items.length) return 0;
  const label = { morning: '9:00 AM', evening: '5:00 PM', manual: formatIST(new Date()) }[slot];
  const eligLabel = (e: string | null) => (e === 'fail' ? 'Appears not eligible' : e === 'unknown' ? 'Needs checking' : e === 'pass_relaxation' ? 'Eligible via relaxation' : e === 'pass' ? 'Appears eligible' : null);
  const text = composeDigest(items.map((i) => ({ title: i.title, score: i.score, closingAt: i.closing_at, eligibility: eligLabel(i.eligibility), url: tenderUrl(i.id), workType: i.work_type })), label);
  await tx(async (t) => {
    for (const u of (await activeUsers(t)).filter((x) => x.alert_prefs.digest !== false)) {
      await queueMessage(t, { recipient: u, tenderId: null, type: 'digest', version: 0, slot: `${new Date().toISOString().slice(0, 10)}:${slot}:${items.length}`, text });
    }
    await t.query(`update tenders set flags = flags || '{"digested": true}' where id = any($1)`, [items.map((i) => i.id)]);
  });
  return items.length;
}

/** Followed tenders are rechecked every 30 minutes, every 10 in the last 48 hours before closing. */
export async function recheckFollowed() {
  const s = await getSettings();
  const due = await q<{ id: string; source_id: string; source_ref: string; closing_at: Date }>(
    db(),
    `select t.id, s.source_id, s.source_ref, t.closing_at from tenders t join tender_sightings s on s.tender_id = t.id
      where t.team_status in ('interested','preparing','ready_for_approval','approved','submitted') and t.closing_at > now() - interval '1 day'
        and (t.last_checked_at is null
          or (t.closing_at < now() + interval '48 hours' and t.last_checked_at < now() - ($1 || ' minutes')::interval)
          or t.last_checked_at < now() - ($2 || ' minutes')::interval)
      limit 30`,
    [s.schedules.followedFinalMinutes, s.schedules.followedMinutes],
  );
  for (const d of due) {
    const connector = svc().sources[d.source_id];
    if (!connector) continue;
    try {
      const detail = connector.parseDetail(await connector.fetchDetail({ sourceRef: d.source_ref, url: null }));
      await tx(async (t) => {
        const patch: Record<string, unknown> = {};
        if (detail.closingAt && detail.closingAt.getTime() !== d.closing_at.getTime()) patch.closing_at = detail.closingAt;
        if (detail.portalStatus !== 'unknown') patch.portal_status = detail.portalStatus;
        await applyTenderChanges(t, d.id, patch, 'followed_recheck');
        await t.query('update tenders set last_checked_at = now() where id = $1', [d.id]);
      });
    } catch {
      await db().query('update tenders set last_checked_at = now() where id = $1', [d.id]);
    }
  }
  return due.length;
}

/** Raw pages are deleted after 90 days; documents of skipped tenders after 180 days, keeping their facts and quotes. */
export async function cleanup() {
  const raw = await db().query(`delete from raw_pages where fetched_at < now() - interval '90 days'`);
  const docs = await db().query(`update documents d set storage_key = null, error = 'File deleted after 180 days (facts kept)' from tenders t where t.id = d.tender_id and t.team_status = 'skipped' and t.updated_at < now() - interval '180 days' and d.storage_key is not null`);
  // With FILE_STORE=db the bytes are in file_blobs: drop the ones no document points to any more. A day's
  // grace covers a document that is stored but whose row is not written yet.
  const blobs = await db().query(`delete from file_blobs b where b.key like 'documents/%' and b.created_at < now() - interval '1 day' and not exists (select 1 from documents d where d.storage_key = b.key)`);
  return { rawPages: raw.rowCount, documents: docs.rowCount, blobs: blobs.rowCount };
}

/** Splits the keyword list into small batches so the fast check always goes first (PRD §5). */
export async function queueKeywordBatches() {
  const rules = await currentRules();
  const terms = Object.values(rules.terms.software).flat();
  for (let i = 0; i < terms.length; i += 8) {
    await enqueue(null, JOBS.sourceCheck, { sourceId: 'gem', checkType: 'keyword', keywordBatch: terms.slice(i, i + 8) }, { priority: 0, singletonKey: `kw:${i}:${new Date().toISOString().slice(0, 15)}` });
  }
}

/**
 * Every minute: queue a fast check for each active portal whose own interval has passed. Intervals live in
 * the sources table (GeM and busy NIC feeds 5 minutes, Gujarat 15), never in code. Demo schedules run
 * five times faster. The fast check always goes first: higher priority than keyword batches.
 */
export async function queueDueFastChecks(demo: boolean): Promise<string[]> {
  const rows = await q<{ id: string; minutes: number; last: Date | null }>(
    db(),
    `select s.id, coalesce((s.check_intervals->>'fast')::int, 5) as minutes,
            (select max(r.started_at) from source_runs r where r.source_id = s.id and r.status <> 'skipped' and r.check_type in ('fast','catchup','manual')) as last
       from sources s where s.status = 'active' and s.type = 'portal'`,
  );
  const queued: string[] = [];
  for (const r of rows) {
    if (!svc().sources[r.id]) continue;
    const every = demo ? Math.max(1, Math.round(r.minutes / 5)) : r.minutes;
    // A little slack so a run that started a few seconds late still counts for this slot.
    if (r.last && Date.now() - r.last.getTime() < every * 60_000 - 20_000) continue;
    await enqueue(null, JOBS.sourceCheck, { sourceId: r.id, checkType: 'fast' }, { priority: 10, singletonKey: `check:${r.id}:fast`, singletonSeconds: 50 });
    queued.push(r.id);
  }
  return queued;
}

/** 1:00 AM: reread every active full-list portal (feeds have nothing more to reread). */
export async function queueNightlyChecks() {
  const rows = await q<{ id: string }>(db(), `select id from sources where status = 'active' and type = 'portal'`);
  for (const r of rows) {
    if (svc().sources[r.id]?.listing !== 'paged') continue;
    await enqueue(null, JOBS.sourceCheck, { sourceId: r.id, checkType: 'nightly' }, { priority: 0, singletonKey: `check:${r.id}:nightly`, singletonSeconds: 3600 });
  }
}
