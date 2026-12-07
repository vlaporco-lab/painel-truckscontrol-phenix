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

function tooManyAttemptsResponse(retryAfterSec: number, message: string) {
  const res = jsonNoStore({ error: message }, { status: 429 });
  res.headers.set("Retry-After", String(Math.max(1, retryAfterSec)));
  return res;
}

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

  // Cheap read-only peek for bucket hard-lock (no write / no row creation).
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
    return tooManyAttemptsResponse(
      peek.retryAfterSec,
      `Acesso temporariamente limitado após múltiplas tentativas inválidas. Tente novamente em ${Math.ceil(
        peek.retryAfterSec / 60
      )} minuto(s).`
    );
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
    outcome = await runAtomicLoginAttempt(scopeKey, passwordOk);
  } catch {
    return jsonNoStore(
      { error: "Serviço de autenticação temporariamente indisponível. Tente novamente em instantes." },
      { status: 503 }
    );
  }

  if (outcome.status === "locked" || outcome.status === "throttled") {
    await applyFailureDelay(outcome.delayMs);
    return tooManyAttemptsResponse(
      outcome.retryAfterSec,
      outcome.status === "throttled"
        ? `Muitas tentativas de login no momento. Aguarde ${outcome.retryAfterSec} segundo(s) e tente novamente.`
        : `Acesso temporariamente limitado após múltiplas tentativas inválidas. Tente novamente em ${Math.ceil(
            outcome.retryAfterSec / 60
          )} minuto(s).`
    );
  }

  if (outcome.status === "rejected") {
    await applyFailureDelay(outcome.delayMs);
    if (outcome.locked) {
      return tooManyAttemptsResponse(
        outcome.retryAfterSec,
        `Acesso temporariamente limitado após múltiplas tentativas inválidas. Tente novamente em ${Math.ceil(
          outcome.retryAfterSec / 60
        )} minuto(s).`
      );
    }
    return jsonNoStore({ error: "Senha corporativa incorreta." }, { status: 401 });
  }

  // outcome.status === "allowed" — sessions already authenticated are never touched here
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
