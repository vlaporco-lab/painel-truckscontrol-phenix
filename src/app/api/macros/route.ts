import { jsonNoStore, verifyRequestSession } from "@/lib/auth";
import { sql } from "@/lib/db";
import {
  applyRowLimit,
  formatIsoBrt,
  getBrtPresetRange,
  MAX_MACRO_FEED_ROWS,
  validateQueryDateRange,
} from "@/lib/date-brt";
import {
  EVT59_DRIVER_LATERAL_JOIN,
  RESOLVED_MOT_ID_SQL,
  RESOLVED_MOT_NOME_SQL,
} from "@/lib/driver-resolution";
import {
  buildMacrosFeedWhere,
  buildMacrosVehicleWhere,
  parseMacrosFeedFilters,
  shouldRestrictByVehicleToFeedActivity,
} from "@/lib/macros-feed-filters";
import {
  ALL_JOURNEY_FUNCTIONS,
  decodeDMac,
  resolveJourneyFunction,
} from "@/lib/phenix-macros";
import { ensureDataReady, syncIfNeeded } from "@/lib/sync-service";
import type {
  JourneyFunction,
  MacroFeedItem,
  MacrosJourneyResponse,
  VehicleJourneySummary,
} from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface MacroDbRow {
  m_id: string;
  vei_id: string;
  placa: string;
  dt: string;
  tp_msg: string | number;
  tfr_id: string | null;
  macro_nm: string | null;
  mot_id: string | null;
  mot_nome: string | null;
  mun: string | null;
  uf: string | null;
  rua: string | null;
  odm: string | null;
  d_mac: string | null;
  evt59: boolean;
}

