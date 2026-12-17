import {
  hasAuthorizationBearer,
  jsonNoStore,
  verifyCronBearer,
  verifyCsrfHeaders,
  verifyRequestSession,
} from "@/lib/auth";
import {
  getCbCollectionStatus,
  recordCbLagMeta,
  runGuardedSync,
  seedMensagemCbCursor,
} from "@/lib/sync-service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET — status leve da coleta CB (Bearer cron). Usado pelo Actions para medir lag
 * e abrir alerta sem disparar sync completo.
 */
export async function GET(request: Request) {
  if (!verifyCronBearer(request)) {
    return jsonNoStore(
      {
        error: hasAuthorizationBearer(request)
          ? "Bearer inválido. Use TC_CRON_SECRET ou TC_IMPORT_SECRET."
          : "Autenticação necessária.",
      },
      { status: 401 }
    );
  }
  try {
    const status = await getCbCollectionStatus();
    await recordCbLagMeta(status.cbCollectionLagMinutes);
    return jsonNoStore({
      ok: true,
      ...status,
      lastSyncAtIso: status.lastSyncAtIso
        ? status.lastSyncAtIso
        : null,
    });
  } catch {
    return jsonNoStore({ error: "Falha ao ler status da coleta CB." }, { status: 500 });
  }
}

async function tryParseJsonBody(
  request: Request
): Promise<Record<string, unknown> | null> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return null;
  try {
    const raw = await request.json();
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
  } catch {
    // corpo vazio / inválido — sync normal segue sem action
  }
  return null;
}

export async function POST(request: Request) {
  // Option 1: External 24/7 cron with Bearer (TC_CRON_SECRET ou TC_IMPORT_SECRET; server-to-server, no browser CSRF)
  const isCron = verifyCronBearer(request);

  const body = await tryParseJsonBody(request);
  const action = typeof body?.action === "string" ? body.action : null;

  // Ops: seed do cursor RequestMensagemCB — SOMENTE Bearer cron (nunca sessão browser).
  if (action === "seed_cb_cursor") {
    if (!isCron) {
      if (hasAuthorizationBearer(request)) {
        return jsonNoStore(
          { error: "Bearer inválido. Use TC_CRON_SECRET ou TC_IMPORT_SECRET." },
          { status: 401 }
        );
      }
      return jsonNoStore(
        {
          error:
            "seed_cb_cursor exige Authorization: Bearer (TC_CRON_SECRET ou TC_IMPORT_SECRET).",
        },
        { status: 401 }
      );
    }

    const ultimoMidRaw = body?.ultimoMid;
    const clearCooldown =
      body?.clearCooldown === undefined ? true : Boolean(body.clearCooldown);
    const reason =
      typeof body?.reason === "string" ? body.reason : undefined;

    try {
      const seeded = await seedMensagemCbCursor(
        typeof ultimoMidRaw === "string" || typeof ultimoMidRaw === "number"
          ? ultimoMidRaw
          : "",
        { clearCooldown, reason }
      );
      const status = await getCbCollectionStatus();
      return jsonNoStore({
        ok: true,
        action: "seed_cb_cursor",
        previousUltimoMid: seeded.previousUltimoMid,
        newUltimoMid: seeded.newUltimoMid,
        clearCooldown,
        ultimoMid: status.ultimoMid,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Falha ao seedar cursor CB.";
      const badInput = message.includes("ultimoMid inválido");
      return jsonNoStore(
        { error: message },
        { status: badInput ? 400 : 500 }
      );
    }
  }

  if (!isCron) {
    // Present but wrong Bearer → 401 (do not fall through to CSRF 403)
    if (hasAuthorizationBearer(request)) {
      return jsonNoStore(
        { error: "Bearer inválido. Use TC_CRON_SECRET ou TC_IMPORT_SECRET." },
        { status: 401 }
      );
    }
    // Option 2: Authenticated operator session + strict anti-CSRF headers (unchanged when no Bearer)
    const csrf = verifyCsrfHeaders(request);
    if (!csrf.ok) {
      return jsonNoStore({ error: csrf.reason }, { status: 403 });
    }
    const session = await verifyRequestSession(request);
    if (!session) {
      return jsonNoStore({ error: "Autenticação necessária." }, { status: 401 });
    }
  }

  try {
    const result = await runGuardedSync({ timeBudgetMs: 45_000 });
    const status = await getCbCollectionStatus();
    await recordCbLagMeta(status.cbCollectionLagMinutes);
    return jsonNoStore({
      ok: true,
      authSource: isCron ? "cron" : "session",
      mode: result.mode,
      executedAtIso: result.executedAtIso,
      lockAcquired: result.lockAcquired,
      fleetGateOpen: result.fleetGateOpen,
      ran: result.ran,
      skipped: result.skipped,
      errors: result.errors.map((e) => ({ endpoint: e.endpoint, code: e.code })),
      messagesInserted: result.messagesInserted,
      cbCollectionLagMinutes: status.cbCollectionLagMinutes,
      cbCollectionLagWarning: status.cbCollectionLagWarning,
      ultimoMid: status.ultimoMid,
      cbAnomaly: Boolean(result.cbAnomaly),
      cbAnomalyReasons: result.cbAnomalyReasons ?? [],
      cbAnomalyRetries: result.cbAnomalyRetries ?? 0,
      cbAnomalyPersisted: Boolean(result.cbAnomalyPersisted),
    });
  } catch {
    return jsonNoStore(
      { error: "Erro interno ao executar sincronização com a TrucksControl." },
      { status: 500 }
    );
  }
}
