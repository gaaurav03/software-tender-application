import { env } from '@tf/config';
import { closeDb, db, one, q } from '@tf/db';
import { normalizeTenderNumber } from '@tf/domain';
import { extractInSandbox, readGemFields } from '@tf/documents';
import { boss, getSettings, setSetting, stopBoss } from './infra';
import { runSourceCheck } from './ingest';
import { activeUsers, checkMessage, queueMessage, sendMessage } from './notify';
import { recheckFollowed } from './scheduler';

/**
 * Failure drills from PRD §13, run against the fake GeM server.
 *
 *   npm run drill -- captcha       captcha page with status 200: source pauses, admin alerted
 *   npm run drill -- login         unexpected login page: same as captcha
 *   npm run drill -- empty         normal page, zero rows: run fails, no tender closed
 *   npm run drill -- error         5xx from the portal: run fails, counts toward auto-pause
 *   npm run drill -- publish [portal] [n]   publish the next queued bid; portal is gem (default), mahatenders or nprocure
 *   npm run drill -- gap           12 tenders are published on the Maharashtra home page between two checks: the feed
 *                                  records a possible gap, and a software tender pushed off unseen shows why (PRD §4).
 *                                  Changes demo data: npm run demo:reset puts it back.
 *   npm run drill -- corrigendum <bid> [hours]   extend (or, with negative hours, bring forward) a closing date
 *   npm run drill -- cancel <bid>  cancel a bid on the portal
 *   npm run drill -- nightly       cancel a followed bid, then run the 1 AM nightly check (EC-08).
 *                                  Changes demo data: npm run demo:reset puts it back.
 *   npm run drill -- catchup       the server was off for 6 hours while bids were published: one summary,
 *                                  instant alerts only for those closing within 5 days (EC-09).
 *                                  Changes demo data: npm run demo:reset puts it back.
 *   npm run drill -- whatsapp      WhatsApp is unavailable: email goes out, and nothing is sent twice
 *   npm run drill -- documents     a scanned, rotated bid document read with OCR through the sandbox (EC-25)
 *   npm run drill -- reset         put the fake portal back to normal
 *
 * Each drill restores the portal to normal afterwards, but leaves the source paused when the
 * system paused it: resuming is a person's decision, with a written reason.
 */
const GEM = env().GEM_BASE_URL;
const SOURCE = 'gem';

