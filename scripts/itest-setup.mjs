// Global setup for the integration tests: a separate database, reset and seeded with users,
// the company profile, rules and sources only. The demo database is never touched.
import { execFileSync } from 'node:child_process';
import pg from 'pg';

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? 'postgres://tender:tender@localhost:5433/tender_finder_test';

export default async function setup() {
  const url = new URL(TEST_DB_URL);
  const name = url.pathname.slice(1);
  if (!/^[a-z_][a-z0-9_]*_test$/.test(name)) throw new Error(`Refusing to reset "${name}": the test database name must end in _test`);
  const admin = new URL(TEST_DB_URL);
  admin.pathname = '/postgres';
  const c = new pg.Client({ connectionString: admin.toString() });
  await c.connect();
  const exists = await c.query('select 1 from pg_database where datname = $1', [name]);
  if (!exists.rowCount) await c.query(`create database ${name}`);
  await c.end();
  const env = { ...process.env, DATABASE_URL: TEST_DB_URL, STORAGE_DIR: './var/test-storage' };
  execFileSync(process.execPath, ['packages/db/dist/migrate.js', '--reset'], { env, stdio: 'pipe' });
  execFileSync(process.execPath, ['packages/core/dist/seed.js', '--bare'], { env, stdio: 'pipe' });
}
