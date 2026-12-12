import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { sql, withTransaction, type SqlExecutor } from "./db";

export const SESSION_COOKIE_NAME = "phenix_tc_session";
export const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60; // 12 hours

/** Fixed client buckets so tc_auth_lockout cannot grow per forged IP. */
export const LOGIN_CLIENT_BUCKET_COUNT = 64;
export const GLOBAL_LOGIN_FAIL_SCOPE = "panel_fail_global";
export const GLOBAL_LOGIN_RATE_SCOPE = "panel_rate_global";
/** @deprecated Legacy alias — not used for panel-wide hard lock. */
export const GLOBAL_AUTH_LOCKOUT_SCOPE = GLOBAL_LOGIN_FAIL_SCOPE;
export const MAX_LOGIN_FAILURES = 5;
/** @deprecated Use MAX_LOGIN_FAILURES */
export const MAX_GLOBAL_LOGIN_FAILURES = MAX_LOGIN_FAILURES;
export const LOGIN_WINDOW_SECONDS = 15 * 60; // 15 minutes (bucket + global failure windows)
export const LOGIN_LOCKOUT_SECONDS = 15 * 60; // bucket lock only (never panel-wide)
export const GLOBAL_FAILURES_BEFORE_THROTTLE = 10;
export const GLOBAL_MAX_ATTEMPTS_PER_MINUTE = 20;
export const GLOBAL_RATE_WINDOW_SECONDS = 60;
const BASE_LOGIN_FAILURE_DELAY_MS = 350;
const SIGNING_KEY_SALT = "phenix-tc-session-kdf-v2";

export type LoginAttemptOutcome =
  | { status: "allowed"; delayMs: number }
  | { status: "locked"; retryAfterSec: number; failedCount: number; delayMs: number }
  | { status: "throttled"; retryAfterSec: number; failedCount: number; delayMs: number }
  | {
      status: "rejected";
      failedCount: number;
      locked: boolean;
      retryAfterSec: number;
      delayMs: number;
    };

export interface SessionPayload {
  jti: string;
  iat: number;
  exp: number;
}

const globalAuthState = globalThis as unknown as {
  __tcDerivedKeyCache?: { keyHashHex: string; signingKey: Buffer };
};

function getConfiguredPassword(): string {
  return process.env.PANEL_ACCESS_PASSWORD?.trim() ?? "";
}

