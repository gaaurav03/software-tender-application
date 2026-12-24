import { env } from '@tf/config';
import { closeDb, db, one, q } from '@tf/db';
import { normalizeTenderNumber } from '@tf/domain';
import { boss, stopBoss } from './infra';
import { runSourceCheck } from './ingest';
import { recheckFollowed } from './scheduler';

/**
 * Failure drills from PRD §13, run against the fake GeM server.
 *
 *   npm run drill -- captcha       captcha page with status 200: source pauses, admin alerted
 *   npm run drill -- login         unexpected login page: same as captcha
 *   npm run drill -- empty         normal page, zero rows: run fails, no tender closed
 *   npm run drill -- error         5xx from the portal: run fails, counts toward auto-pause
 *   npm run drill -- publish       publish the next queued bid (normal discovery path)
 *   npm run drill -- corrigendum <bid> [hours]   extend (or, with negative hours, bring forward) a closing date
 *   npm run drill -- cancel <bid>  cancel a bid on the portal
 *   npm run drill -- nightly       cancel a followed bid, then run the 1 AM nightly check (EC-08).
 *                                  Changes demo data: npm run demo:reset puts it back.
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
      console.log(await control('publish'));
      console.log('The next fast check (within 5 minutes, or "Run now" on the Sources page) picks it up.');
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
    default:
      console.log('Drills: captcha | login | empty | error | publish | corrigendum <bid> [hours] | cancel <bid> | nightly | reset');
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
