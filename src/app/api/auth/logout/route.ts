import {
  extractSessionCookieFromRequest,
  isHttpsRequest,
  jsonNoStore,
  revokeSessionToken,
  SESSION_COOKIE_NAME,
  verifyCsrfHeaders,
  verifyRequestSession,
} from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const csrf = verifyCsrfHeaders(request);
  if (!csrf.ok) {
    return jsonNoStore({ error: csrf.reason }, { status: 403 });
  }

  const session = await verifyRequestSession(request);
  if (!session) {
    return jsonNoStore({ error: "Sessão ausente ou expirada." }, { status: 401 });
  }

  const rawToken = extractSessionCookieFromRequest(request);
  await revokeSessionToken(rawToken);

  const res = jsonNoStore({ authenticated: false, revoked: true });
  res.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: "",
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: 0,
  });
  return res;
}