export function isPasswordConfigured(): boolean {
  return getConfiguredPassword().length > 0;
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export function timingSafeEqualsSecret(candidate: string, expected: string): boolean {
  if (!expected) return false;
  const a = sha256Buffer(candidate);
  const b = sha256Buffer(expected);
  return crypto.timingSafeEqual(a, b);
}

export function verifyCorporatePassword(input: string): boolean {
  const configured = getConfiguredPassword();
  // Fail-closed: never allow login when PANEL_ACCESS_PASSWORD is unset
  if (!configured) return false;
  return timingSafeEqualsSecret(input, configured);
}

/**
 * Derives a deterministic 32-byte HMAC signing key from PANEL_ACCESS_PASSWORD using scrypt.
 * Changing PANEL_ACCESS_PASSWORD automatically invalidates all existing session cookies
 * without placing any password hash/fingerprint in the token payload.
 */
function deriveSigningKey(password: string): Buffer {
  const keyHashHex = sha256Buffer(password).toString("hex");
  const cached = globalAuthState.__tcDerivedKeyCache;
  if (cached && cached.keyHashHex === keyHashHex) {
    return cached.signingKey;
  }

  const signingKey = crypto.scryptSync(password, SIGNING_KEY_SALT, 32, {
    N: 16384,
    r: 8,
    p: 1,
  });
  globalAuthState.__tcDerivedKeyCache = { keyHashHex, signingKey };
  return signingKey;
}

function signTokenPayload(encodedPayload: string, password: string): string {
  return crypto
    .createHmac("sha256", deriveSigningKey(password))
    .update(encodedPayload, "utf8")
    .digest("base64url");
}

export function createSessionToken(): { token: string; jti: string; exp: number } {
  const password = getConfiguredPassword();
  if (!password) {
    throw new Error("PANEL_ACCESS_PASSWORD não configurada.");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + SESSION_MAX_AGE_SECONDS;
  const jti = crypto.randomBytes(18).toString("base64url");
  const payload: SessionPayload = {
    jti,
    iat: nowSec,
    exp,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signTokenPayload(encoded, password);
  return { token: `${encoded}.${sig}`, jti, exp };
}

export function parseAndVerifySignature(token: string): SessionPayload | null {
  const password = getConfiguredPassword();
  if (!password) return null;

  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;

  const expectedSig = signTokenPayload(encoded, password);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const raw = Buffer.from(encoded, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as Partial<SessionPayload>;
    if (
      typeof parsed.jti !== "string" ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (parsed.exp <= nowSec) return null;

    return { jti: parsed.jti, iat: parsed.iat, exp: parsed.exp };
  } catch {
    return null;
  }
}

export type RevocationLookupFn = (jti: string) => Promise<boolean>;

async function defaultIsJtiRevokedInDb(jti: string): Promise<boolean> {
  const rows = await sql<{ jti: string }>(
    "SELECT jti FROM tc_revoked_sessions WHERE jti = $1 AND expires_at > NOW() LIMIT 1",
    [jti]
  );
  return rows.length > 0;
}

/**
 * Checks whether a session JTI has been revoked in PostgreSQL.
 * Strictly FAIL-CLOSED: any database error treats the session as revoked/invalid.
 */
async function isJtiRevoked(
  jti: string,
  lookup: RevocationLookupFn = defaultIsJtiRevokedInDb
): Promise<boolean> {
  try {
    return await lookup(jti);
  } catch {
    return true;
  }
}

/**
 * Persists session revocation in PostgreSQL. Throws if persistence fails so the caller
 * never silently reports logout revocation as succeeded when the DB is unavailable.
 */
export async function revokeSessionToken(token: string | undefined): Promise<void> {
  if (!token) return;
  const payload = parseAndVerifySignature(token);
  if (!payload) return;

  await sql(
    `INSERT INTO tc_revoked_sessions (jti, expires_at)
     VALUES ($1, to_timestamp($2))
     ON CONFLICT (jti) DO NOTHING`,
    [payload.jti, payload.exp]
  );
  await sql("DELETE FROM tc_revoked_sessions WHERE expires_at <= NOW()").catch(() => {});
}

export async function verifySessionToken(
  token: string | undefined,
  revocationLookup?: RevocationLookupFn
): Promise<SessionPayload | null> {
  if (!token) return null;
  const payload = parseAndVerifySignature(token);
  if (!payload) return null;
  if (await isJtiRevoked(payload.jti, revocationLookup)) return null;
  return payload;
}

export function extractSessionCookieFromRequest(request: Request): string | undefined {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return undefined;
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) continue;
    const key = pair.slice(0, eqIdx).trim();
    if (key === SESSION_COOKIE_NAME) {
      return decodeURIComponent(pair.slice(eqIdx + 1).trim());
    }
  }
  return undefined;
}

export async function verifyRequestSession(request: Request): Promise<SessionPayload | null> {
  const token = extractSessionCookieFromRequest(request);
  return verifySessionToken(token);
}

export async function verifyServerComponentSession(): Promise<SessionPayload | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE_NAME)?.value;
  return verifySessionToken(token);
}

/**
 * Determines whether the incoming request arrived over HTTPS (including behind reverse proxies).
 */
export function isHttpsRequest(request: Request): boolean {
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (proto === "https") return true;
  if (proto === "http") return false;
  return request.url.startsWith("https://");
}

/**
 * Reverse-proxy-safe Anti-CSRF guard (compatible with apps.grok.bot):
 * - NEVER compares Origin against internal Host header.
 * - Requires custom header X-Phenix-Request: 1.
 * - When Sec-Fetch-Site is present, requires strictly "same-origin".
 * - Rejects Origin: null and checks Origin/Referer consistency when both are present.
 */
