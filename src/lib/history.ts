import { sqlExcludeSyntheticMidnightDayCut } from "./day-cut-macros";
import { sql } from "./db";
import { formatIsoBrt, validateQueryDateRange } from "./date-brt";
import {
  EVT59_DRIVER_LATERAL_JOIN,
  RESOLVED_MOT_ID_SQL,
  RESOLVED_MOT_NOME_SQL,
} from "./driver-resolution";
import { sanitizeCsvCell } from "./export-utils";
import {
  computeVehicleIdleAndSpeed,
  DEFAULT_MAX_GAP_MINUTES,
  type TelemetryMessageInput,
} from "./idle-engine";
import { decodeDMac, resolveJourneyFunction } from "./phenix-macros";
import { normalizeSinglePlate, parsePastedPlates } from "./plate-utils";
import type {
  DecodedDMac,
  HistoryMessageRow,
  HistoryQueryFilters,
  HistorySummary,
  JourneyFunction,
} from "./types";

export const MAX_HISTORY_RANGE_DAYS = 31;
export const HISTORY_DEFAULT_PAGE_SIZE = 200;
export const HISTORY_MAX_PAGE_SIZE = 500;
export const HISTORY_MAX_EXPORT_ROWS = 100_000;

export interface HistoryDbRow {
  m_id: string;
  vei_id: string;
  placa: string;
  dt: string;
  dt_inc: string | null;
  tp_msg: string | number;
  ori: string | number | null;
  lat: string | number | null;
  lon: string | number | null;
  mun: string | null;
  uf: string | null;
  rod: string | null;
  rua: string | null;
  vel: string | number | null;
  evt4: string | number | null;
  odm: string | null;
  rpm: string | number | null;
  bat: string | number | null;
  mot_id: string | null;
  mot_nome: string | null;
  tfr_id: string | null;
  d_mac: string | null;
  evt54: boolean;
  evt59: boolean;
  m_log: boolean;
  evt_json: unknown;
  macro_nm: string | null;
  group_nm: string | null;
}

export function parseHistoryFilters(searchParams: URLSearchParams): {
  ok: true;
  filters: HistoryQueryFilters;
} | { ok: false; error: string } {
  const startRaw = searchParams.get("start")?.trim() ?? "";
  const endRaw = searchParams.get("end")?.trim() ?? "";
  if (!startRaw || !endRaw) {
    return { ok: false, error: "Informe data/hora de início e fim em BRT." };
  }

  const range = validateQueryDateRange(startRaw, endRaw, MAX_HISTORY_RANGE_DAYS);
  if (!range.ok) {
    return { ok: false, error: range.error };
  }

  const plateRaw =
    searchParams.get("plates")?.trim() ||
    searchParams.get("placa")?.trim() ||
    searchParams.get("plate")?.trim() ||
    "";
  const plates = plateRaw ? parsePastedPlates(plateRaw) : [];

  const driverRaw = searchParams.get("driver")?.trim() || searchParams.get("motorista")?.trim() || "";
  const motIdRaw = searchParams.get("motId")?.trim() || searchParams.get("mot_id")?.trim() || "";
  let motId: number | null = null;
  if (motIdRaw) {
    const n = Number(motIdRaw);
    if (!Number.isSafeInteger(n) || n <= 0) {
      return { ok: false, error: "motId inválido." };
    }
    motId = n;
  }

  if (plates.length === 0 && !driverRaw && motId === null) {
    return {
      ok: false,
      error: "Informe ao menos uma placa (lista aceita) e/ou motorista (nome ou motId).",
    };
  }

  return {
    ok: true,
    filters: {
      startDate: range.startDate,
      endDate: range.endDate,
      plates,
      driverName: driverRaw || null,
      motId,
    },
  };
}

