import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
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
  const db = new PGlite();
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

/**
 * Executes a callback under a non-blocking advisory lock (Postgres) or in-process lock (PGlite).
 * Returns `{ acquired: false }` if another sync is already holding the lock.
 */
export async function withTrySyncLock<T>(
  lockId: number,
  fn: () => Promise<T>
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  if (isUsingPostgres()) {
    const client = await getPool().connect();
    try {
      const lockRes = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock($1) AS locked",
        [lockId]
      );
      if (!lockRes.rows[0]?.locked) {
        return { acquired: false };
      }
      try {
        const value = await fn();
        return { acquired: true, value };
      } finally {
        await client.query("SELECT pg_advisory_unlock($1)", [lockId]).catch(() => {});
      }
    } finally {
      client.release();
    }
  }

  globalForDb.__tcLocalLocks ??= new Set<number>();
  if (globalForDb.__tcLocalLocks.has(lockId)) {
    return { acquired: false };
  }
  globalForDb.__tcLocalLocks.add(lockId);
  try {
    const value = await fn();
    return { acquired: true, value };
  } finally {
    globalForDb.__tcLocalLocks.delete(lockId);
  }
}
