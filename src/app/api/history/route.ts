import { jsonNoStore, verifyRequestSession } from "@/lib/auth";
import { formatIsoBrt } from "@/lib/date-brt";
import {
  computeHistorySummary,
  countHistoryMessages,
  fetchHistoryPage,
  parseHistoryFilters,
  parsePageParams,
} from "@/lib/history";
import { maskDriverName } from "@/lib/plate-utils";
import { ensureDataReady, syncIfNeeded } from "@/lib/sync-service";
import type { HistoryResponse } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const session = await verifyRequestSession(request);
  if (!session) {
    return jsonNoStore({ error: "Autenticação necessária." }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const parsed = parseHistoryFilters(searchParams);
    if (!parsed.ok) {
      return jsonNoStore({ error: parsed.error }, { status: 400 });
    }

    const maskLgpd = searchParams.get("maskLgpd") !== "0";
    const { limit, cursorDt, cursorMid } = parsePageParams(searchParams);
    const includeSummary = searchParams.get("summary") !== "0";

    const mode = await ensureDataReady();
    if (mode === "live" && !cursorDt) {
      await syncIfNeeded({ timeBudgetMs: 12_000 }).catch(() => null);
    }

    const [countRes, pageRes, summaryRes] = await Promise.all([
      countHistoryMessages(parsed.filters),
      fetchHistoryPage(parsed.filters, limit, cursorDt, cursorMid),
      includeSummary && !cursorDt
        ? computeHistorySummary(parsed.filters)
        : Promise.resolve(null),
    ]);

    if (!countRes.ok) {
      return jsonNoStore({ error: countRes.error }, { status: 400 });
    }
    if (!pageRes.ok) {
      return jsonNoStore({ error: pageRes.error }, { status: 400 });
    }
    if (summaryRes && !summaryRes.ok) {
      return jsonNoStore({ error: summaryRes.error }, { status: 400 });
    }

    const rows = maskLgpd
      ? pageRes.rows.map((r) => ({
          ...r,
          motNome: maskDriverName(r.motNome),
        }))
      : pageRes.rows;

    let summary = summaryRes && summaryRes.ok ? summaryRes.summary : null;
    if (summary && maskLgpd) {
      summary = {
        ...summary,
        drivers: summary.drivers.map((d) => maskDriverName(d) ?? d),
        driverChanges: summary.driverChanges.map((c) => ({
          ...c,
          motNome: maskDriverName(c.motNome),
        })),
      };
    }

    // When paginating without recomputing summary, return a minimal stub
    if (!summary) {
      summary = {
        startIso: formatIsoBrt(parsed.filters.startDate),
        endIso: formatIsoBrt(parsed.filters.endDate),
        firstMessageIso: null,
        lastMessageIso: null,
        messageCount: countRes.total,
        vehicleCount: 0,
        plates: parsed.filters.plates,
        drivers: [],
        driverChangesCount: 0,
        driverChanges: [],
        macrosCount: 0,
        offlineCount: 0,
        evt54Count: 0,
        stopEvents: 0,
        idleSeconds: 0,
        idleHours: 0,
        movingSeconds: 0,
        movingHours: 0,
        deltaOdmKm: 0,
        avgMovingSpeedKmh: 0,
        maxSpeedKmh: 0,
        summaryTruncated: false,
        maxGapMinutes: 15,
      };
    }

    const response: HistoryResponse = {
      mode,
      generatedAtIso: formatIsoBrt(new Date()),
      maskLgpd,
      totalMatching: countRes.total,
      truncatedTotal: Boolean(summary.summaryTruncated),
      pageSize: limit,
      nextCursor: pageRes.nextCursor,
      hasMore: Boolean(pageRes.nextCursor),
      summary,
      rows,
    };

    return jsonNoStore(response);
  } catch {
    return jsonNoStore(
      { error: "Não foi possível consultar o histórico solicitado." },
      { status: 500 }
    );
  }
}