export function parsePageParams(searchParams: URLSearchParams): {
  limit: number;
  cursorDt: string | null;
  cursorMid: string | null;
} {
  const limitRaw = Number(searchParams.get("limit") ?? HISTORY_DEFAULT_PAGE_SIZE);
  const limit = Number.isFinite(limitRaw)
    ? Math.max(1, Math.min(HISTORY_MAX_PAGE_SIZE, Math.floor(limitRaw)))
    : HISTORY_DEFAULT_PAGE_SIZE;
  const cursor = searchParams.get("cursor")?.trim() || null;
  if (!cursor) {
    return { limit, cursorDt: null, cursorMid: null };
  }
  const sep = cursor.indexOf("|");
  if (sep <= 0) {
    return { limit, cursorDt: null, cursorMid: null };
  }
  return {
    limit,
    cursorDt: cursor.slice(0, sep),
    cursorMid: cursor.slice(sep + 1),
  };
}

async function resolveVehicleIds(plates: string[]): Promise<number[]> {
  if (plates.length === 0) return [];
  const vehicles = await sql<{ vei_id: string; placa: string }>(
    `SELECT vei_id::text, placa FROM tc_vehicles`
  );
  const wanted = new Set(plates.map((p) => normalizeSinglePlate(p).toUpperCase()).filter(Boolean));
  const ids: number[] = [];
  for (const v of vehicles) {
    const primary = normalizeSinglePlate(v.placa).toUpperCase();
    if (wanted.has(primary) || wanted.has(v.placa.trim().toUpperCase())) {
      ids.push(Number(v.vei_id));
    }
  }
  return ids;
}

export async function buildHistoryWhere(
  filters: HistoryQueryFilters,
  cursorDt: string | null,
  cursorMid: string | null
): Promise<{
  ok: true;
  clause: string;
  params: unknown[];
  vehicleIds: number[];
} | { ok: false; error: string }> {
  const params: unknown[] = [filters.startDate.toISOString(), filters.endDate.toISOString()];
  const parts: string[] = [
    "m.dt >= $1::timestamptz",
    "m.dt <= $2::timestamptz",
    sqlExcludeSyntheticMidnightDayCut("m"),
  ];

  let vehicleIds: number[] = [];
  if (filters.plates.length > 0) {
    vehicleIds = await resolveVehicleIds(filters.plates);
    if (vehicleIds.length === 0) {
      return {
        ok: false,
        error: "Nenhum veículo encontrado para a(s) placa(s) informada(s).",
      };
    }
    const placeholders: string[] = [];
    for (const id of vehicleIds) {
      params.push(String(id));
      placeholders.push(`$${params.length}::bigint`);
    }
    parts.push(`m.vei_id IN (${placeholders.join(", ")})`);
  }

  if (filters.motId !== null) {
    params.push(String(filters.motId));
    parts.push(`(${RESOLVED_MOT_ID_SQL}) = $${params.length}::bigint`);
  }

  if (filters.driverName) {
    params.push(`%${filters.driverName}%`);
    parts.push(`(${RESOLVED_MOT_NOME_SQL}) ILIKE $${params.length}`);
  }

  if (cursorDt && cursorMid) {
    params.push(cursorDt, cursorMid);
    parts.push(
      `(m.dt > $${params.length - 1}::timestamptz OR (m.dt = $${params.length - 1}::timestamptz AND m.m_id > $${params.length}::bigint))`
    );
  }

  return {
    ok: true,
    clause: parts.join(" AND "),
    params,
    vehicleIds,
  };
}

