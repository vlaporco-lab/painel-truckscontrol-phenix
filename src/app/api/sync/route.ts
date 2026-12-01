import {
  jsonNoStore,
  verifyCronBearer,
  verifyCsrfHeaders,
  verifyRequestSession,
} from "@/lib/auth";
import { runGuardedSync } from "@/lib/sync-service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  // Option 1: External 24/7 cron authenticated with TC_CRON_SECRET Bearer token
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
    return jsonNoStore({
      ok: true,
      authSource: isCron ? "cron" : "session",
      ...result,
    });
  } catch {
    return jsonNoStore(
      { error: "Erro interno ao executar sincronização com a TrucksControl." },
      { status: 500 }
    );
  }
}
