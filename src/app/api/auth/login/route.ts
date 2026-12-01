import {
  applyFailureDelay,
  checkLoginRateLimit,
  clearLoginFailures,
  createSessionToken,
  getClientIp,
  isHttpsRequest,
  isPasswordConfigured,
  jsonNoStore,
  recordLoginFailure,
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  verifyCorporatePassword,
  verifyCsrfHeaders,
} from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const csrf = verifyCsrfHeaders(request);
  if (!csrf.ok) {
    return jsonNoStore({ error: csrf.reason }, { status: 403 });
  }

  if (!isPasswordConfigured()) {
    return jsonNoStore(
      {
        error:
          "Acesso bloqueado: a senha corporativa (PANEL_ACCESS_PASSWORD) ainda não está configurada no servidor.",
      },
      { status: 503 }
    );
  }

  const clientIp = getClientIp(request);
  const limit = checkLoginRateLimit(clientIp);
  if (!limit.allowed) {
    const res = jsonNoStore(
      {
        error: `Muitas tentativas inválidas para este endereço. Tente novamente em ${Math.ceil(
          limit.retryAfterSec / 60
        )} minuto(s).`,
      },
      { status: 429 }
    );
    res.headers.set("Retry-After", String(limit.retryAfterSec));
    return res;
  }

  let password = "";
  try {
    const body = (await request.json()) as { password?: unknown };
    if (typeof body?.password === "string") {
      password = body.password;
    }
  } catch {
    return jsonNoStore({ error: "Corpo da requisição inválido." }, { status: 400 });
  }

  if (!password || !verifyCorporatePassword(password)) {
    recordLoginFailure(clientIp);
    await applyFailureDelay();
    return jsonNoStore({ error: "Senha corporativa incorreta." }, { status: 401 });
  }

  clearLoginFailures(clientIp);
  const { token, exp } = createSessionToken();
  const res = jsonNoStore({ authenticated: true, expiresAt: exp });
  res.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: token,
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
  return res;
}