function numOrNull(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function mapHistoryRow(row: HistoryDbRow): HistoryMessageRow {
  const tpMsg = Number(row.tp_msg);
  const tfrId = row.tfr_id ? Number(row.tfr_id) : null;
  const decoded: DecodedDMac | null = row.d_mac ? decodeDMac(row.d_mac) : null;
  const isDriverSwap = tpMsg !== 3 && Boolean(row.evt59);
  const macroName = isDriverSwap
    ? "Autenticação / Troca de Motorista (evt59)"
    : row.macro_nm || decoded?.titulo || (tfrId ? `Macro #${tfrId}` : null);
  const funcaoJornada: JourneyFunction | null = isDriverSwap
    ? "[Sem Função]"
    : tfrId || macroName
      ? resolveJourneyFunction(tfrId, macroName)
      : null;

  const lat = numOrNull(row.lat);
  const lon = numOrNull(row.lon);
  const mapUrl =
    lat !== null && lon !== null
      ? `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`
      : null;

  let evtJson: Record<string, boolean | number | string> = {};
  if (row.evt_json && typeof row.evt_json === "object" && !Array.isArray(row.evt_json)) {
    evtJson = row.evt_json as Record<string, boolean | number | string>;
  } else if (typeof row.evt_json === "string") {
    try {
      evtJson = JSON.parse(row.evt_json) as Record<string, boolean | number | string>;
    } catch {
      evtJson = {};
    }
  }

  return {
    mId: row.m_id,
    veiId: Number(row.vei_id),
    placa: row.placa,
    dtIso: formatIsoBrt(new Date(row.dt)),
    dtIncIso: row.dt_inc ? formatIsoBrt(new Date(row.dt_inc)) : null,
    tpMsg,
    ori: numOrNull(row.ori),
    lat,
    lon,
    mun: row.mun,
    uf: row.uf,
    rod: row.rod,
    rua: row.rua,
    vel: numOrNull(row.vel),
    evt4: numOrNull(row.evt4),
    odm: numOrNull(row.odm),
    rpm: numOrNull(row.rpm),
    bat: numOrNull(row.bat),
    motId: row.mot_id ? Number(row.mot_id) : null,
    motNome: row.mot_nome,
    tfrId,
    dMacRaw: row.d_mac,
    dMac: decoded,
    macroName,
    macroGroupName: row.group_nm,
    funcaoJornada,
    kmDigitado: decoded?.km ?? null,
    evt54: Boolean(row.evt54),
    evt59: Boolean(row.evt59),
    mLog: Boolean(row.m_log),
    evtJson,
    mapUrl,
  };
}

const HISTORY_FROM = `
  FROM tc_messages m
  INNER JOIN tc_vehicles v ON v.vei_id = m.vei_id
  LEFT JOIN tc_macro_items mi ON mi.tfr_id = m.tfr_id
  LEFT JOIN tc_macro_groups mg ON mg.tgr_id = mi.tgr_id
  ${EVT59_DRIVER_LATERAL_JOIN}
`;

const HISTORY_SELECT = `
  SELECT
    m.m_id::text,
    m.vei_id::text,
    v.placa,
    m.dt::text,
    m.dt_inc::text,
    m.tp_msg,
    m.ori,
    m.lat,
    m.lon,
    m.mun,
    m.uf,
    m.rod,
    m.rua,
    m.vel,
    m.evt4,
    m.odm::text,
    m.rpm,
    m.bat,
    (${RESOLVED_MOT_ID_SQL})::text AS mot_id,
    (${RESOLVED_MOT_NOME_SQL}) AS mot_nome,
    m.tfr_id::text,
    m.d_mac,
    m.evt54,
    m.evt59,
    m.m_log,
    m.evt_json,
    mi.nm AS macro_nm,
    mg.nm AS group_nm
  ${HISTORY_FROM}
`;

export async function fetchHistoryPage(
  filters: HistoryQueryFilters,
  limit: number,
  cursorDt: string | null,
  cursorMid: string | null
): Promise<
  | {
      ok: true;
      rows: HistoryMessageRow[];
      nextCursor: string | null;
      pageTruncated: boolean;
    }
  | { ok: false; error: string }
> {
  const where = await buildHistoryWhere(filters, cursorDt, cursorMid);
  if (!where.ok) return where;

  const fetchLimit = limit + 1;
  const params = [...where.params, fetchLimit];
  const rows = await sql<HistoryDbRow>(
    `${HISTORY_SELECT}
     WHERE ${where.clause}
     ORDER BY m.dt ASC, m.m_id ASC
     LIMIT $${params.length}`,
    params
  );

  const pageTruncated = rows.length > limit;
  const slice = pageTruncated ? rows.slice(0, limit) : rows;
  const mapped = slice.map(mapHistoryRow);
  const last = slice[slice.length - 1];
  const nextCursor =
    pageTruncated && last
      ? `${new Date(last.dt).toISOString()}|${last.m_id}`
      : null;

  return { ok: true, rows: mapped, nextCursor, pageTruncated };
}

export async function countHistoryMessages(
  filters: HistoryQueryFilters
): Promise<{ ok: true; total: number } | { ok: false; error: string }> {
  const where = await buildHistoryWhere(filters, null, null);
  if (!where.ok) return where;
  const rows = await sql<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     ${HISTORY_FROM}
     WHERE ${where.clause}`,
    where.params
  );
  return { ok: true, total: Number(rows[0]?.cnt ?? "0") };
}

export async function computeHistorySummary(
  filters: HistoryQueryFilters
): Promise<{ ok: true; summary: HistorySummary } | { ok: false; error: string }> {
  const where = await buildHistoryWhere(filters, null, null);
  if (!where.ok) return where;

  // Cap summary scan to protect memory; if over cap, summary is approximate and flagged
  const SUMMARY_SCAN_CAP = HISTORY_MAX_EXPORT_ROWS + 1;
  const params = [...where.params, SUMMARY_SCAN_CAP];
  const raw = await sql<HistoryDbRow>(
    `${HISTORY_SELECT}
     WHERE ${where.clause}
     ORDER BY m.dt ASC, m.m_id ASC
     LIMIT $${params.length}`,
    params
  );

  const summaryTruncated = raw.length > HISTORY_MAX_EXPORT_ROWS;
  const rows = (summaryTruncated ? raw.slice(0, HISTORY_MAX_EXPORT_ROWS) : raw).map(mapHistoryRow);

  const byVehicle = new Map<number, { placa: string; msgs: TelemetryMessageInput[] }>();
  const drivers = new Set<string>();
  const driverChanges: Array<{ dtIso: string; placa: string; motNome: string | null; motId: number | null }> = [];
  let macrosCount = 0;
  let offlineCount = 0;
  let evt54Count = 0;

  for (const m of rows) {
    if (m.motNome?.trim()) drivers.add(m.motNome.trim());
    if (m.tpMsg === 3) macrosCount++;
    if (m.mLog) offlineCount++;
    if (m.evt54) evt54Count++;
    if (m.evt59) {
      driverChanges.push({
        dtIso: m.dtIso,
        placa: m.placa,
        motNome: m.motNome,
        motId: m.motId,
      });
    }

    let bucket = byVehicle.get(m.veiId);
    if (!bucket) {
      bucket = { placa: m.placa, msgs: [] };
      byVehicle.set(m.veiId, bucket);
    }
    bucket.msgs.push({
      veiId: m.veiId,
      placa: m.placa,
      dtMs: new Date(m.dtIso).getTime(),
      tpMsg: m.tpMsg,
      vel: m.vel,
      evt4: m.evt4,
      odm: m.odm,
      evt54: m.evt54,
      motNome: m.motNome,
    });
  }

  let idleSeconds = 0;
  let movingSeconds = 0;
  let deltaOdmKm = 0;
  let maxSpeedKmh = 0;
  let movingSpeedSum = 0;
  let movingSpeedCount = 0;
  let stopEvents = 0;

  for (const [veiId, bucket] of byVehicle.entries()) {
    const computed = computeVehicleIdleAndSpeed(
      veiId,
      bucket.placa,
      bucket.msgs,
      DEFAULT_MAX_GAP_MINUTES
    );
    idleSeconds += computed.idleSeconds;
    movingSeconds += computed.movingSeconds;
    deltaOdmKm += computed.deltaOdmKm;
    if (computed.maxSpeedKmh > maxSpeedKmh) maxSpeedKmh = computed.maxSpeedKmh;
    if (computed.avgMovingSpeedKmh > 0) {
      movingSpeedSum += computed.avgMovingSpeedKmh;
      movingSpeedCount++;
    }
    stopEvents += computed.evt54Count;
  }

  const first = rows[0] ?? null;
  const last = rows[rows.length - 1] ?? null;

  const summary: HistorySummary = {
    startIso: formatIsoBrt(filters.startDate),
    endIso: formatIsoBrt(filters.endDate),
    firstMessageIso: first?.dtIso ?? null,
    lastMessageIso: last?.dtIso ?? null,
    messageCount: rows.length,
    vehicleCount: byVehicle.size,
    plates: Array.from(byVehicle.values()).map((v) => v.placa).sort(),
    drivers: Array.from(drivers).sort(),
    driverChangesCount: driverChanges.length,
    driverChanges,
    macrosCount,
    offlineCount,
    evt54Count,
    stopEvents,
    idleSeconds,
    idleHours: Math.round((idleSeconds / 3600) * 100) / 100,
    movingSeconds,
    movingHours: Math.round((movingSeconds / 3600) * 100) / 100,
    deltaOdmKm: Math.round(deltaOdmKm * 10) / 10,
    avgMovingSpeedKmh:
      movingSpeedCount > 0
        ? Math.round((movingSpeedSum / movingSpeedCount) * 10) / 10
        : 0,
    maxSpeedKmh,
    summaryTruncated,
    maxGapMinutes: DEFAULT_MAX_GAP_MINUTES,
  };

  return { ok: true, summary };
}

export function historyCsvHeader(): string {
  return [
    "mId",
    "Placa",
    "veiId",
    "dt",
    "dtInc",
    "tpMsg",
    "ori",
    "lat",
    "lon",
    "Municipio",
    "UF",
    "Rodovia",
    "Rua",
    "Vel_km_h",
    "Ignicao_evt4",
    "Odometro",
    "RPM",
    "Bateria",
    "motId",
    "Motorista",
    "tfrId",
    "Macro",
    "Grupo_Macro",
    "Funcao_Jornada",
    "KM_Digitado",
    "dMac",
    "evt54",
    "evt59_Troca_Motorista",
    "mLog_Offline",
    "evtJson",
    "Mapa_URL",
  ].join(";");
}

export function historyRowToCsv(row: HistoryMessageRow, maskDriver: (name: string | null) => string | null): string {
  return [
    sanitizeCsvCell(row.mId),
    sanitizeCsvCell(row.placa),
    sanitizeCsvCell(row.veiId),
    sanitizeCsvCell(row.dtIso),
    sanitizeCsvCell(row.dtIncIso),
    sanitizeCsvCell(row.tpMsg),
    sanitizeCsvCell(row.ori),
    sanitizeCsvCell(row.lat),
    sanitizeCsvCell(row.lon),
    sanitizeCsvCell(row.mun),
    sanitizeCsvCell(row.uf),
    sanitizeCsvCell(row.rod),
    sanitizeCsvCell(row.rua),
    sanitizeCsvCell(row.vel),
    sanitizeCsvCell(row.evt4),
    sanitizeCsvCell(row.odm),
    sanitizeCsvCell(row.rpm),
    sanitizeCsvCell(row.bat),
    sanitizeCsvCell(row.motId),
    sanitizeCsvCell(maskDriver(row.motNome)),
    sanitizeCsvCell(row.tfrId),
    sanitizeCsvCell(row.macroName),
    sanitizeCsvCell(row.macroGroupName),
    sanitizeCsvCell(row.funcaoJornada),
    sanitizeCsvCell(row.kmDigitado),
    sanitizeCsvCell(row.dMacRaw),
    sanitizeCsvCell(row.evt54 ? "true" : "false"),
    sanitizeCsvCell(row.evt59 ? "true" : "false"),
    sanitizeCsvCell(row.mLog ? "true" : "false"),
    sanitizeCsvCell(JSON.stringify(row.evtJson)),
    sanitizeCsvCell(row.mapUrl),
  ].join(";");
}
