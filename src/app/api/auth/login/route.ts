import {
  applyFailureDelay,
  createSessionToken,
  getLoginClientScopeKey,
  isHttpsRequest,
  isPasswordConfigured,
  jsonNoStore,
  peekClientLoginLockout,
  runAtomicLoginAttempt,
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

  const scopeKey = getLoginClientScopeKey(request);

  // Cheap read-only peek: already-locked clients exit without a write (pool-friendly).
  let peek: { allowed: true } | { allowed: false; retryAfterSec: number };
  try {
    peek = await peekClientLoginLockout(scopeKey);
  } catch {
    return jsonNoStore(
      { error: "Serviço de autenticação temporariamente indisponível. Tente novamente em instantes." },
      { status: 503 }
    );
  }

  if (!peek.allowed) {
    const res = jsonNoStore(
      {
        error: `Acesso temporariamente bloqueado após múltiplas tentativas inválidas. Tente novamente em ${Math.ceil(
          peek.retryAfterSec / 60
        )} minuto(s).`,
      },
      { status: 429 }
    );
    res.headers.set("Retry-After", String(peek.retryAfterSec));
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

  const passwordOk = Boolean(password) && verifyCorporatePassword(password);

  let outcome;
  try {
    // Atomic FOR UPDATE: verify + record/clear happen under one row lock (no check-then-act race).
    outcome = await runAtomicLoginAttempt(scopeKey, passwordOk);
  } catch {
    return jsonNoStore(
      { error: "Serviço de autenticação temporariamente indisponível. Tente novamente em instantes." },
      { status: 503 }
    );
  }

  if (outcome.status === "locked") {
    const res = jsonNoStore(
      {
        error: `Acesso temporariamente bloqueado após múltiplas tentativas inválidas. Tente novamente em ${Math.ceil(
          outcome.retryAfterSec / 60
        )} minuto(s).`,
      },
      { status: 429 }
    );
    res.headers.set("Retry-After", String(outcome.retryAfterSec));
    return res;
  }

  if (outcome.status === "rejected") {
    await applyFailureDelay(outcome.failedCount);
    if (outcome.locked) {
      const res = jsonNoStore(
        {
          error: `Acesso temporariamente bloqueado após múltiplas tentativas inválidas. Tente novamente em ${Math.ceil(
            outcome.retryAfterSec / 60
          )} minuto(s).`,
        },
        { status: 429 }
      );
      res.headers.set("Retry-After", String(outcome.retryAfterSec));
      return res;
    }
    return jsonNoStore({ error: "Senha corporativa incorreta." }, { status: 401 });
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
