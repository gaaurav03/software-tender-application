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
    default:
      console.log('Drills: captcha | login | empty | error | publish | corrigendum <bid> [hours] | cancel <bid> | reset');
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
