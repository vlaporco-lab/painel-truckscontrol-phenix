import { sql } from "./db";
import { formatIsoBrt } from "./date-brt";
import { normalizeSinglePlate, parsePastedPlates } from "./plate-utils";

export interface PlateDayBucket {
  dayBrt: string;
  total: number;
  macros: number;
  positions: number;
  other: number;
}

export interface PlateCoverageRow {
  plate: string;
  found: boolean;
  veiIds: number[];
  statuses: string[];
  eqp: string[];
  tMac: boolean[];
  minDtIso: string | null;
  maxDtIso: string | null;
  totalMessages: number;
  byDay: PlateDayBucket[];
}

function parseDayBrt(value: string): string {
  // DATE::text from Postgres (YYYY-MM-DD) or timestamptz text
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return m?.[1] ?? value.slice(0, 10);
}

export function parseCoveragePlates(raw: string | null): string[] {
  if (!raw?.trim()) return [];
  return parsePastedPlates(raw).slice(0, 20);
}

/**
 * Aggregate message coverage for plates (ops diagnostic; no driver/geo payloads).
 */
export async function getPlateCoverage(
  plates: string[],
  startIso: string,
  endIso: string
): Promise<PlateCoverageRow[]> {
  const wanted = plates.map((p) => normalizeSinglePlate(p).toUpperCase()).filter(Boolean);
  if (wanted.length === 0) return [];

  const vehicles = await sql<{
    vei_id: string;
    placa: string;
    status_espelhamento: string;
    eqp: string | null;
    t_mac: boolean;
  }>(
    `SELECT vei_id::text, placa, status_espelhamento, eqp, t_mac
     FROM tc_vehicles`
  );

  const byPlate = new Map<
    string,
    {
      veiIds: number[];
      statuses: string[];
      eqp: string[];
      tMac: boolean[];
    }
  >();

  for (const plate of wanted) {
    byPlate.set(plate, { veiIds: [], statuses: [], eqp: [], tMac: [] });
  }

  for (const v of vehicles) {
    const primary = normalizeSinglePlate(v.placa).toUpperCase();
    const bucket = byPlate.get(primary) ?? byPlate.get(v.placa.trim().toUpperCase());
    if (!bucket) continue;
    const id = Number(v.vei_id);
    if (!Number.isSafeInteger(id)) continue;
    if (!bucket.veiIds.includes(id)) bucket.veiIds.push(id);
    if (!bucket.statuses.includes(v.status_espelhamento)) {
      bucket.statuses.push(v.status_espelhamento);
    }
    if (v.eqp && !bucket.eqp.includes(v.eqp)) bucket.eqp.push(v.eqp);
    bucket.tMac.push(Boolean(v.t_mac));
  }

  const allIds = Array.from(byPlate.values()).flatMap((b) => b.veiIds);
  const dayRows =
    allIds.length === 0
      ? []
      : await sql<{
          vei_id: string;
          day_brt: string;
          total: string;
          macros: string;
          positions: string;
          other: string;
          min_dt: string | null;
          max_dt: string | null;
        }>(
          `SELECT
             m.vei_id::text,
             (m.dt AT TIME ZONE 'America/Sao_Paulo')::date::text AS day_brt,
             COUNT(*)::text AS total,
             COUNT(*) FILTER (WHERE m.tp_msg = 3)::text AS macros,
             COUNT(*) FILTER (WHERE m.tp_msg = 2)::text AS positions,
             COUNT(*) FILTER (WHERE m.tp_msg NOT IN (2, 3))::text AS other,
             MIN(m.dt)::text AS min_dt,
             MAX(m.dt)::text AS max_dt
           FROM tc_messages m
           WHERE m.vei_id = ANY($1::bigint[])
             AND m.dt >= $2::timestamptz
             AND m.dt <= $3::timestamptz
           GROUP BY m.vei_id, (m.dt AT TIME ZONE 'America/Sao_Paulo')::date
           ORDER BY day_brt ASC`,
          [allIds.map(String), startIso, endIso]
        );

  const daysByVei = new Map<number, typeof dayRows>();
  for (const row of dayRows) {
    const id = Number(row.vei_id);
    const list = daysByVei.get(id) ?? [];
    list.push(row);
    daysByVei.set(id, list);
  }

  const out: PlateCoverageRow[] = [];
  for (const plate of wanted) {
    const meta = byPlate.get(plate)!;
    const rows = meta.veiIds.flatMap((id) => daysByVei.get(id) ?? []);
    const byDayMap = new Map<string, PlateDayBucket>();
    let minMs = Number.POSITIVE_INFINITY;
    let maxMs = Number.NEGATIVE_INFINITY;
    let totalMessages = 0;

    for (const row of rows) {
      const day = parseDayBrt(row.day_brt);
      const total = Number(row.total) || 0;
      const macros = Number(row.macros) || 0;
      const positions = Number(row.positions) || 0;
      const other = Number(row.other) || 0;
      totalMessages += total;
      const prev = byDayMap.get(day);
      if (prev) {
        prev.total += total;
        prev.macros += macros;
        prev.positions += positions;
        prev.other += other;
      } else {
        byDayMap.set(day, { dayBrt: day, total, macros, positions, other });
      }
      if (row.min_dt) {
        const t = new Date(row.min_dt).getTime();
        if (Number.isFinite(t) && t < minMs) minMs = t;
      }
      if (row.max_dt) {
        const t = new Date(row.max_dt).getTime();
        if (Number.isFinite(t) && t > maxMs) maxMs = t;
      }
    }

    out.push({
      plate,
      found: meta.veiIds.length > 0,
      veiIds: meta.veiIds,
      statuses: meta.statuses,
      eqp: meta.eqp,
      tMac: meta.tMac,
      minDtIso: Number.isFinite(minMs) ? formatIsoBrt(new Date(minMs)) : null,
      maxDtIso: Number.isFinite(maxMs) ? formatIsoBrt(new Date(maxMs)) : null,
      totalMessages,
      byDay: Array.from(byDayMap.values()).sort((a, b) => a.dayBrt.localeCompare(b.dayBrt)),
    });
  }

  return out;
}

