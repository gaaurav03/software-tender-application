#!/usr/bin/env node
// Starts the whole system in one container for a hosted demo: the sample portal server, the API,
// the dashboard and the worker. Only the dashboard is public (on $PORT); it proxies /api to the API.
//
// Order matters:
//   1. database migrations
//   2. sample portal server, because the first seed imports from it
//   3. API and dashboard, so the host's health check passes while the seed runs
//   4. seed, only when the database is empty (a redeploy keeps the data)
//   5. worker, after the seed, so the two never import the same listings at once
// If any process stops, all stop and the host restarts the container.
import { spawn, execFileSync } from 'node:child_process';
import pg from 'pg';

const PORT = process.env.PORT ?? '3000';
const children = [];
let stopping = false;

// A small host (free Render: 512 MB for everything) needs each process to give memory back early, so an
// OCR job never meets four processes still holding garbage. MEMORY_LIMIT_MB=512 turns the caps on.
const SMALL_HOST = Number(process.env.MEMORY_LIMIT_MB ?? 0) > 0 && Number(process.env.MEMORY_LIMIT_MB) <= 1024;
const HEAP_MB = { portal: 96, api: 128, web: 128, worker: 160, seed: 192 };
const heapFlag = (name) => (SMALL_HOST && HEAP_MB[name] ? [`--max-old-space-size=${HEAP_MB[name]}`] : []);

function start(name, args, opts = {}) {
  const child = spawn(process.execPath, [...heapFlag(name), ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env, ...opts });
  const tag = (line) => line && console.log(`[${name}] ${line}`);
  child.stdout.on('data', (d) => String(d).split('\n').forEach(tag));
  child.stderr.on('data', (d) => String(d).split('\n').forEach(tag));
  child.on('exit', (code, signal) => {
    if (stopping) return;
    console.error(`[start] ${name} stopped (code ${code}, signal ${signal}). Stopping everything so the host restarts the container.`);
    stopAll(1);
  });
  children.push(child);
  return child;
}

function stopAll(code) {
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 5000).unref();
}
process.on('SIGTERM', () => stopAll(0));
process.on('SIGINT', () => stopAll(0));

// Each try has its own timeout, so a process that accepts the connection but never answers cannot hang the
// start forever; after `tries` seconds the start fails loudly and the host restarts the container.
async function waitFor(url, label, tries = 120) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (r.status < 500) return;
    } catch { /* not up yet */ }
    if (i > 0 && i % 15 === 0) console.log(`[start] Still waiting for the ${label} (${i} s)`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${label} did not start at ${url}`);
}

const run = (script, args = [], name) => execFileSync(process.execPath, [...heapFlag(name), script, ...args], { stdio: 'inherit', env: process.env });

async function databaseIsEmpty() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000 });
  await client.connect();
  try {
    const r = await client.query('select count(*)::int as n from users');
    return r.rows[0].n === 0;
  } finally {
    await client.end();
  }
}

try {
  // Migrations first: the sample portal keeps its state in the database on hosts without a lasting disk.
  console.log('[start] Running migrations');
  run('packages/db/dist/migrate.js');

  start('portal', ['apps/fake-gem/dist/main.js']);
  await waitFor(`http://localhost:${process.env.FAKE_GEM_PORT ?? 4100}/`, 'Sample portal server');

  console.log('[start] Starting the API and the dashboard');
  start('api', ['apps/api/dist/main.js']);
  start('web', ['../../node_modules/next/dist/bin/next', 'start', '-p', PORT, '-H', '0.0.0.0'], { cwd: 'apps/web' });
  await waitFor(`http://localhost:${process.env.API_PORT ?? 4300}/auth/users`, 'API');

  if (await databaseIsEmpty()) {
    console.log('[start] Empty database: importing the demo data (about a minute)');
    run('packages/core/dist/seed.js', [], 'seed');
  } else {
    console.log('[start] Database already has data: keeping it');
  }

  start('worker', ['apps/worker/dist/main.js']);
  console.log(`[start] All running. Dashboard on port ${PORT}`);
} catch (e) {
  console.error(`[start] ${e.message}`);
  stopAll(1);
}
