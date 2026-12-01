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
  let revoked = false;
  try {
    await revokeSessionToken(rawToken);
    revoked = true;
  } catch {
    revoked = false;
  }

  const res = revoked
    ? jsonNoStore({ authenticated: false, revoked: true })
    : jsonNoStore(
        {
          authenticated: false,
          revoked: false,
          error: "Não foi possível confirmar a revogação da sessão no banco de dados.",
        },
        { status: 503 }
      );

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
