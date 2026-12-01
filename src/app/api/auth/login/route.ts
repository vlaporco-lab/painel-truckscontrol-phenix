import {
  applyFailureDelay,
  checkGlobalLoginLockout,
  clearGlobalLoginFailures,
  createSessionToken,
  isHttpsRequest,
  isPasswordConfigured,
  jsonNoStore,
  recordGlobalLoginFailure,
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

  // Global PostgreSQL-persisted lockout (fail-closed if DB is unavailable; never trusts IP headers)
  let limit: { allowed: true } | { allowed: false; retryAfterSec: number };
  try {
    limit = await checkGlobalLoginLockout();
  } catch {
    return jsonNoStore(
      { error: "Serviço de autenticação temporariamente indisponível. Tente novamente em instantes." },
      { status: 503 }
    );
  }

  if (!limit.allowed) {
    const res = jsonNoStore(
      {
        error: `Acesso temporariamente bloqueado após múltiplas tentativas inválidas. Tente novamente em ${Math.ceil(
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
    let failureState = { failedCount: 1, locked: false, retryAfterSec: 0 };
    try {
      failureState = await recordGlobalLoginFailure();
    } catch {
      return jsonNoStore(
        { error: "Serviço de autenticação temporariamente indisponível. Tente novamente em instantes." },
        { status: 503 }
      );
    }

    await applyFailureDelay(failureState.failedCount);

    if (failureState.locked) {
      const res = jsonNoStore(
        {
          error: `Acesso temporariamente bloqueado após múltiplas tentativas inválidas. Tente novamente em ${Math.ceil(
            failureState.retryAfterSec / 60
          )} minuto(s).`,
        },
        { status: 429 }
      );
      res.headers.set("Retry-After", String(failureState.retryAfterSec));
      return res;
    }

    return jsonNoStore({ error: "Senha corporativa incorreta." }, { status: 401 });
  }

  try {
    await clearGlobalLoginFailures();
  } catch {
    return jsonNoStore(
      { error: "Serviço de autenticação temporariamente indisponível. Tente novamente em instantes." },
      { status: 503 }
    );
  }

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
