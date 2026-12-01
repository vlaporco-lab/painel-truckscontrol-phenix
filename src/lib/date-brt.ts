const BRT_OFFSET_MS = -3 * 60 * 60 * 1000;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function toBrtComponents(date: Date) {
  const shifted = new Date(date.getTime() + BRT_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hours: shifted.getUTCHours(),
    minutes: shifted.getUTCMinutes(),
    seconds: shifted.getUTCSeconds(),
  };
}

export function makeBrtDate(
  year: number,
  month: number,
  day: number,
  hours = 0,
  minutes = 0,
  seconds = 0
): Date {
  return new Date(Date.UTC(year, month - 1, day, hours + 3, minutes, seconds));
}

export function formatIsoBrt(date: Date): string {
  const c = toBrtComponents(date);
  return `${c.year}-${pad2(c.month)}-${pad2(c.day)}T${pad2(c.hours)}:${pad2(c.minutes)}:${pad2(c.seconds)}-03:00`;
}

export function formatDatetimeLocalBrt(date: Date): string {
  const c = toBrtComponents(date);
  return `${c.year}-${pad2(c.month)}-${pad2(c.day)}T${pad2(c.hours)}:${pad2(c.minutes)}`;
}

const DATETIME_LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

export function datetimeLocalBrtToIso(value: string): string | null {
  const m = DATETIME_LOCAL_RE.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss] = m;
  const dt = makeBrtDate(
    Number(y),
    Number(mo),
    Number(d),
    Number(hh),
    Number(mm),
    Number(ss ?? "0")
  );
  if (Number.isNaN(dt.getTime())) return null;
  return formatIsoBrt(dt);
}

export function formatBrtDisplay(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return String(value);
  const c = toBrtComponents(d);
  return `${pad2(c.day)}/${pad2(c.month)}/${c.year} ${pad2(c.hours)}:${pad2(c.minutes)} BRT`;
}

export function formatBrtDisplayWithSeconds(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return String(value);
  const c = toBrtComponents(d);
  return `${pad2(c.day)}/${pad2(c.month)}/${c.year} ${pad2(c.hours)}:${pad2(c.minutes)}:${pad2(c.seconds)} BRT`;
}

export function formatBrtTimeOnly(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return String(value);
  const c = toBrtComponents(d);
  return `${pad2(c.day)}/${pad2(c.month)} ${pad2(c.hours)}:${pad2(c.minutes)}`;
}

export function formatDurationSecondsPtBr(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return "0m";
  const totalMinutes = Math.round(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${pad2(minutes)}m`;
}

export function formatDurationMinutesPtBr(totalMinutes: number | null): string {
  if (totalMinutes === null || !Number.isFinite(totalMinutes) || totalMinutes < 0) return "—";
  if (totalMinutes < 60) return `${Math.round(totalMinutes)}m`;
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const mins = Math.round(totalMinutes % 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0) parts.push(`${mins}m`);
  return parts.join(" ") || "0m";
}

export type BrtPresetKey = "today" | "last6h" | "yesterday" | "last7d";

export function getBrtPresetRange(
  preset: BrtPresetKey,
  now: Date = new Date()
): { startLocal: string; endLocal: string; startIso: string; endIso: string } {
  const c = toBrtComponents(now);
  let start: Date;
  let end: Date = now;

  switch (preset) {
    case "today":
      start = makeBrtDate(c.year, c.month, c.day, 0, 0, 0);
      break;
    case "last6h":
      start = new Date(now.getTime() - 6 * 60 * 60 * 1000);
      break;
    case "yesterday": {
      const yDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const yc = toBrtComponents(yDate);
      start = makeBrtDate(yc.year, yc.month, yc.day, 0, 0, 0);
      end = makeBrtDate(yc.year, yc.month, yc.day, 23, 59, 59);
      break;
    }
    case "last7d": {
      const sDate = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
      const sc = toBrtComponents(sDate);
      start = makeBrtDate(sc.year, sc.month, sc.day, 0, 0, 0);
      break;
    }
  }

  return {
    startLocal: formatDatetimeLocalBrt(start),
    endLocal: formatDatetimeLocalBrt(end),
    startIso: formatIsoBrt(start),
    endIso: formatIsoBrt(end),
  };
}

/**
 * Parses DD/MM/YYYY expiration strings returned by TrucksControl (e.g., "30/11/2027").
 */
export function daysUntilBrDate(brDate: string | null | undefined, now: Date = new Date()): number | null {
  if (!brDate) return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(brDate.trim());
  if (!m) return null;
  const target = makeBrtDate(Number(m[3]), Number(m[2]), Number(m[1]), 23, 59, 59);
  if (Number.isNaN(target.getTime())) return null;
  return Math.ceil((target.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
}

export function formatNumBr(value: number, decimals = 2): string {
  return value.toLocaleString("pt-BR", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export const MAX_QUERY_RANGE_DAYS = 31;
export const MAX_QUERY_RANGE_MS = MAX_QUERY_RANGE_DAYS * 24 * 60 * 60 * 1000;
export const MAX_IDLE_SPEED_MESSAGES = 50_000;
export const MAX_MACRO_FEED_ROWS = 1_000;

export function validateQueryDateRange(
  startRaw: string,
  endRaw: string,
  maxRangeDays: number = MAX_QUERY_RANGE_DAYS
): { ok: true; startDate: Date; endDate: Date } | { ok: false; error: string } {
  const startDate = new Date(startRaw);
  const endDate = new Date(endRaw);

  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate < startDate) {
    return {
      ok: false,
      error: "Janela de datas inválida. Informe início e fim válidos em BRT.",
    };
  }

  const maxRangeMs = maxRangeDays * 24 * 60 * 60 * 1000;
  if (endDate.getTime() - startDate.getTime() > maxRangeMs) {
    return {
      ok: false,
      error: `O intervalo máximo permitido por consulta é de ${maxRangeDays} dias.`,
    };
  }

  return { ok: true, startDate, endDate };
}

export function applyRowLimit<T>(
  rows: T[],
  maxRows: number
): { items: T[]; truncated: boolean } {
  if (rows.length > maxRows) {
    return { items: rows.slice(0, maxRows), truncated: true };
  }
  return { items: rows, truncated: false };
}