export function verifyCsrfHeaders(request: Request): { ok: true } | { ok: false; reason: string } {
  const customHeader = request.headers.get("x-phenix-request");
  if (customHeader !== "1") {
    return { ok: false, reason: "Cabeçalho X-Phenix-Request ausente ou inválido." };
  }

  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin") {
    return { ok: false, reason: "Requisição cross-site bloqueada (Sec-Fetch-Site)." };
  }

  const origin = request.headers.get("origin")?.trim();
  if (origin === "null") {
    return { ok: false, reason: "Origin nulo não permitido." };
  }

  const referer = request.headers.get("referer")?.trim();
  if (origin && referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (refOrigin !== origin) {
        return { ok: false, reason: "Inconsistência entre Origin e Referer." };
      }
    } catch {
      return { ok: false, reason: "Referer malformado." };
    }
  }

  return { ok: true };
}

/**
 * Uses only the last X-Forwarded-For hop (typically appended by the hosting reverse proxy).
 * Does NOT trust the first hop / X-Real-IP / CF-Connecting-IP (client-spoofable).
 * Maps into a fixed bucket id so the lockout table cannot grow without bound.
 */
export function getTrustedProxyHop(request: Request): string {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return "unknown";
}

export function getLoginClientScopeKey(request: Request): string {
  const hop = getTrustedProxyHop(request);
  const digest = sha256Buffer(`login-bucket-v2:${hop}`).toString("hex");
  const bucket = Number(BigInt(`0x${digest.slice(0, 8)}`) % BigInt(LOGIN_CLIENT_BUCKET_COUNT));
  return `bucket:${bucket}`;
}

export function progressiveLoginDelayMs(globalFailures: number): number {
  if (globalFailures < GLOBAL_FAILURES_BEFORE_THROTTLE) {
    return BASE_LOGIN_FAILURE_DELAY_MS * Math.max(1, Math.min(3, globalFailures || 1));
  }
  const over = globalFailures - GLOBAL_FAILURES_BEFORE_THROTTLE + 1;
  return BASE_LOGIN_FAILURE_DELAY_MS * Math.min(20, 3 + over);
}

function lockedRetryAfterSec(lockedUntil: string | null | undefined): number | null {
  if (!lockedUntil) return null;
  const lockedMs = new Date(lockedUntil).getTime();
  const nowMs = Date.now();
  if (!Number.isFinite(lockedMs) || lockedMs <= nowMs) return null;
  return Math.max(1, Math.ceil((lockedMs - nowMs) / 1000));
}

/**
 * Cheap read-only peek for a bucket hard-lock (no writes). Fail-closed if DB is down.
 */
export async function peekClientLoginLockout(
  scopeKey: string
): Promise<{ allowed: true } | { allowed: false; retryAfterSec: number }> {
  const rows = await sql<{ locked_until: string | null }>(
    `SELECT locked_until::text
     FROM tc_auth_lockout
     WHERE scope_key = $1
     LIMIT 1`,
    [scopeKey]
  );
  const retryAfterSec = lockedRetryAfterSec(rows[0]?.locked_until);
  if (retryAfterSec !== null) {
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true };
}

/** @deprecated Prefer peekClientLoginLockout / runAtomicLoginAttempt */
export async function checkGlobalLoginLockout(
  scopeKey: string
): Promise<{ allowed: true } | { allowed: false; retryAfterSec: number }> {
  return peekClientLoginLockout(scopeKey);
}

async function ensureLockoutRow(tx: SqlExecutor, scopeKey: string): Promise<void> {
  await tx(
    `INSERT INTO tc_auth_lockout (scope_key, failed_count, window_started_at, locked_until, updated_at)
     VALUES ($1, 0, NOW(), NULL, NOW())
     ON CONFLICT (scope_key) DO NOTHING`,
    [scopeKey]
  );
}

async function readLockoutForUpdate(
  tx: SqlExecutor,
  scopeKey: string
): Promise<{ failedCount: number; lockedUntil: string | null; windowStartedAt: string | null }> {
  const rows = await tx<{
    failed_count: string;
    locked_until: string | null;
    window_started_at: string | null;
  }>(
    `SELECT failed_count::text, locked_until::text, window_started_at::text
     FROM tc_auth_lockout
     WHERE scope_key = $1
     FOR UPDATE`,
    [scopeKey]
  );
  return {
    failedCount: Number(rows[0]?.failed_count ?? "0"),
    lockedUntil: rows[0]?.locked_until ?? null,
    windowStartedAt: rows[0]?.window_started_at ?? null,
  };
}

