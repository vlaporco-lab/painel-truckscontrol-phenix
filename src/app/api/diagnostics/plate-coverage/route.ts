import {
  jsonNoStore,
  verifyCronBearer,
  verifyRequestSession,
} from "@/lib/auth";
import { formatIsoBrt, validateQueryDateRange } from "@/lib/date-brt";
import {
  getFleetMessageFreshness,
  getPlateCoverage,
  parseCoveragePlates,
} from "@/lib/plate-coverage";
import { ensureDataReady } from "@/lib/sync-service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Ops diagnostic: message coverage by plate/day (no driver names, geo, or dMac).
 * Auth: session cookie OR Bearer TC_CRON_SECRET.
 */
export async function GET(request: Request) {
  const isCron = verifyCronBearer(request);
  if (!isCron) {
    const session = await verifyRequestSession(request);
    if (!session) {
      return jsonNoStore({ error: "Autenticação necessária." }, { status: 401 });
    }
  }

  try {
    const { searchParams } = new URL(request.url);
    const plates = parseCoveragePlates(searchParams.get("plates"));
    if (plates.length === 0) {
      return jsonNoStore(
        { error: "Informe plates= (até 20 placas, separadas por vírgula ou quebra de linha)." },
        { status: 400 }
      );
    }

    const defaultStart = "2026-12-01T00:00:00-03:00";
    const defaultEnd = formatIsoBrt(new Date());
    const startRaw = searchParams.get("start")?.trim() || defaultStart;
    const endRaw = searchParams.get("end")?.trim() || defaultEnd;
    const range = validateQueryDateRange(startRaw, endRaw, 31);
    if (!range.ok) {
      return jsonNoStore({ error: range.error }, { status: 400 });
    }

    const mode = await ensureDataReady();
    const [fleet, platesCoverage] = await Promise.all([
      getFleetMessageFreshness(),
      getPlateCoverage(plates, range.startDate.toISOString(), range.endDate.toISOString()),
    ]);

    return jsonNoStore({
      ok: true,
      mode,
      authSource: isCron ? "cron" : "session",
      generatedAtIso: formatIsoBrt(new Date()),
      range: {
        startIso: formatIsoBrt(range.startDate),
        endIso: formatIsoBrt(range.endDate),
      },
      fleet,
      plates: platesCoverage,
    });
  } catch {
    return jsonNoStore(
      { error: "Não foi possível montar o diagnóstico de cobertura por placa." },
      { status: 500 }
    );
  }
}
