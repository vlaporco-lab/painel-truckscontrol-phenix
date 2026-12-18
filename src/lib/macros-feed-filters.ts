import { sqlExcludeSyntheticMidnightDayCut } from "./day-cut-macros";
import { RESOLVED_MOT_NOME_SQL } from "./driver-resolution";
import {
  ALL_JOURNEY_FUNCTIONS,
  PHENIX_17_MACROS,
} from "./phenix-macros";
import { normalizeSinglePlate } from "./plate-utils";
import type { JourneyFunction } from "./types";

export type MacrosFuncFilter = "all" | "troca_motorista" | JourneyFunction;

export interface ParsedMacrosFeedFilters {
  plateNorm: string;
  driverRaw: string;
  funcFilter: MacrosFuncFilter;
}

export interface SqlWhereClause {
  parts: string[];
  params: unknown[];
}

export function parseMacrosFeedFilters(
  searchParams: URLSearchParams
): ParsedMacrosFeedFilters {
  const plateRaw =
    searchParams.get("placa")?.trim() ||
    searchParams.get("plate")?.trim() ||
    searchParams.get("plates")?.trim() ||
    "";
  const plateNorm = plateRaw ? normalizeSinglePlate(plateRaw).toUpperCase() : "";
  const driverRaw =
    searchParams.get("driver")?.trim() || searchParams.get("motorista")?.trim() || "";
  const funcRaw = (
    searchParams.get("funcao")?.trim() ||
    searchParams.get("func")?.trim() ||
    "all"
  ).trim();

  let funcFilter: MacrosFuncFilter = "all";
  if (funcRaw === "troca_motorista") {
    funcFilter = "troca_motorista";
  } else if ((ALL_JOURNEY_FUNCTIONS as string[]).includes(funcRaw)) {
    funcFilter = funcRaw as JourneyFunction;
  }

  return { plateNorm, driverRaw, funcFilter };
}

/**
 * Builds WHERE parts for the macros/jornada feed (tc_messages + vehicles + macro_items).
 * Callers supply start/end as $1/$2 before invoking this; returned params continue from $3.
 */
export function buildMacrosFeedWhere(
  filters: ParsedMacrosFeedFilters,
  options?: { startParamIndex?: number }
): SqlWhereClause {
  const startIdx = options?.startParamIndex ?? 1;
  const endIdx = startIdx + 1;
  const parts = [
    "v.status_espelhamento = 'ativo'",
    "m.dt >= $" + startIdx + "::timestamptz",
    "m.dt <= $" + endIdx + "::timestamptz",
    sqlExcludeSyntheticMidnightDayCut("m"),
  ];
  const params: unknown[] = [];

  if (filters.funcFilter === "troca_motorista") {
    parts.push("m.evt59 = TRUE");
    parts.push("m.tp_msg <> 3");
  } else if (filters.funcFilter !== "all") {
    parts.push("m.tp_msg = 3");
    const tfrIds = PHENIX_17_MACROS.filter(
      (m) => m.funcaoJornada === filters.funcFilter
    ).map((m) => m.tfrId);
    params.push(filters.funcFilter);
    const funcIdx = startIdx + 1 + params.length; // after $1/$2 dates
    params.push(tfrIds);
    const tfrIdx = startIdx + 1 + params.length;
    parts.push(
      `(mi.funcao_jornada = $${funcIdx} OR m.tfr_id = ANY($${tfrIdx}::bigint[]))`
    );
  } else {
    parts.push("(m.tp_msg = 3 OR m.evt59 = TRUE)");
  }

  if (filters.plateNorm) {
    params.push(`%${filters.plateNorm}%`);
    const idx = startIdx + 1 + params.length;
    parts.push(
      `UPPER(REGEXP_REPLACE(v.placa, '[^A-Za-z0-9]', '', 'g')) LIKE $${idx}`
    );
  }

  if (filters.driverRaw) {
    params.push(`%${filters.driverRaw}%`);
    const idx = startIdx + 1 + params.length;
    // Mesma regra da UI: mot_nome → evt59 ≤ dt → mot_atual (24h).
    parts.push(`(${RESOLVED_MOT_NOME_SQL}) ILIKE $${idx}`);
  }

  return { parts, params };
}

/** Vehicle list filter: plate only (driver/func narrow byVehicle from the feed). */
export function buildMacrosVehicleWhere(filters: ParsedMacrosFeedFilters): SqlWhereClause {
  const parts = ["status_espelhamento = 'ativo'"];
  const params: unknown[] = [];
  if (filters.plateNorm) {
    params.push(`%${filters.plateNorm}%`);
    parts.push(
      `UPPER(REGEXP_REPLACE(placa, '[^A-Za-z0-9]', '', 'g')) LIKE $${params.length}`
    );
  }
  return { parts, params };
}

export function shouldRestrictByVehicleToFeedActivity(
  filters: ParsedMacrosFeedFilters
): boolean {
  return Boolean(filters.driverRaw) || filters.funcFilter !== "all";
}
