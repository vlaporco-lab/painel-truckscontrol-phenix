import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import pg from "pg";

const globalForDb = globalThis as unknown as {
  __tcPgPool?: pg.Pool;
  __tcPglitePromise?: Promise<PGlite>;
  __tcLocalLocks?: Set<number>;
};

function getDatabaseUrl(): string {
  return process.env.DATABASE_URL?.trim() ?? "";
}

export function isUsingPostgres(): boolean {
  return getDatabaseUrl() !== "";
}

async function startLocalPglite(): Promise<PGlite> {
  // Dynamically imported only when DATABASE_URL is unset so production never loads PGlite WASM
  const { PGlite: PGliteCtor } = await import("@electric-sql/pglite");
  const db = new PGliteCtor();
  const migrationsDir = path.join(process.cwd(), "migrations");
  const files = (await readdir(migrationsDir).catch(() => []))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const content = await readFile(path.join(migrationsDir, file), "utf8");
    await db.exec(content);
  }
  return db;
}

async function getPglite(): Promise<PGlite> {
  if (!globalForDb.__tcPglitePromise) {
    globalForDb.__tcPglitePromise = startLocalPglite().catch((err: unknown) => {
      globalForDb.__tcPglitePromise = undefined;
      throw err;
    });
  }
  return globalForDb.__tcPglitePromise;
}

function getPool(): pg.Pool {
  if (!globalForDb.__tcPgPool) {
    globalForDb.__tcPgPool = new pg.Pool({
      connectionString: getDatabaseUrl(),
      max: 5,
    });
  }
  return globalForDb.__tcPgPool;
}

export async function sql<T = Record<string, unknown>>(
  text: string,
  params: unknown[] = []
): Promise<T[]> {
  if (isUsingPostgres()) {
    const res = await getPool().query(text, params);
    return res.rows as T[];
  }
  const db = await getPglite();
  const res = await db.query<T>(text, params);
  return res.rows;
}

export type SqlExecutor = <T = Record<string, unknown>>(
  text: string,
  params?: unknown[]
) => Promise<T[]>;

/**
 * Runs work inside a single DB transaction on one connection (pool client or PGlite).
 * Required for row locks (FOR UPDATE) that must survive across multiple statements.
 */
export async function withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  if (isUsingPostgres()) {
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const tx: SqlExecutor = async <R = Record<string, unknown>>(
        text: string,
        params: unknown[] = []
      ) => {
        const res = await client.query(text, params);
        return res.rows as R[];
      };
      const value = await fn(tx);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  const db = await getPglite();
  await db.exec("BEGIN");
  try {
    const tx: SqlExecutor = async <R = Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ) => {
      const res = await db.query<R>(text, params);
      return res.rows;
    };
    const value = await fn(tx);
    await db.exec("COMMIT");
    return value;
  } catch (error) {
    await db.exec("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * Executes a callback under a pooler-safe atomic lease lock stored in `tc_sync_state`.
 * Unlike session-level `pg_try_advisory_lock`, a lease row with TTL is safe through
 * transaction poolers (e.g. Neon `-pooler` / PgBouncer) and automatically recovers if a
 * serverless invocation is terminated mid-flight.
 */
export async function withTrySyncLock<T>(
  lockId: number,
  fn: () => Promise<T>,
  ttlSeconds = 90
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  globalForDb.__tcLocalLocks ??= new Set<number>();
  if (globalForDb.__tcLocalLocks.has(lockId)) {
    return { acquired: false };
  }

  const lockKey = `__sync_lock_${lockId}__`;
  globalForDb.__tcLocalLocks.add(lockId);

  try {
    const acquiredRows = await sql<{ endpoint: string }>(
      `INSERT INTO tc_sync_state (endpoint, last_status, cooldown_until, updated_at)
       VALUES ($1, 'locked', NOW() + ($2::int * INTERVAL '1 second'), NOW())
       ON CONFLICT (endpoint) DO UPDATE
         SET last_status = 'locked',
             cooldown_until = NOW() + ($2::int * INTERVAL '1 second'),
             updated_at = NOW()
         WHERE tc_sync_state.cooldown_until IS NULL
            OR tc_sync_state.cooldown_until < NOW()
       RETURNING endpoint`,
      [lockKey, Math.max(15, Math.floor(ttlSeconds))]
    );

    if (acquiredRows.length === 0) {
      return { acquired: false };
    }

    try {
      const value = await fn();
      return { acquired: true, value };
    } finally {
      await sql(
        `UPDATE tc_sync_state
         SET last_status = 'idle', cooldown_until = NULL, updated_at = NOW()
         WHERE endpoint = $1`,
        [lockKey]
      ).catch(() => {});
    }
  } finally {
    globalForDb.__tcLocalLocks.delete(lockId);
  }
}