export async function getFleetMessageFreshness(): Promise<{
  activeVehicles: number;
  vehiclesWithMsgSinceDec2: number;
  newestMessageIso: string | null;
  oldestMessageIso: string | null;
  cbUltimoMid: string | null;
  cbLastSyncAt: string | null;
  cbLastStatus: string | null;
  cbLastRecordCount: number | null;
}> {
  const [fleet, msg, cb] = await Promise.all([
    sql<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM tc_vehicles WHERE status_espelhamento = 'ativo'`
    ),
    sql<{
      with_dec2: string;
      min_dt: string | null;
      max_dt: string | null;
    }>(
      `SELECT
         COUNT(DISTINCT vei_id) FILTER (
           WHERE dt >= TIMESTAMPTZ '2026-12-02 00:00:00-03'
         )::text AS with_dec2,
         MIN(dt)::text AS min_dt,
         MAX(dt)::text AS max_dt
       FROM tc_messages`
    ),
    sql<{
      ultimo_mid: string;
      last_sync_at: string | null;
      last_status: string | null;
      last_record_count: string | number | null;
    }>(
      `SELECT ultimo_mid::text, last_sync_at::text, last_status, last_record_count
       FROM tc_sync_state
       WHERE endpoint = 'RequestMensagemCB'
       LIMIT 1`
    ),
  ]);

  return {
    activeVehicles: Number(fleet[0]?.cnt ?? "0") || 0,
    vehiclesWithMsgSinceDec2: Number(msg[0]?.with_dec2 ?? "0") || 0,
    newestMessageIso: msg[0]?.max_dt ? formatIsoBrt(new Date(msg[0].max_dt)) : null,
    oldestMessageIso: msg[0]?.min_dt ? formatIsoBrt(new Date(msg[0].min_dt)) : null,
    cbUltimoMid: cb[0]?.ultimo_mid ?? null,
    cbLastSyncAt: cb[0]?.last_sync_at ?? null,
    cbLastStatus: cb[0]?.last_status ?? null,
    cbLastRecordCount:
      cb[0]?.last_record_count === null || cb[0]?.last_record_count === undefined
        ? null
        : Number(cb[0].last_record_count) || 0,
  };
}
