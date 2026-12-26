import { Pool, types, type PoolClient, type QueryResultRow } from 'pg';
import { env } from '@tf/config';

// BIGINT (paise) arrives as a string by default. Amounts fit in a JS safe integer; refuse anything that doesn't.
types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`BIGINT ${v} exceeds safe integer range`);
  return n;
});
// NUMERIC (confidence) as number.
types.setTypeParser(1700, (v) => Number(v));

let pool: Pool | null = null;
export function db(): Pool {
  if (!pool) pool = new Pool({ connectionString: env().DATABASE_URL, max: env().DB_POOL_MAX, connectionTimeoutMillis: 20_000, application_name: process.env.APP_NAME ?? 'tender-finder' });
  return pool;
}

export type Queryable = Pick<PoolClient, 'query'>;

export async function q<T extends QueryResultRow = QueryResultRow>(c: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await c.query<T>(sql, params);
  return r.rows;
}

export async function one<T extends QueryResultRow = QueryResultRow>(c: Queryable, sql: string, params: unknown[] = []): Promise<T | null> {
  const rows = await q<T>(c, sql, params);
  return rows[0] ?? null;
}

/** Run `fn` in one transaction. Saving a record and queueing its next step succeed or fail together. */
export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await db().connect();
  try {
    await c.query('begin');
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** Session-level advisory lock for "one run per source and check type" (PRD §5 step 1). */
export async function withAdvisoryLock<T>(key: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
  const c = await db().connect();
  try {
    const got = await c.query<{ ok: boolean }>('select pg_try_advisory_lock(hashtext($1)) as ok', [key]);
    if (!got.rows[0]?.ok) return { ran: false };
    try {
      return { ran: true, value: await fn() };
    } finally {
      await c.query('select pg_advisory_unlock(hashtext($1))', [key]);
    }
  } finally {
    c.release();
  }
}

export async function audit(c: Queryable, a: { userId: string | null; action: string; recordType: string; recordId: string | null; before?: unknown; after?: unknown }) {
  await c.query('insert into audit_log (user_id, action, record_type, record_id, before, after) values ($1,$2,$3,$4,$5,$6)', [
    a.userId, a.action, a.recordType, a.recordId, a.before === undefined ? null : JSON.stringify(a.before), a.after === undefined ? null : JSON.stringify(a.after),
  ]);
}

export async function closeDb() {
  await pool?.end();
  pool = null;
}

export type { PoolClient } from 'pg';
