import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeDb, db } from './index';

/** Applies migrations/NNN_*.sql in order, each in its own transaction. `--reset` drops everything first (dev only). */
async function main() {
  const pool = db();
  if (process.argv.includes('--reset')) {
    if (process.env.NODE_ENV === 'production') throw new Error('Refusing to reset in production');
    await pool.query('drop schema public cascade; create schema public;');
    // Keep the job queue's tables and schedules, so a worker that is running carries on through a
    // reset. Its jobs point at rows that no longer exist, so those go.
    const boss = await pool.query<{ job: string | null; archive: string | null }>(`select to_regclass('pgboss.job')::text as job, to_regclass('pgboss.archive')::text as archive`);
    if (boss.rows[0]?.job) await pool.query('delete from pgboss.job');
    if (boss.rows[0]?.archive) await pool.query('delete from pgboss.archive');
    console.log('Database reset');
  }
  await pool.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  const dir = join(__dirname, '..', 'migrations');
  const done = new Set((await pool.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name));
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query(readFileSync(join(dir, file), 'utf8'));
      await c.query('insert into schema_migrations (name) values ($1)', [file]);
      await c.query('commit');
      console.log(`Applied ${file}`);
    } catch (e) {
      await c.query('rollback');
      throw e;
    } finally {
      c.release();
    }
  }
  await closeDb();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
