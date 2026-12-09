import { splitSqlStatements } from './sql';

/** Value types D1 accepts as a bind parameter. */
export type SqlParam = string | number | bigint | ArrayBuffer | null;

/** Result of a single statement execution. */
export interface RunResult {
  success: boolean;
  meta: {
    duration: number;
    changes: number;
    last_row_id: number;
    rows_read?: number;
    rows_written?: number;
  };
}

/**
 * Thin, typed wrapper around D1.
 *
 * It deliberately does not try to be an ORM: SQL stays visible and reviewable,
 * migrations stay hand-written, and every query can be reasoned about.
 */

export async function all<T = Record<string, unknown>>(
  db: D1Database,
  sql: string,
  params: SqlParam[] = [],
): Promise<T[]> {
  const stmt = db.prepare(sql);
  const bound = params.length > 0 ? stmt.bind(...params) : stmt;
  const res = await bound.all<T>();
  return res.results;
}

export async function first<T = Record<string, unknown>>(
  db: D1Database,
  sql: string,
  params: SqlParam[] = [],
): Promise<T | null> {
  const stmt = db.prepare(sql);
  const bound = params.length > 0 ? stmt.bind(...params) : stmt;
  const row = await bound.first<T>();
  return row;
}

export async function run(
  db: D1Database,
  sql: string,
  params: SqlParam[] = [],
): Promise<RunResult> {
  const stmt = db.prepare(sql);
  const bound = params.length > 0 ? stmt.bind(...params) : stmt;
  const res = await bound.run();
  return res as unknown as RunResult;
}

/** Returns the number of rows changed by the statement. */
export async function changes(
  db: D1Database,
  sql: string,
  params: SqlParam[] = [],
): Promise<number> {
  const res = await run(db, sql, params);
  return res.meta?.changes ?? 0;
}

/**
 * Executes a multi-statement script atomically-ish: statements are run
 * sequentially through `prepare()` (see `splitSqlStatements` for why `exec()`
 * is avoided).
 */
export async function execScript(db: D1Database, script: string): Promise<void> {
  for (const statement of splitSqlStatements(script)) {
    await db.prepare(statement).run();
  }
}

/**
 * Runs several statements as a single D1 batch, which D1 executes inside one
 * implicit transaction. Use for write paths that must not be observed halfway.
 */
export async function batch(
  db: D1Database,
  statements: Array<{ sql: string; params?: SqlParam[] }>,
): Promise<void> {
  const stmts = statements.map(({ sql, params = [] }) => {
    const s = db.prepare(sql);
    return params.length > 0 ? s.bind(...params) : s;
  });
  await db.batch(stmts);
}

/** Convenience: `SELECT count(*)` style scalar query. */
export async function count(db: D1Database, sql: string, params: SqlParam[] = []): Promise<number> {
  const row = await first<{ n: number }>(db, sql, params);
  return row?.n ?? 0;
}
