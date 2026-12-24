#!/usr/bin/env node
// Puts the demo back to its starting state: the fake GeM portal first (so cancelled or extended
// bids come back), then the database, then the seed's first import and story.
// Run it with `npm run dev` up, because the seed imports from the fake portal.
import { execFileSync } from 'node:child_process';

const GEM = process.env.GEM_BASE_URL ?? 'http://localhost:4100';
if (process.env.NODE_ENV === 'production') throw new Error('Refusing to reset in production');

try {
  const r = await fetch(`${GEM}/__control/reset`, { method: 'POST' });
  if (!r.ok) throw new Error(`status ${r.status}`);
  console.log('Fake GeM portal reset');
} catch (e) {
  console.error(`Cannot reach the fake GeM portal at ${GEM} (${e.message}). Start it with npm run dev, then try again.`);
  process.exit(1);
}

const run = (script, args = []) => execFileSync(process.execPath, [script, ...args], { stdio: 'inherit' });
run('packages/db/dist/migrate.js', ['--reset']);
run('packages/core/dist/seed.js');
console.log('Demo data restored.');