async function control(path: string, body: object = {}) {
  const r = await fetch(`${GEM}/__control/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(`fake GeM ${path}: ${String(json.error ?? r.status)}`);
  return json;
}

async function snapshot() {
  const pool = db();
  const source = await one<{ status: string; paused_reason: string | null; consecutive_failures: number }>(pool, `select status, paused_reason, consecutive_failures from sources where id = $1`, [SOURCE]);
  const openCount = await one<{ n: number }>(pool, `select count(*)::int n from tenders where portal_status in ('open','upcoming')`);
  const lastRun = await one<{ status: string; error: string | null; rows: number; new_count: number }>(pool, `select status, error, rows, new_count from source_runs where source_id = $1 order by id desc limit 1`, [SOURCE]);
  const adminAlerts = await one<{ n: number }>(pool, `select count(*)::int n from messages where type = 'source_failure' and created_at > now() - interval '1 hour'`);
  return { source, openTenders: openCount?.n ?? 0, lastRun, adminAlertsLastHour: adminAlerts?.n ?? 0 };
}

async function failureDrill(mode: 'captcha' | 'login' | 'empty' | 'error') {
  const before = await snapshot();
  if (before.source?.status !== 'active') {
    console.log(`The GeM source is ${before.source?.status} (${before.source?.paused_reason ?? 'no reason'}). Resume it on the Sources page first.`);
    return false;
  }
  await control('scenario', { mode });
  try {
    await runSourceCheck(SOURCE, 'manual');
  } finally {
    await control('scenario', { mode: 'normal' });
  }
  const after = await snapshot();
  console.log(JSON.stringify({ before, after }, null, 2));

  const checks: [string, boolean][] = [
    ['run marked failed', after.lastRun?.status === 'failed'],
    ['no open tender was closed', after.openTenders === before.openTenders],
  ];
  if (mode === 'captcha' || mode === 'login') {
    checks.push(['source paused', after.source?.status === 'paused']);
    checks.push(['admin alerted', after.adminAlertsLastHour > 0]);
  }
  for (const [label, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  return checks.every(([, ok]) => ok);
}

/**
 * The nightly check rereads all open service bids and all keyword results, then looks up every open
 * tender that has disappeared from the listing on its own page. A disappearance is never assumed to
 * be a cancellation (EC-08): the status comes from the tender's page, or becomes Unknown.
 */
async function nightlyDrill() {
  const pool = db();
  const target = await one<{ id: string; tender_number: string; title: string; followers: number }>(
    pool,
    `select t.id, t.tender_number, t.title, (select count(*)::int from tender_followers f where f.tender_id = t.id) as followers
       from tenders t join tender_sightings s on s.tender_id = t.id and s.source_id = $1
      where t.portal_status = 'open' and t.closing_at > now() + interval '1 day' and not t.is_reverse_auction
      order by (select count(*) from tender_followers f where f.tender_id = t.id) desc, t.first_seen_at limit 1`,
    [SOURCE],
  );
  if (!target) {
    console.log('No open GeM tender to cancel. Run "npm run drill -- reset" and reseed.');
    return false;
  }
  const count = async (sql: string, params: unknown[] = []) => (await one<{ n: number }>(pool, sql, params))!.n;
  const openBefore = await count(`select count(*)::int n from tenders where portal_status in ('open','upcoming')`);
  const alertsBefore = await count(`select count(*)::int n from messages where type = 'new_tender'`);
  const pendingBefore = await count(`select count(*)::int n from reminders where tender_id = $1 and state = 'pending'`, [target.id]);
  console.log(`Cancelling ${target.tender_number} on the portal (${target.followers} followers, ${pendingBefore} pending reminders)`);
  await control('cancel', { bid: target.tender_number });

  const started = Date.now();
  const r = await runSourceCheck(SOURCE, 'nightly');
  const run = await one<{ status: string; pages: number; rows: number; new_count: number; changed_count: number }>(pool, `select status, pages, rows, new_count, changed_count from source_runs where source_id = $1 and check_type = 'nightly' order by id desc limit 1`, [SOURCE]);
  const after = (await one<{ portal_status: string; version: number }>(pool, 'select portal_status, version from tenders where id = $1', [target.id]))!;
  const pendingAfter = await count(`select count(*)::int n from reminders where tender_id = $1 and state = 'pending'`, [target.id]);
  const told = await count(`select count(*)::int n from messages where tender_id = $1 and type = 'cancelled'`, [target.id]);
  const openAfter = await count(`select count(*)::int n from tenders where portal_status in ('open','upcoming')`);
  const alertsAfter = await count(`select count(*)::int n from messages where type = 'new_tender'`);
  const history = await one<{ reason: string }>(pool, `select reason from tender_versions where tender_id = $1 order by version desc limit 1`, [target.id]);
  console.log(JSON.stringify({ result: r.status, run, seconds: Math.round((Date.now() - started) / 1000), tender: after, history: history?.reason, pendingAfter, followersTold: told, openBefore, openAfter }, null, 2));

  const checks: [string, boolean][] = [
    ['nightly run succeeded', run?.status === 'succeeded'],
    ['it reread more than the fast check (service list plus every keyword)', (run?.pages ?? 0) > 2],
    ['the missing tender was looked up on its own page and is Cancelled', after.portal_status === 'cancelled'],
    ['recorded as a new version: disappeared_from_listing', history?.reason === 'disappeared_from_listing'],
    ['its pending reminders were cancelled', pendingAfter === 0],
    ['everyone following it was told', target.followers === 0 || told >= target.followers],
    ['only that tender left the open list', openAfter === openBefore - 1],
    ['no flood of new-tender alerts', alertsAfter - alertsBefore <= 10],
  ];
  for (const [label, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  return checks.every(([, ok]) => ok);
}

const report = (checks: [string, boolean][]) => {
  for (const [label, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  return checks.every(([, ok]) => ok);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * PRD drill: "Stop the worker for 6 hours. It catches up without flooding the team."
 * Six hours cannot pass in a drill, so the source's last successful check is moved back 6 hours,
 * which is exactly what the system sees after a real outage, while the portal publishes new bids.
 * The worker must be running: it reads and scores the new bids as usual.
 */
async function catchupDrill() {
  const pool = db();
  const started = new Date();
  const st = (await (await fetch(`${GEM}/__control/state`)).json()) as { queued: { bidNumber: string }[] };
  if (st.queued.length < 2) {
    console.log('The fake portal has no queued bids left. Run npm run demo:reset first.');
    return false;
  }
  const published: string[] = [];
  for (let i = 0; i < st.queued.length; i++) published.push(String((await control('publish')).published));
  console.log('Published while "off":', published.join(', '));
  console.log('(A laptop product bid is among them: it matches no software search term, so it is never collected.)');
  await pool.query(`update sources set last_success_at = now() - interval '6 hours' where id = $1`, [SOURCE]);

  // The worker's own per-minute check may take the lock first; either way one run must be a catch-up.
  for (let i = 0; i < 3; i++) {
    await runSourceCheck(SOURCE, 'fast');
    if (await one(pool, `select 1 from source_runs where source_id = $1 and check_type = 'catchup' and started_at >= $2`, [SOURCE, started])) break;
    await sleep(5000);
  }
  const norms = published.map(normalizeTenderNumber);
  console.log('Waiting for the worker to read and score the new bids...');
  for (let i = 0; i < 60; i++) {
    const left = await one<{ n: number }>(pool, `select count(*)::int n from tenders where tender_number_norm = any($1) and pipeline_stage not in ('assessed','rejected')`, [norms]);
    if (left?.n === 0) break;
    await sleep(2000);
  }
  await sleep(3000); // alerts are queued in the same step that saves the assessment
  const tenders = await q<{ id: string; tender_number: string; quiet_import: boolean; closing_at: Date; alert_level: string | null; pipeline_stage: string }>(
    pool, `select id, tender_number, quiet_import, closing_at, alert_level, pipeline_stage from tenders where tender_number_norm = any($1) order by closing_at`, [norms]);
  const alerts = await q<{ tender_id: string; n: number }>(
    pool, `select tender_id, count(*)::int n from messages where type = 'new_tender' and channel = 'whatsapp' and created_at >= $1 and tender_id = any($2) group by tender_id`, [started, tenders.map((t) => t.id)]);
  const admins = await activeUsers(pool, ['admin']);
  const summaries = await one<{ n: number }>(pool, `select count(*)::int n from messages where type = 'import_summary' and created_at >= $1`, [started]);
  const soonMs = 5 * 86_400_000;
  console.table(tenders.map((t) => ({
    tender: t.tender_number, stage: t.pipeline_stage, level: t.alert_level, quiet: t.quiet_import,
    closesInDays: ((t.closing_at.getTime() - Date.now()) / 86_400_000).toFixed(1), instantAlerts: alerts.find((a) => a.tender_id === t.id)?.n ?? 0,
  })));
  const soon = tenders.filter((t) => t.closing_at.getTime() - Date.now() < soonMs);
  const later = tenders.filter((t) => t.closing_at.getTime() - Date.now() >= soonMs);
  return report([
    ['the run after the outage became a catch-up run', !!(await one(pool, `select 1 from source_runs where source_id = $1 and check_type = 'catchup' and started_at >= $2`, [SOURCE, started]))],
    // The fast check reads service bids and the keyword check software terms, so a plain laptop
    // purchase listed as a product is never collected: that is the design, not a miss.
    ['every collected bid was read and scored', tenders.length > 0 && tenders.every((t) => ['assessed', 'rejected'].includes(t.pipeline_stage))],
    ['bids closing in 5 days or more were imported quietly', later.length > 0 && later.every((t) => t.quiet_import)],
    ['no individual alert for bids closing in 5 days or more', later.every((t) => !alerts.some((a) => a.tender_id === t.id))],
    ['a bid closing within 5 days still alerts individually', soon.some((t) => !t.quiet_import && alerts.some((a) => a.tender_id === t.id))],
    [`one summary per admin (${admins.length}), not one message per bid`, summaries?.n === admins.length],
  ]);
}

/**
 * PRD drill: "Make WhatsApp unavailable. Emails go out and no duplicates follow."
 * The 10-minute fallback wait is skipped by running the fallback check directly. Covers an alert
 * (WhatsApp only, so email is added) and a closing reminder (already sent by email too, so no second email).
 */
async function whatsappDrill() {
  const pool = db();
  const [admin] = await activeUsers(pool, ['admin']);
  if (!admin) throw new Error('No active admin');
  const slot = new Date().toISOString();
  await setSetting(pool, 'whatsapp', { simulateOutage: true }, null);
  let alertId = '', reminderWa = '';
  try {
    alertId = (await queueMessage(pool, { recipient: admin, tenderId: null, type: 'drill_alert', text: '*Failure drill*\nWhatsApp outage test alert', version: 0, slot, urgent: true }))[0] ?? '';
    const reminderIds = await queueMessage(pool, { recipient: admin, tenderId: null, type: 'drill_reminder', text: '*Failure drill*\nClosing reminder test', version: 0, slot, urgent: true, channels: ['whatsapp', 'email'] });
    reminderWa = (await one<{ id: string }>(pool, `select id from messages where id = any($1) and channel = 'whatsapp'`, [reminderIds]))!.id;
    for (const id of [alertId, ...reminderIds]) await sendMessage(id); // WhatsApp fails, email for the reminder goes out
    // Ten minutes later (twice, as a retried job would): the fallback check.
    for (let i = 0; i < 2; i++) for (const id of [alertId, reminderWa]) await checkMessage(id, 'fallback');
    const fallbacks = await q<{ id: string }>(pool, `select id from messages where fallback_of = any($1)`, [[alertId, reminderWa]]);
    for (const f of fallbacks) await sendMessage(f.id);
  } finally {
    await setSetting(pool, 'whatsapp', { simulateOutage: false }, null);
  }
  // WhatsApp is back and the pending retry fires: it must not send a copy of what email already delivered.
  for (const id of [alertId, reminderWa]) await sendMessage(id);
  const rows = await q<{ type: string; channel: string; state: string; error: string | null }>(
    pool, `select type, channel, state, error from messages where recipient_id = $1 and created_at >= $2::timestamptz - interval '1 second' and type like 'drill_%' order by type, channel`, [admin.id, slot]);
  console.table(rows);
  const count = (type: string, channel: string, state?: string) => rows.filter((r) => r.type === type && r.channel === channel && (!state || r.state === state)).length;
  return report([
    ['alert: email went out instead', count('drill_alert', 'email', 'delivered') === 1],
    ['alert: the WhatsApp copy was cancelled, not sent later', count('drill_alert', 'whatsapp', 'cancelled') === 1 && count('drill_alert', 'whatsapp', 'delivered') === 0],
    ['reminder: exactly one email, no extra fallback email', count('drill_reminder', 'email') === 1 && count('drill_reminder', 'email', 'delivered') === 1],
    ['reminder: the WhatsApp copy was not sent later', count('drill_reminder', 'whatsapp', 'delivered') === 0],
    ['outage switch is off again', !(await getSettings(pool)).whatsapp.simulateOutage],
  ]);
}

/**
 * EC-25: the sample bid GEM/2026/B/7745123 is served as a scanned page turned 90 degrees, with no
 * text layer. It is read the production way: in the sandbox process, rotated, OCR in English and
 * Hindi, then the standard GeM fields read by code. OCR-read money and dates stay "Needs checking".
 */
async function documentsDrill() {
  const pool = db();
  const number = 'GEM/2026/B/7745123';
  const tender = await one<{ id: string; closing_at: Date }>(pool, 'select id, closing_at from tenders where tender_number_norm = $1', [normalizeTenderNumber(number)]);
  if (!tender) throw new Error(`${number} is not in the database. Run npm run demo:reset first.`);
  const bytes = new Uint8Array(await (await fetch(`${GEM}/showbidDocument/39`)).arrayBuffer());

  const off = await extractInSandbox(bytes, 'scan.pdf', { ocr: false });
  const t0 = Date.now();
  const on = await extractInSandbox(bytes, 'scan.pdf', { ocr: true });
  console.log(`OCR took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (!on.ok) throw new Error(`OCR read failed: ${on.message}`);
  const facts = readGemFields(on.pages);
  const get = (f: string) => facts.find((x) => x.field === f);
  console.table(on.pages.map((p) => ({ page: p.page, method: p.method, confidence: p.confidence, chars: p.text.length })));
  console.table(['closing_at', 'estimated_value', 'emd', 'turnover_requirement', 'experience_years'].map((f) => ({ field: f, read: get(f)?.display ?? '(not found)', page: get(f)?.page ?? '' })));
  const closing = get('closing_at')?.value as { at?: string } | null | undefined;
  const stored = await q<{ field: string; certainty: string }>(pool, `select field, certainty from facts where tender_id = $1 and superseded_by is null and method = 'code' and field in ('estimated_value','emd')`, [tender.id]);
  return report([
    ['without OCR, the scanned pages are detected and nothing is guessed from them', !off.ok || off.pages.every((p) => p.method === 'needs_ocr')],
    ['with OCR, every page is read by OCR', on.pages.length > 0 && on.pages.every((p) => p.method === 'ocr')],
    ['OCR confidence is recorded for every page', on.pages.every((p) => typeof p.confidence === 'number')],
    ['the closing date read from the scan matches the portal listing', !!closing?.at && new Date(closing.at).getTime() === tender.closing_at.getTime()],
    ['estimated value read from the scan (45 lakh)', get('estimated_value')?.value === 4_500_000 * 100],
    ['deposit read from the scan (90,000)', get('emd')?.value === 90_000 * 100],
    ['in the app, OCR-read value and deposit are shown as "Needs checking", not certain', stored.length > 0 && stored.every((f) => f.certainty === 'needs_checking')],
  ]);
}

/**
 * PRD §4, NIC approach step 1: a home page feed shows only the latest 10 tenders, and a busy portal can
 * replace all ten between two checks. Two checks with no rows in common record a possible gap. The gap
 * count is what decides whether a licensed data feed is worth buying, and the daily manual sweep covers
 * what the feed cannot see.
 */
async function gapDrill() {
  const pool = db();
  const src = 'mahatenders';
  const s = await one<{ status: string; paused_reason: string | null }>(pool, 'select status, paused_reason from sources where id = $1', [src]);
  if (s?.status !== 'active') {
    console.log(`The Maharashtra source is ${s?.status ?? 'missing'} (${s?.paused_reason ?? 'no reason'}). Resume it on the Sources page first.`);
    return false;
  }
  const before = await runSourceCheck(src, 'manual'); // a fresh check to compare with
  const published = (await control('state-publish', { portal: src, count: 12 })).published as { id: string; title: string }[];
  console.log(`Published ${published.length} tenders on the sample Maharashtra portal between two checks.`);
  const after = await runSourceCheck(src, 'manual');
  const run = (await one<{ possible_gap: boolean; warnings: string[]; new_count: number; rows: number }>(pool, `select possible_gap, warnings, new_count, rows from source_runs where source_id = $1 and check_type = 'manual' order by id desc limit 1`, [src]))!;
  const pushedOff: { id: string; title: string }[] = [];
  for (const p of published) if (!(await one(pool, 'select 1 from tender_sightings where source_id = $1 and source_ref = $2', [src, p.id]))) pushedOff.push(p);
  const gapsShown = (await one<{ n: number }>(pool, `select count(*)::int n from source_runs where source_id = $1 and possible_gap and started_at > now() - interval '7 days'`, [src]))!.n;
  console.log(run.warnings.join('\n'));
  console.log('Published and pushed off before the feed saw them:', pushedOff.map((p) => `${p.id} ${p.title}`));
  return report([
    ['both checks succeeded', before.status === 'succeeded' && after.status === 'succeeded'],
    ['the second check found a full page of new tenders', run.new_count === 10],
    ['a possible gap was recorded on that run', run.possible_gap && run.warnings.some((w) => /possible gap/i.test(w))],
    ['tenders pushed off the home page were not invented or guessed', pushedOff.length === published.length - 10],
    ['a software tender among them is exactly what the gap warns about', pushedOff.some((p) => /grievance/i.test(p.title))],
    ['the Sources page counts the gap (last 7 days)', gapsShown >= 1],
  ]);
}

async function main() {
  const [cmd, arg, arg2] = process.argv.slice(2);
  await boss('script');
  let ok = true;
  switch (cmd) {
    case 'captcha':
    case 'login':
    case 'empty':
    case 'error':
      ok = await failureDrill(cmd);
      break;
    case 'publish':
      if (arg && arg !== 'gem') console.log(await control('state-publish', { portal: arg, count: arg2 ? Number(arg2) : 1 }));
      else console.log(await control('publish'));
      console.log('The next fast check (or "Run now" on the Sources page) picks it up.');
      break;
    case 'gap':
      ok = await gapDrill();
      break;
    case 'corrigendum': {
      if (!arg) throw new Error('Usage: npm run drill -- corrigendum <bid number or id> [shiftHours]');
      console.log(await control('corrigendum', { bid: arg, shiftHours: arg2 ? Number(arg2) : 72 }));
      // Followed tenders are rechecked every 30 minutes (10 in the last 48 hours) from their own
      // detail page. Mark this one due and run that same job now so the drill is visible.
      await db().query('update tenders set last_checked_at = null where tender_number_norm = $1', [normalizeTenderNumber(arg)]);
      console.log('followed tenders rechecked:', await recheckFollowed());
      const t = await q(db(), `select tender_number, closing_at, version from tenders where tender_number_norm = $1`, [normalizeTenderNumber(arg)]);
      console.log(t);
      break;
    }
    case 'cancel':
      if (!arg) throw new Error('Usage: npm run drill -- cancel <bid number or id>');
      console.log(await control('cancel', { bid: arg }));
      break;
    case 'reset':
      console.log(await control('reset'));
      break;
    case 'nightly':
      ok = await nightlyDrill();
      break;
    case 'catchup':
      ok = await catchupDrill();
      break;
    case 'whatsapp':
      ok = await whatsappDrill();
      break;
    case 'documents':
      ok = await documentsDrill();
      break;
    default:
      console.log('Drills: captcha | login | empty | error | publish [portal] [n] | gap | corrigendum <bid> [hours] | cancel <bid> | nightly | catchup | whatsapp | documents | reset');
  }
  await stopBoss();
  await closeDb();
  process.exit(ok ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e instanceof Error ? e.message : e);
  await stopBoss().catch(() => undefined);
  await closeDb().catch(() => undefined);
  process.exit(1);
});
