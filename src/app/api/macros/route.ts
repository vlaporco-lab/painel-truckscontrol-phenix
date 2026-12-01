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

    const mode = await ensureDataReady();
    if (mode === "live") {
      await syncIfNeeded({ timeBudgetMs: 24_000 }).catch(() => null);
    }

    const [vehicles, rawMacroRows] = await Promise.all([
      sql<{ vei_id: string; placa: string; mot_atual: string | null }>(
        `SELECT vei_id::text, placa, mot_atual
         FROM tc_vehicles
         WHERE status_espelhamento = 'ativo'
         ORDER BY placa ASC`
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
           m.mot_id::text,
           COALESCE(m.mot_nome, v.mot_atual) AS mot_nome,
           m.mun,
           m.uf,
           m.rua,
           m.odm::text,
           m.d_mac,
           m.evt59
         FROM tc_messages m
         INNER JOIN tc_vehicles v ON v.vei_id = m.vei_id
         LEFT JOIN tc_macro_items mi ON mi.tfr_id = m.tfr_id
         WHERE v.status_espelhamento = 'ativo'
           AND (m.tp_msg = 3 OR m.evt59 = TRUE)
           AND m.dt >= $1::timestamptz
           AND m.dt <= $2::timestamptz
         ORDER BY m.dt DESC
         LIMIT $3`,
        [startDate.toISOString(), endDate.toISOString(), MAX_MACRO_FEED_ROWS + 1]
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

    // Feed is already ordered DESC, so first macro seen per vehicle is its latest state
    for (const item of feed) {
      const summary = byVehicleMap.get(item.veiId);
      if (!summary) continue;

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

    const byVehicle = Array.from(byVehicleMap.values());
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