async function pruneAuthLockoutRows(tx: SqlExecutor): Promise<void> {
  // Clear expired bucket locks and drop stale idle bucket rows (globals are reset, not deleted).
  await tx(
    `UPDATE tc_auth_lockout
     SET failed_count = 0, locked_until = NULL, window_started_at = NOW(), updated_at = NOW()
     WHERE scope_key LIKE 'bucket:%'
       AND locked_until IS NOT NULL
       AND locked_until < NOW()`
  );
  await tx(
    `DELETE FROM tc_auth_lockout
     WHERE scope_key LIKE 'bucket:%'
       AND (locked_until IS NULL OR locked_until < NOW())
       AND updated_at < NOW() - INTERVAL '2 hours'
       AND failed_count = 0`
  );
  // Drop any legacy unbounded client:* rows from earlier designs
  await tx(`DELETE FROM tc_auth_lockout WHERE scope_key LIKE 'client:%'`);
}

async function bumpWindowCounter(
  tx: SqlExecutor,
  scopeKey: string,
  windowSeconds: number,
  lockAfterCount: number | null,
  lockSeconds: number
): Promise<{ failedCount: number; lockedUntil: string | null }> {
  const rows = await tx<{ failed_count: string; locked_until: string | null }>(
    `UPDATE tc_auth_lockout
     SET
       failed_count = CASE
         WHEN window_started_at < NOW() - ($2::int * INTERVAL '1 second') THEN 1
         ELSE failed_count + 1
       END,
       window_started_at = CASE
         WHEN window_started_at < NOW() - ($2::int * INTERVAL '1 second') THEN NOW()
         ELSE window_started_at
       END,
       locked_until = CASE
         WHEN $3::bigint IS NULL THEN NULL
         WHEN (
           CASE
             WHEN window_started_at < NOW() - ($2::int * INTERVAL '1 second') THEN 1
             ELSE failed_count + 1
           END
         ) >= $3::bigint
           THEN NOW() + ($4::int * INTERVAL '1 second')
         ELSE locked_until
       END,
       updated_at = NOW()
     WHERE scope_key = $1
     RETURNING failed_count::text, locked_until::text`,
    [
      scopeKey,
      windowSeconds,
      lockAfterCount === null ? null : String(lockAfterCount),
      lockSeconds,
    ]
  );
  return {
    failedCount: Number(rows[0]?.failed_count ?? "1"),
    lockedUntil: rows[0]?.locked_until ?? null,
  };
}

/**
 * Atomic login gate: fixed client bucket + global failure/rate rows under FOR UPDATE.
 * - Bucket may hard-lock for LOGIN_LOCKOUT_SECONDS after MAX_LOGIN_FAILURES (not panel-wide).
 * - Global never hard-locks the panel; after GLOBAL_FAILURES_BEFORE_THROTTLE failures it
 *   enforces progressive delay and GLOBAL_MAX_ATTEMPTS_PER_MINUTE.
 * - Authenticated sessions are unaffected (this only gates /api/auth/login).
 */
