import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { sql } from "./db";

export const SESSION_COOKIE_NAME = "phenix_tc_session";
export const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60; // 12 hours

export const GLOBAL_AUTH_LOCKOUT_SCOPE = "panel_password_global";
export const MAX_GLOBAL_LOGIN_FAILURES = 5;
export const LOGIN_WINDOW_SECONDS = 15 * 60; // 15 minutes
export const LOGIN_LOCKOUT_SECONDS = 15 * 60; // 15 minutes
const BASE_LOGIN_FAILURE_DELAY_MS = 350;
const SIGNING_KEY_SALT = "phenix-tc-session-kdf-v2";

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
 * Checks global PostgreSQL-persisted login lockout (shared across all serverless instances).
 * Does NOT trust client-supplied IP headers. Throws if the DB is unavailable (fail-closed).
 */
export async function checkGlobalLoginLockout(
  scopeKey: string = GLOBAL_AUTH_LOCKOUT_SCOPE
): Promise<{ allowed: true } | { allowed: false; retryAfterSec: number }> {
  const rows = await sql<{ locked_until: string | null }>(
    `SELECT locked_until::text
     FROM tc_auth_lockout
     WHERE scope_key = $1
     LIMIT 1`,
    [scopeKey]
  );

  const lockedUntil = rows[0]?.locked_until;
  if (lockedUntil) {
    const lockedMs = new Date(lockedUntil).getTime();
    const nowMs = Date.now();
    if (Number.isFinite(lockedMs) && lockedMs > nowMs) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((lockedMs - nowMs) / 1000)),
      };
    }
  }

  return { allowed: true };
}

/**
 * Atomically records a failed login attempt in PostgreSQL under the global scope.
 * After MAX_GLOBAL_LOGIN_FAILURES within LOGIN_WINDOW_SECONDS, locks out for LOGIN_LOCKOUT_SECONDS.
 */
export async function recordGlobalLoginFailure(
  scopeKey: string = GLOBAL_AUTH_LOCKOUT_SCOPE
): Promise<{ failedCount: number; locked: boolean; retryAfterSec: number }> {
  const rows = await sql<{ failed_count: string; locked_until: string | null }>(
    `INSERT INTO tc_auth_lockout (scope_key, failed_count, window_started_at, locked_until, updated_at)
     VALUES (
       $1,
       1,
       NOW(),
       CASE WHEN 1 >= $2::bigint THEN NOW() + ($4::int * INTERVAL '1 second') ELSE NULL END,
       NOW()
     )
     ON CONFLICT (scope_key) DO UPDATE SET
       failed_count = CASE
         WHEN tc_auth_lockout.window_started_at < NOW() - ($3::int * INTERVAL '1 second')
              AND (tc_auth_lockout.locked_until IS NULL OR tc_auth_lockout.locked_until < NOW())
           THEN 1
         ELSE tc_auth_lockout.failed_count + 1
       END,
       window_started_at = CASE
         WHEN tc_auth_lockout.window_started_at < NOW() - ($3::int * INTERVAL '1 second')
              AND (tc_auth_lockout.locked_until IS NULL OR tc_auth_lockout.locked_until < NOW())
           THEN NOW()
         ELSE tc_auth_lockout.window_started_at
       END,
       locked_until = CASE
         WHEN (
           CASE
             WHEN tc_auth_lockout.window_started_at < NOW() - ($3::int * INTERVAL '1 second')
                  AND (tc_auth_lockout.locked_until IS NULL OR tc_auth_lockout.locked_until < NOW())
               THEN 1
             ELSE tc_auth_lockout.failed_count + 1
           END
         ) >= $2::bigint
           THEN NOW() + ($4::int * INTERVAL '1 second')
         ELSE NULL
       END,
       updated_at = NOW()
     RETURNING failed_count::text, locked_until::text`,
    [scopeKey, String(MAX_GLOBAL_LOGIN_FAILURES), LOGIN_WINDOW_SECONDS, LOGIN_LOCKOUT_SECONDS]
  );

  const failedCount = Number(rows[0]?.failed_count ?? "1");
  const lockedUntil = rows[0]?.locked_until;
  if (lockedUntil) {
    const lockedMs = new Date(lockedUntil).getTime();
    const nowMs = Date.now();
    if (Number.isFinite(lockedMs) && lockedMs > nowMs) {
      return {
        failedCount,
        locked: true,
        retryAfterSec: Math.max(1, Math.ceil((lockedMs - nowMs) / 1000)),
      };
    }
  }

  return { failedCount, locked: false, retryAfterSec: 0 };
}

export async function clearGlobalLoginFailures(
  scopeKey: string = GLOBAL_AUTH_LOCKOUT_SCOPE
): Promise<void> {
  await sql("DELETE FROM tc_auth_lockout WHERE scope_key = $1", [scopeKey]);
}

export async function applyFailureDelay(failedCount = 1): Promise<void> {
  const step = Math.max(1, Math.min(5, Math.floor(failedCount)));
  await new Promise((resolve) => setTimeout(resolve, BASE_LOGIN_FAILURE_DELAY_MS * step));
}

export function verifyCronBearer(request: Request): boolean {
  const secret = process.env.TC_CRON_SECRET?.trim() ?? "";
  if (!secret) return false;
  const auth = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match) return false;
  return timingSafeEqualsSecret(match[1].trim(), secret);
}

export function jsonNoStore(data: unknown, init?: ResponseInit): NextResponse {
  const res = NextResponse.json(data, init);
  res.headers.set("Cache-Control", "no-store, private");
  res.headers.set("Pragma", "no-cache");
  res.headers.set("Vary", "Cookie");
  return res;
}
