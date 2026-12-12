import {
  jsonNoStore,
  verifyCronBearer,
  verifyCsrfHeaders,
  verifyRequestSession,
} from "@/lib/auth";
import {
  getCbCollectionStatus,
  recordCbLagMeta,
  runGuardedSync,
} from "@/lib/sync-service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET — status leve da coleta CB (Bearer cron). Usado pelo Actions para medir lag
 * e abrir alerta sem disparar sync completo.
 */
export async function GET(request: Request) {
  if (!verifyCronBearer(request)) {
    return jsonNoStore({ error: "Autenticação necessária." }, { status: 401 });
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

export async function POST(request: Request) {
  // Option 1: External 24/7 cron authenticated with TC_CRON_SECRET Bearer token (server-to-server, no browser CSRF)
  const isCron = verifyCronBearer(request);

  if (!isCron) {
    // Option 2: Authenticated operator session + strict anti-CSRF headers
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
    });
  } catch {
    return jsonNoStore(
      { error: "Erro interno ao executar sincronização com a TrucksControl." },
      { status: 500 }
    );
  }
}