export async function runAtomicLoginAttempt(
  bucketScopeKey: string,
  passwordOk: boolean
): Promise<LoginAttemptOutcome> {
  if (!bucketScopeKey.startsWith("bucket:")) {
    throw new Error("Escopo de login inválido.");
  }

  return withTransaction(async (tx) => {
    await pruneAuthLockoutRows(tx);

    // Lock order is fixed to avoid deadlocks
    await ensureLockoutRow(tx, GLOBAL_LOGIN_FAIL_SCOPE);
    await ensureLockoutRow(tx, GLOBAL_LOGIN_RATE_SCOPE);
    await ensureLockoutRow(tx, bucketScopeKey);

    const failGlobal = await readLockoutForUpdate(tx, GLOBAL_LOGIN_FAIL_SCOPE);
    const rateGlobal = await readLockoutForUpdate(tx, GLOBAL_LOGIN_RATE_SCOPE);
    const bucket = await readLockoutForUpdate(tx, bucketScopeKey);

    const bucketLocked = lockedRetryAfterSec(bucket.lockedUntil);
    if (bucketLocked !== null) {
      return {
        status: "locked" as const,
        retryAfterSec: bucketLocked,
        failedCount: bucket.failedCount,
        delayMs: progressiveLoginDelayMs(failGlobal.failedCount),
      };
    }

    // Refresh global failure window if expired (without increment yet)
    let globalFailCount = failGlobal.failedCount;
    if (failGlobal.windowStartedAt) {
      const started = new Date(failGlobal.windowStartedAt).getTime();
      if (Number.isFinite(started) && Date.now() - started > LOGIN_WINDOW_SECONDS * 1000) {
        globalFailCount = 0;
      }
    }

    // Rate window: reset if older than 60s
    let rateCount = rateGlobal.failedCount;
    let rateWindowAgeSec = 0;
    if (rateGlobal.windowStartedAt) {
      const started = new Date(rateGlobal.windowStartedAt).getTime();
      if (Number.isFinite(started)) {
        rateWindowAgeSec = Math.max(0, Math.floor((Date.now() - started) / 1000));
        if (rateWindowAgeSec >= GLOBAL_RATE_WINDOW_SECONDS) {
          rateCount = 0;
        }
      }
    }

    const throttleActive = globalFailCount >= GLOBAL_FAILURES_BEFORE_THROTTLE;
    if (throttleActive && rateCount >= GLOBAL_MAX_ATTEMPTS_PER_MINUTE) {
      const retryAfterSec = Math.max(1, GLOBAL_RATE_WINDOW_SECONDS - rateWindowAgeSec);
      return {
        status: "throttled" as const,
        retryAfterSec,
        failedCount: globalFailCount,
        delayMs: progressiveLoginDelayMs(globalFailCount),
      };
    }

    // Count this password attempt toward the global per-minute budget (no hard panel lock)
    const rateAfter = await bumpWindowCounter(
      tx,
      GLOBAL_LOGIN_RATE_SCOPE,
      GLOBAL_RATE_WINDOW_SECONDS,
      null,
      0
    );

    if (passwordOk) {
      await tx(
        `UPDATE tc_auth_lockout
         SET failed_count = 0, locked_until = NULL, window_started_at = NOW(), updated_at = NOW()
         WHERE scope_key = $1`,
        [bucketScopeKey]
      );
      await tx(
        `UPDATE tc_auth_lockout
         SET failed_count = 0, locked_until = NULL, window_started_at = NOW(), updated_at = NOW()
         WHERE scope_key = $1`,
        [GLOBAL_LOGIN_FAIL_SCOPE]
      );
      return { status: "allowed" as const, delayMs: 0 };
    }

    const bucketAfter = await bumpWindowCounter(
      tx,
      bucketScopeKey,
      LOGIN_WINDOW_SECONDS,
      MAX_LOGIN_FAILURES,
      LOGIN_LOCKOUT_SECONDS
    );
    const failAfter = await bumpWindowCounter(
      tx,
      GLOBAL_LOGIN_FAIL_SCOPE,
      LOGIN_WINDOW_SECONDS,
      null,
      0
    );

    const retryAfterSec = lockedRetryAfterSec(bucketAfter.lockedUntil) ?? 0;
    const delayMs = progressiveLoginDelayMs(failAfter.failedCount);

    // If we just crossed the global rate ceiling on this failure, prefer throttled messaging
    if (
      failAfter.failedCount >= GLOBAL_FAILURES_BEFORE_THROTTLE &&
      rateAfter.failedCount >= GLOBAL_MAX_ATTEMPTS_PER_MINUTE
    ) {
      return {
        status: "throttled" as const,
        retryAfterSec: GLOBAL_RATE_WINDOW_SECONDS,
        failedCount: failAfter.failedCount,
        delayMs,
      };
    }

    return {
      status: "rejected" as const,
      failedCount: bucketAfter.failedCount,
      locked: retryAfterSec > 0,
      retryAfterSec,
      delayMs,
    };
  });
}