export async function GET(request: Request) {
  const session = await verifyRequestSession(request);
  if (!session) {
    return jsonNoStore({ error: "Autenticação necessária." }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const defaultRange = getBrtPresetRange("today");

    const startRaw = searchParams.get("start") || defaultRange.startIso;
    const endRaw = searchParams.get("end") || defaultRange.endIso;
    const range = validateQueryDateRange(startRaw, endRaw);
    if (!range.ok) {
      return jsonNoStore({ error: range.error }, { status: 400 });
    }
    const { startDate, endDate } = range;
    const filters = parseMacrosFeedFilters(searchParams);

    const mode = await ensureDataReady();
    if (mode === "live") {
      await syncIfNeeded({ timeBudgetMs: 24_000 }).catch(() => null);
    }

    const feedWhere = buildMacrosFeedWhere(filters);
    const feedParams: unknown[] = [
      startDate.toISOString(),
      endDate.toISOString(),
      ...feedWhere.params,
    ];
    feedParams.push(MAX_MACRO_FEED_ROWS + 1);
    const feedLimitIdx = feedParams.length;

    const vehicleWhere = buildMacrosVehicleWhere(filters);

    const [vehicles, rawMacroRows] = await Promise.all([
      sql<{ vei_id: string; placa: string; mot_atual: string | null }>(
        `SELECT vei_id::text, placa, mot_atual
         FROM tc_vehicles
         WHERE ${vehicleWhere.parts.join(" AND ")}
         ORDER BY placa ASC`,
        vehicleWhere.params
      ),
      sql<MacroDbRow>(
        `SELECT
           m.m_id::text,
           m.vei_id::text,
           v.placa,
           m.dt::text,
           m.tp_msg,
           m.tfr_id::text,
           mi.nm AS macro_nm,
           (${RESOLVED_MOT_ID_SQL})::text AS mot_id,
           (${RESOLVED_MOT_NOME_SQL}) AS mot_nome,
           m.mun,
           m.uf,
           m.rua,
           m.odm::text,
           m.d_mac,
           m.evt59
         FROM tc_messages m
         INNER JOIN tc_vehicles v ON v.vei_id = m.vei_id
         LEFT JOIN tc_macro_items mi ON mi.tfr_id = m.tfr_id
         ${EVT59_DRIVER_LATERAL_JOIN}
         WHERE ${feedWhere.parts.join(" AND ")}
         ORDER BY m.dt DESC
         LIMIT $${feedLimitIdx}`,
        feedParams
      ),
    ]);

    const { items: macroRows, truncated } = applyRowLimit(rawMacroRows, MAX_MACRO_FEED_ROWS);

    const feed: MacroFeedItem[] = macroRows.map((r) => {
      const tpMsg = Number(r.tp_msg);
      const isDriverSwap = tpMsg !== 3 && Boolean(r.evt59);
      const decoded = r.d_mac ? decodeDMac(r.d_mac) : null;
      const tfrId = r.tfr_id ? Number(r.tfr_id) : null;
      const macroName = isDriverSwap
        ? "Autenticação / Troca de Motorista (evt59)"
        : r.macro_nm || decoded?.titulo || (tfrId ? `Macro #${tfrId}` : "Macro de Jornada");
      const funcaoJornada: JourneyFunction = isDriverSwap
        ? "[Sem Função]"
        : resolveJourneyFunction(tfrId, macroName);

      return {
        mId: r.m_id,
        veiId: Number(r.vei_id),
        placa: r.placa,
        dtIso: formatIsoBrt(new Date(r.dt)),
        kind: isDriverSwap ? "troca_motorista" : "macro",
        tfrId,
        macroName,
        funcaoJornada,
        motId: r.mot_id ? Number(r.mot_id) : null,
        motNome: r.mot_nome,
        mun: r.mun,
        uf: r.uf,
        rua: r.rua,
        odm: r.odm ? Number(r.odm) : null,
        dMacRaw: r.d_mac,
        dMac: decoded,
      };
    });

    const nowMs = Date.now();
    const byVehicleMap = new Map<number, VehicleJourneySummary>();
    const restrictToFeed = shouldRestrictByVehicleToFeedActivity(filters);

    if (!restrictToFeed) {
      for (const v of vehicles) {
        byVehicleMap.set(Number(v.vei_id), {
          veiId: Number(v.vei_id),
          placa: v.placa,
          motAtual: v.mot_atual,
          currentFunction: "Sem macro no período",
          currentMacroName: null,
          lastMacroAtIso: null,
          minutesInCurrentState: null,
          macrosCount: 0,
          driverChangesCount: 0,
          mun: null,
          uf: null,
        });
      }
    } else {
      // Keep plate-matched vehicles that also match driver on mot_atual (empty activity ok only for plate)
      for (const v of vehicles) {
        if (!filters.driverRaw) continue;
        const mot = (v.mot_atual || "").toLowerCase();
        if (!mot.includes(filters.driverRaw.toLowerCase())) continue;
        byVehicleMap.set(Number(v.vei_id), {
          veiId: Number(v.vei_id),
          placa: v.placa,
          motAtual: v.mot_atual,
          currentFunction: "Sem macro no período",
          currentMacroName: null,
          lastMacroAtIso: null,
          minutesInCurrentState: null,
          macrosCount: 0,
          driverChangesCount: 0,
          mun: null,
          uf: null,
        });
      }
    }

    // Feed is already ordered DESC, so first macro seen per vehicle is its latest state.
    // Always upsert from feed so driver matches on mot_nome are not dropped.
    for (const item of feed) {
      let summary = byVehicleMap.get(item.veiId);
      if (!summary) {
        summary = {
          veiId: item.veiId,
          placa: item.placa,
          motAtual: item.motNome,
          currentFunction: "Sem macro no período",
          currentMacroName: null,
          lastMacroAtIso: null,
          minutesInCurrentState: null,
          macrosCount: 0,
          driverChangesCount: 0,
          mun: null,
          uf: null,
        };
        byVehicleMap.set(item.veiId, summary);
      }

      if (item.kind === "troca_motorista") {
        summary.driverChangesCount++;
        if (!summary.motAtual && item.motNome) summary.motAtual = item.motNome;
      } else {
        summary.macrosCount++;
        if (!summary.lastMacroAtIso) {
          summary.lastMacroAtIso = item.dtIso;
          summary.currentFunction = item.funcaoJornada;
          summary.currentMacroName = item.macroName;
          summary.mun = item.mun;
          summary.uf = item.uf;
          if (item.motNome) summary.motAtual = item.motNome;
          const dtMs = new Date(item.dtIso).getTime();
          summary.minutesInCurrentState = Number.isFinite(dtMs)
            ? Math.max(0, Math.round((nowMs - dtMs) / 60000))
            : null;
        }
      }
    }

    let byVehicle = Array.from(byVehicleMap.values());
    if (restrictToFeed) {
      byVehicle = byVehicle.filter(
        (v) =>
          v.macrosCount > 0 ||
          v.driverChangesCount > 0 ||
          (Boolean(filters.driverRaw) &&
            (v.motAtual || "").toLowerCase().includes(filters.driverRaw.toLowerCase()) &&
            filters.funcFilter === "all")
      );
    }
    byVehicle.sort((a, b) => a.placa.localeCompare(b.placa, "pt-BR"));

    const distCounts = new Map<JourneyFunction | "Sem macro no período", number>();
    for (const f of ALL_JOURNEY_FUNCTIONS) distCounts.set(f, 0);
    distCounts.set("Sem macro no período", 0);

    for (const v of byVehicle) {
      distCounts.set(v.currentFunction, (distCounts.get(v.currentFunction) ?? 0) + 1);
    }

    const response: MacrosJourneyResponse = {
      mode,
      startIso: formatIsoBrt(startDate),
      endIso: formatIsoBrt(endDate),
      generatedAtIso: formatIsoBrt(new Date()),
      truncated,
      rowLimit: MAX_MACRO_FEED_ROWS,
      stateDistribution: Array.from(distCounts.entries()).map(([funcao, count]) => ({
        funcao,
        count,
      })),
      feed,
      byVehicle,
    };

    return jsonNoStore(response);
  } catch {
    return jsonNoStore(
      { error: "Não foi possível consultar o histórico de macros e jornada." },
      { status: 500 }
    );
  }
}
