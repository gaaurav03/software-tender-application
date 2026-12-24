#!/usr/bin/env node
/**
 * Backups and the restore drill (PRD §12 "Back up the database daily... Test a restore before launch
 * and every quarter", §13 drill "Restore yesterday's backup to a new database and open the dashboard on it").
 *
 *   npm run backup                 compressed pg_dump into var/backups, keeping the last 14
 *   npm run backup:restore-drill   restore the latest backup into a new database, compare it with the
 *                                  live one, and open a second API and dashboard on the restored copy
 *        --keep                    leave the restored dashboard running (http://localhost:3001)
 *
 * In production the managed database provides daily backups with point-in-time recovery (at most
 * 15 minutes of data lost); this script is the local equivalent and the drill that proves a restore works.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(process.cwd(), 'var', 'backups');
const DB_USER = 'tender';
const LIVE_DB = 'tender_finder';
const RESTORE_DB = 'tender_finder_restore';
const RESTORE_URL = `postgres://tender:tender@localhost:5433/${RESTORE_DB}`;
const API_PORT = 4301;
const WEB_PORT = 3001;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const compose = (args, opts = {}) => execFileSync('docker', ['compose', 'exec', '-T', 'postgres', ...args], { encoding: 'utf8', ...opts });
const psql = (db, sql) => compose(['psql', '-U', DB_USER, '-d', db, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql]).trim();

/** Pipes a command's stdout to a file (or a file into its stdin) without holding it in memory. */
function stream(args, { out, input }) {
  return new Promise((resolve, reject) => {
    const p = spawn('docker', ['compose', 'exec', '-T', 'postgres', ...args], { stdio: [input ? 'pipe' : 'ignore', out ? 'pipe' : 'inherit', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    if (out) p.stdout.pipe(createWriteStream(out));
    if (input) createReadStream(input).pipe(p.stdin);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${args[0]} failed (${code}): ${err.trim()}`))));
  });
}

async function backup() {
  mkdirSync(DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  const file = join(DIR, `${LIVE_DB}-${stamp}.dump`);
  await stream(['pg_dump', '-U', DB_USER, '-d', LIVE_DB, '-Fc', '--no-owner'], { out: file });
  await sleep(200); // let the write stream flush
  const size = statSync(file).size;
  if (size < 1024) throw new Error(`Backup is suspiciously small (${size} bytes)`);
  const all = readdirSync(DIR).filter((f) => f.endsWith('.dump')).sort();
  for (const old of all.slice(0, Math.max(0, all.length - 14))) rmSync(join(DIR, old));
  console.log(`Backup written: ${file} (${(size / 1024 / 1024).toFixed(1)} MB). Keeping the last 14.`);
  return file;
}

const TABLES = ['tenders', 'tender_versions', 'tender_sightings', 'documents', 'facts', 'assessments', 'decisions', 'checklist_items', 'reminders', 'messages', 'feedback', 'audit_log', 'users', 'company_profiles'];
const counts = (db) => Object.fromEntries(psql(db, TABLES.map((t) => `select '${t}', count(*) from ${t}`).join(' union all ')).split('\n').map((l) => l.split('|')).map(([t, n]) => [t, Number(n)]));

async function waitFor(url, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { if ((await fetch(url)).status < 500) return true; } catch { /* not up yet */ }
    await sleep(1000);
  }
  return false;
}

async function restoreDrill(keep) {
  const checks = [];
  const check = (label, ok, detail = '') => { checks.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`); };

  let file = existsSync(DIR) ? readdirSync(DIR).filter((f) => f.endsWith('.dump')).sort().at(-1) : undefined;
  if (file) file = join(DIR, file);
  else { console.log('No backup yet: taking one now.'); file = await backup(); }
  const takenAt = statSync(file).mtime;
  console.log(`Restoring ${file} (taken ${takenAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST) into a new database "${RESTORE_DB}"...`);

  psql(LIVE_DB, `drop database if exists ${RESTORE_DB} with (force)`);
  psql(LIVE_DB, `create database ${RESTORE_DB}`);
  await stream(['pg_restore', '-U', DB_USER, '-d', RESTORE_DB, '--no-owner', '--exit-on-error'], { input: file });

  const live = counts(LIVE_DB);
  const restored = counts(RESTORE_DB);
  console.table(TABLES.map((t) => ({ table: t, live: live[t], restored: restored[t] })));
  check('every table restored with rows where the backup had them', TABLES.every((t) => restored[t] > 0 || live[t] === 0));
  // The live database keeps working after the backup, so it may only have grown since.
  check('nothing in the restored copy that the live database lacks', TABLES.every((t) => restored[t] <= live[t]));
  const appendOnly = psql(RESTORE_DB, `select count(*) from pg_trigger where tgname like '%append_only%'`);
  check('append-only protections came back with it', Number(appendOnly) > 0, `${appendOnly} triggers`);

  // A second API and dashboard on the restored copy, beside the live ones.
  const env = { ...process.env, DATABASE_URL: RESTORE_URL, API_PORT: String(API_PORT) };
  const api = spawn(process.execPath, ['apps/api/dist/main.js'], { env, stdio: 'ignore' });
  // Next adds its build folder to these two files on start; put them back so the drill leaves no change.
  const webFiles = ['tsconfig.json', 'next-env.d.ts'].map((f) => join(process.cwd(), 'apps', 'web', f));
  const saved = webFiles.map((f) => readFileSync(f));
  const web = spawn(process.execPath, [join(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next'), 'dev', '-p', String(WEB_PORT)], {
    cwd: join(process.cwd(), 'apps', 'web'), env: { ...process.env, API_INTERNAL_URL: `http://localhost:${API_PORT}`, NEXT_DIST_DIR: '.next-restore' }, stdio: 'ignore',
  });
  const stop = async () => {
    api.kill();
    web.kill();
    await sleep(2000); // Next may still be writing as it shuts down
    webFiles.forEach((f, i) => writeFileSync(f, saved[i]));
  };
  try {
    check('API started on the restored copy', await waitFor(`http://localhost:${API_PORT}/auth/users`, 60_000), `port ${API_PORT}`);
    check('dashboard started on the restored copy', await waitFor(`http://localhost:${WEB_PORT}/login`, 120_000), `port ${WEB_PORT}`);
    // Sign in through the dashboard's own proxy, then read tenders the way the screens do.
    const login = await fetch(`http://localhost:${WEB_PORT}/api/auth/dev-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'asha@northwind.example' }) });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    const list = await (await fetch(`http://localhost:${WEB_PORT}/api/tenders?limit=5`, { headers: { cookie } })).json().catch(() => ({}));
    const rows = list.items ?? list.tenders ?? list.rows ?? [];
    check('the dashboard lists tenders from the restored copy', login.ok && rows.length > 0, `${rows.length} shown`);
    if (rows[0]?.id) {
      const one = await fetch(`http://localhost:${WEB_PORT}/api/tenders/${rows[0].id}`, { headers: { cookie } });
      const t = await one.json().catch(() => ({}));
      check('a tender page opens with its facts and history', one.ok && Array.isArray(t.facts) && t.facts.length > 0, t.tender?.title ?? t.title ?? '');
    }
    const home = await fetch(`http://localhost:${WEB_PORT}/`, { headers: { cookie } });
    check('the home screen renders', home.ok);
  } finally {
    if (!keep) await stop();
  }
  const ok = checks.every(Boolean);
  if (keep && ok) {
    console.log(`\nThe restored copy is open at http://localhost:${WEB_PORT} (API on ${API_PORT}). Press Ctrl+C to stop it.`);
    process.on('SIGINT', () => void stop().then(() => process.exit(0)));
    await new Promise(() => undefined);
  }
  return ok;
}

const [cmd, ...flags] = process.argv.slice(2);
try {
  if (cmd === 'backup') await backup();
  else if (cmd === 'restore-drill') process.exitCode = (await restoreDrill(flags.includes('--keep'))) ? 0 : 1;
  else console.log('Usage: node scripts/backup.mjs backup | restore-drill [--keep]');
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
}
if (!flags.includes('--keep')) process.exit(process.exitCode ?? 0);
