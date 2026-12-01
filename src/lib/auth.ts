import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { sql } from "./db";

export const SESSION_COOKIE_NAME = "phenix_tc_session";
export const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60; // 12 hours

const MAX_LOGIN_FAILURES_PER_IP = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_FAILURE_DELAY_MS = 350;

interface SessionPayload {
  jti: string;
  iat: number;
  exp: number;
  pw: string;
}

const globalAuthState = globalThis as unknown as {
  __tcRevokedJtis?: Map<string, number>;
  __tcIpFailures?: Map<string, number[]>;
};

function getRevokedCache(): Map<string, number> {
  globalAuthState.__tcRevokedJtis ??= new Map<string, number>();
  return globalAuthState.__tcRevokedJtis;
}

function getIpFailuresMap(): Map<string, number[]> {
  globalAuthState.__tcIpFailures ??= new Map<string, number[]>();
  return globalAuthState.__tcIpFailures;
}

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

function deriveSigningKey(password: string): Buffer {
  return crypto
    .createHmac("sha256", "phenix-tc-session-key-v1")
    .update(password, "utf8")
    .digest();
}

function computePasswordFingerprint(password: string): string {
  return crypto
    .createHash("sha256")
    .update(`phenix-tc-pw:${password}`, "utf8")
    .digest("hex")
    .slice(0, 16);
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
    pw: computePasswordFingerprint(password),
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
      typeof parsed.exp !== "number" ||
      typeof parsed.pw !== "string"
    ) {
      return null;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (parsed.exp <= nowSec) return null;

    // Auto-invalidate whenever PANEL_ACCESS_PASSWORD changes
    if (parsed.pw !== computePasswordFingerprint(password)) {
      return null;
    }

    return parsed as SessionPayload;
  } catch {
    return null;
  }
}

async function isJtiRevoked(jti: string): Promise<boolean> {
  const cache = getRevokedCache();
  const nowMs = Date.now();
  const cachedExp = cache.get(jti);
  if (cachedExp !== undefined) {
    if (cachedExp > nowMs) return true;
    cache.delete(jti);
  }

  try {
    const rows = await sql<{ jti: string }>(
      "SELECT jti FROM tc_revoked_sessions WHERE jti = $1 AND expires_at > NOW() LIMIT 1",
      [jti]
    );
    if (rows.length > 0) {
      cache.set(jti, nowMs + 60 * 60 * 1000);
      return true;
    }
  } catch {
    // Fallback to memory cache if DB is momentarily unreachable
  }
  return false;
}

export async function revokeSessionToken(token: string | undefined): Promise<void> {
  if (!token) return;
  const payload = parseAndVerifySignature(token);
  if (!payload) return;

  const expiresAtMs = payload.exp * 1000;
  getRevokedCache().set(payload.jti, expiresAtMs);

  try {
    await sql(
      `INSERT INTO tc_revoked_sessions (jti, expires_at)
       VALUES ($1, to_timestamp($2))
       ON CONFLICT (jti) DO NOTHING`,
      [payload.jti, payload.exp]
    );
    await sql("DELETE FROM tc_revoked_sessions WHERE expires_at <= NOW()");
  } catch {
    // Memory revocation already recorded
  }
}

export async function verifySessionToken(token: string | undefined): Promise<SessionPayload | null> {
  if (!token) return null;
  const payload = parseAndVerifySignature(token);
  if (!payload) return null;
  if (await isJtiRevoked(payload.jti)) return null;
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
 * Extracts client IP from edge proxy headers without relying on spoofable client input.
 * Per-IP rate limiting has NO global cap to avoid cross-IP DoS.
 */
export function getClientIp(request: Request): string {
  const edgeCandidates = [
    request.headers.get("x-vercel-forwarded-for"),
    request.headers.get("cf-connecting-ip"),
    request.headers.get("x-real-ip"),
    request.headers.get("x-forwarded-for"),
  ];
  for (const raw of edgeCandidates) {
    if (!raw) continue;
    const first = raw.split(",")[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  return "local-client";
}

export function checkLoginRateLimit(ip: string): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const map = getIpFailuresMap();
  const now = Date.now();
  const cutoff = now - LOGIN_WINDOW_MS;
  const recent = (map.get(ip) ?? []).filter((ts) => ts > cutoff);

  if (recent.length === 0) {
    map.delete(ip);
    return { allowed: true };
  }

  map.set(ip, recent);
  if (recent.length >= MAX_LOGIN_FAILURES_PER_IP) {
    const oldestInWindow = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldestInWindow + LOGIN_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  return { allowed: true };
}

export function recordLoginFailure(ip: string): void {
  const map = getIpFailuresMap();
  const now = Date.now();
  const cutoff = now - LOGIN_WINDOW_MS;
  const recent = (map.get(ip) ?? []).filter((ts) => ts > cutoff);
  recent.push(now);
  map.set(ip, recent);

  // Bounded cleanup to avoid unbounded memory growth
  if (map.size > 5000) {
    for (const [k, list] of map.entries()) {
      if (list.every((ts) => ts <= cutoff)) map.delete(k);
    }
  }
}

export function clearLoginFailures(ip: string): void {
  getIpFailuresMap().delete(ip);
}

export async function applyFailureDelay(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, LOGIN_FAILURE_DELAY_MS));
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