/** @deprecated Prefer runAtomicLoginAttempt */
export async function recordGlobalLoginFailure(
  scopeKey: string
): Promise<{ failedCount: number; locked: boolean; retryAfterSec: number }> {
  const outcome = await runAtomicLoginAttempt(scopeKey, false);
  if (outcome.status === "locked" || outcome.status === "throttled") {
    return {
      failedCount: outcome.failedCount,
      locked: outcome.status === "locked",
      retryAfterSec: outcome.retryAfterSec,
    };
  }
  if (outcome.status === "rejected") {
    return {
      failedCount: outcome.failedCount,
      locked: outcome.locked,
      retryAfterSec: outcome.retryAfterSec,
    };
  }
  return { failedCount: 0, locked: false, retryAfterSec: 0 };
}

export async function clearClientLoginFailures(scopeKey: string): Promise<void> {
  await sql("DELETE FROM tc_auth_lockout WHERE scope_key = $1", [scopeKey]);
}

/** @deprecated Prefer clearClientLoginFailures */
export async function clearGlobalLoginFailures(scopeKey: string): Promise<void> {
  await clearClientLoginFailures(scopeKey);
}

export async function applyFailureDelay(failedCountOrMs = 1): Promise<void> {
  // Prefer explicit ms when large; otherwise treat as failedCount steps.
  const ms =
    failedCountOrMs >= 50
      ? failedCountOrMs
      : progressiveLoginDelayMs(Math.max(1, Math.floor(failedCountOrMs)));
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when Authorization has a non-empty Bearer token (value never logged). */
export function hasAuthorizationBearer(request: Request): boolean {
  return extractBearerToken(request) !== null;
}

function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match) return null;
  const candidate = match[1].trim();
  return candidate.length > 0 ? candidate : null;
}

/** Timing-safe Bearer check against any configured secret (empty entries skipped). */
function verifyBearerAgainstSecrets(request: Request, secrets: string[]): boolean {
  const candidate = extractBearerToken(request);
  if (!candidate) return false;
  const configured = secrets.map((s) => s.trim()).filter((s) => s.length > 0);
  for (const secret of configured) {
    if (timingSafeEqualsSecret(candidate, secret)) return true;
  }
  return false;
}

/**
 * Server-to-server auth for sync / CB status.
 * Accepts TC_CRON_SECRET or TC_IMPORT_SECRET (same secret often used in external schedulers).
 */
export function verifyCronBearer(request: Request): boolean {
  return verifyBearerAgainstSecrets(request, [
    process.env.TC_CRON_SECRET ?? "",
    process.env.TC_IMPORT_SECRET ?? "",
  ]);
}

/**
 * Server-to-server auth for historical XLS import.
 * Prefers TC_IMPORT_SECRET; falls back to TC_CRON_SECRET / JORNADA_CRON_SECRET.
 */
export function verifyImportBearer(request: Request): boolean {
  return verifyBearerAgainstSecrets(request, [
    process.env.TC_IMPORT_SECRET ?? "",
    process.env.TC_CRON_SECRET ?? "",
    process.env.JORNADA_CRON_SECRET ?? "",
  ]);
}

const importRateState = globalThis as unknown as {
  __tcImportRateBuckets?: Record<string, { windowStartMs: number; count: number }>;
};

/**
 * Simple process-local rate limit for import API (defense in depth on serverless).
 * Use separate `bucket` keys for authenticated vs unauthenticated traffic.
 */
export function consumeImportRateLimit(
  limitPerMinute = 40,
  bucket = "default"
): { ok: true } | { ok: false; retryAfterSec: number } {
  const now = Date.now();
  const buckets = importRateState.__tcImportRateBuckets ?? {};
  const state = buckets[bucket] ?? { windowStartMs: now, count: 0 };
  if (now - state.windowStartMs >= 60_000) {
    state.windowStartMs = now;
    state.count = 0;
  }
  state.count += 1;
  buckets[bucket] = state;
  importRateState.__tcImportRateBuckets = buckets;
  if (state.count > limitPerMinute) {
    const retryAfterSec = Math.max(1, Math.ceil((60_000 - (now - state.windowStartMs)) / 1000));
    return { ok: false, retryAfterSec };
  }
  return { ok: true };
}

export function jsonNoStore(data: unknown, init?: ResponseInit): NextResponse {
  const res = NextResponse.json(data, init);
  res.headers.set("Cache-Control", "no-store, private");
  res.headers.set("Pragma", "no-cache");
  res.headers.set("Vary", "Cookie");
  return res;
}
