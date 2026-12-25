#!/usr/bin/env node
// Starts the whole system in one container for a hosted demo: the sample portal server, the API,
// the dashboard and the worker. Only the dashboard is public (on $PORT); it proxies /api to the API.
//
// Order matters:
//   1. sample portal server, because the first seed imports from it
//   2. database migrations
//   3. API and dashboard, so the host's health check passes while the seed runs
//   4. seed, only when the database is empty (a redeploy keeps the data)
//   5. worker, after the seed, so the two never import the same listings at once
// If any process stops, all stop and the host restarts the container.
import { spawn, execFileSync } from 'node:child_process';
import pg from 'pg';

const PORT = process.env.PORT ?? '3000';
const children = [];
let stopping = false;

function start(name, args, opts = {}) {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env, ...opts });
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

async function waitFor(url, label, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${label} did not start at ${url}`);
}

const run = (script, args = []) => execFileSync(process.execPath, [script, ...args], { stdio: 'inherit', env: process.env });

async function databaseIsEmpty() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const r = await client.query('select count(*)::int as n from users');
    return r.rows[0].n === 0;
  } finally {
    await client.end();
  }
}

try {
  start('portal', ['apps/fake-gem/dist/main.js']);
  await waitFor(`http://localhost:${process.env.FAKE_GEM_PORT ?? 4100}/`, 'Sample portal server');

  console.log('[start] Running migrations');
  run('packages/db/dist/migrate.js');

  start('api', ['apps/api/dist/main.js']);
  start('web', ['../../node_modules/next/dist/bin/next', 'start', '-p', PORT, '-H', '0.0.0.0'], { cwd: 'apps/web' });
  await waitFor(`http://localhost:${process.env.API_PORT ?? 4300}/auth/users`, 'API');

  if (await databaseIsEmpty()) {
    console.log('[start] Empty database: importing the demo data (about a minute)');
    run('packages/core/dist/seed.js');
  } else {
    console.log('[start] Database already has data: keeping it');
  }

  start('worker', ['apps/worker/dist/main.js']);
  console.log(`[start] All running. Dashboard on port ${PORT}`);
} catch (e) {
  console.error(`[start] ${e.message}`);
  stopAll(1);
}
