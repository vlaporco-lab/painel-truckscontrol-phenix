import crypto from "node:crypto";
import { normalizeSinglePlate, isValidPlate } from "./plate-utils";
import { normalizeMacroName, resolveTfrIdFromMacroName } from "./phenix-macros";
import { parseBrFloat } from "./truckscontrol";

/** Reserved range for XLS-imported synthetic m_id values (below Number.MAX_SAFE_INTEGER). */
export const SYNTHETIC_MID_BASE = 8_000_000_000_000_000;
export const SYNTHETIC_MID_SPAN = 900_000_000_000_000;
export const IMPORT_SOURCE = "xls_import";
export const IMPORT_BATCH_MAX_ROWS = 250;
export const IMPORT_MAX_BODY_BYTES = 1_500_000;
/** Limite baixo para tentativas sem Bearer válido (anti brute-force). */
export const IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE = 20;
/**
 * Limite alto para Bearer de import autenticado (CLI histórico).
 * Defesa em profundidade; o CLI também faz throttle + retry.
 */
export const IMPORT_RATE_LIMIT_AUTH_PER_MINUTE = 1200;
/** @deprecated Use IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE / IMPORT_RATE_LIMIT_AUTH_PER_MINUTE */
export const IMPORT_RATE_LIMIT_PER_MINUTE = IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE;

export interface XlsMacroRawRow {
  placa: unknown;
  sentido: unknown;
  data: unknown;
  hora: unknown;
  localizacao: unknown;
  descricao: unknown;
  velocidade: unknown;
  hodometro: unknown;
  tipoMensagem: unknown;
  log: unknown;
  latitude: unknown;
  longitude: unknown;
}

export type ImportRowKind = "macro" | "driver_login";

export interface NormalizedImportMacro {
  kind: ImportRowKind;
  dedupeKey: string;
  mId: string;
  placa: string;
  dtIso: string;
  dMac: string;
  tfrId: number | null;
  sentido: string | null;
  lat: number | null;
  lon: number | null;
  mun: string | null;
  uf: string | null;
  rua: string | null;
  odm: number | null;
  mLog: boolean;
  /** Preenchido em driver_login (evt59); null nas macros. */
  motNome: string | null;
}

export interface ParseXlsMacroStats {
  rowsTotal: number;
  rowsMacro: number;
  rowsDriverLogin: number;
  rowsAccepted: number;
  rowsAcceptedMacros: number;
  rowsAcceptedDriverLogins: number;
  rowsSkippedOverlap: number;
  rowsSkippedInvalid: number;
  internalDuplicates: number;
  plates: string[];
  periodStartIso: string | null;
  periodEndIso: string | null;
  unmatchedMacroNames: number;
  errors: string[];
}

function asTrimmedString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  return String(value).trim();
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Converts an Excel serial (floating civil datetime) into an ISO string with fixed BRT offset.
 * Does not apply DST; matches the rest of the painel (always -03:00).
 */
export function excelSerialToBrtIso(serial: number): string | null {
  if (!Number.isFinite(serial)) return null;
  // Excel epoch 1899-12-30; treat serial as UTC wall-clock components of the civil time.
  const ms = Math.round(serial * 86_400_000);
  const epoch = Date.UTC(1899, 11, 30);
  const d = new Date(epoch + ms);
  if (!Number.isFinite(d.getTime())) return null;
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const minutes = d.getUTCMinutes();
  const seconds = d.getUTCSeconds();
  if (year < 2000 || year > 2100) return null;
  return `${year}-${pad2(month)}-${pad2(day)}T${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}-03:00`;
}

export function cellToBrtIso(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return excelSerialToBrtIso(value);
  if (value instanceof Date) {
    // SheetJS cellDates: use UTC components so machine TZ does not shift the wall clock.
    const year = value.getUTCFullYear();
    const month = value.getUTCMonth() + 1;
    const day = value.getUTCDate();
    const hours = value.getUTCHours();
    const minutes = value.getUTCMinutes();
    const seconds = value.getUTCSeconds();
    return `${year}-${pad2(month)}-${pad2(day)}T${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}-03:00`;
  }
  const s = asTrimmedString(value);
  // dd/mm/yyyy HH:MM[:SS]
  const br = /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (br) {
    const [, dd, mm, yyyy, hh = "00", mi = "00", ss = "00"] = br;
    return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}-03:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(s)) {
    const bare = s.replace(" ", "T");
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(bare)) return bare;
    return `${bare}-03:00`;
  }
  return null;
}

export function parseLocationParts(localizacao: string): {
  uf: string | null;
  mun: string | null;
  rua: string | null;
} {
  const raw = localizacao.trim();
  if (!raw || /^MENSAGEM ENVIADA/i.test(raw)) {
    return { uf: null, mun: null, rua: null };
  }
  const m = /^([A-Za-z]{2})\s*-\s*([^-]+?)\s*-\s*(.*)$/.exec(raw);
  if (!m) return { uf: null, mun: null, rua: raw.slice(0, 200) || null };
  return {
    uf: m[1]!.toUpperCase(),
    mun: m[2]!.trim().slice(0, 120) || null,
    rua: m[3]!.trim().slice(0, 200) || null,
  };
}

export function buildMacroDedupeKey(input: {
  placa: string;
  dtIso: string;
  dMac: string;
  sentido: string | null;
}): string {
  const desc = normalizeMacroName(input.dMac);
  const sentido = normalizeMacroName(input.sentido ?? "");
  const material = `${input.placa}|${input.dtIso}|macro|${desc}|${sentido}`;
  return crypto.createHash("sha256").update(material, "utf8").digest("hex");
}

export function buildDriverLoginDedupeKey(input: {
  placa: string;
  dtIso: string;
  motNome: string;
  sentido: string | null;
}): string {
  const mot = normalizeMacroName(input.motNome);
  const sentido = normalizeMacroName(input.sentido ?? "");
  const material = `${input.placa}|${input.dtIso}|evt59|${mot}|${sentido}`;
  return crypto.createHash("sha256").update(material, "utf8").digest("hex");
}

/** Extrai o nome do Evento portal "Senha identificada, condutor NOME". */
export function parseSenhaIdentificadaCondutor(descricao: string): string | null {
  const first = descricao.split(/\r?\n/)[0]?.trim() ?? "";
  const m = /^senha\s+identificada\s*,\s*condutor\s+(.+)$/i.exec(first);
  if (!m) return null;
  const nome = m[1]!.trim().replace(/\s+/g, " ");
  return nome.length >= 2 ? nome.slice(0, 200) : null;
}

export function isEventoTipoMensagem(tipo: string): boolean {
  return normalizeMacroName(tipo) === "EVENTO";
}

export function syntheticMidFromDedupeKey(dedupeKey: string): string {
  const hash = crypto.createHash("sha256").update(dedupeKey, "utf8").digest();
  let n = 0;
  for (let i = 0; i < 7; i++) {
    n = n * 256 + hash[i]!;
  }
  // Keep result as a safe integer inside the reserved span.
  const offset = n % SYNTHETIC_MID_SPAN;
  return String(SYNTHETIC_MID_BASE + offset);
}

export function isSyntheticMid(mId: string | number | bigint): boolean {
  try {
    const n = typeof mId === "bigint" ? mId : BigInt(String(mId));
    return n >= BigInt(SYNTHETIC_MID_BASE) && n < BigInt(SYNTHETIC_MID_BASE + SYNTHETIC_MID_SPAN);
  } catch {
    return false;
  }
}

function parseOdm(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const n = Math.trunc(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  const s = asTrimmedString(value).replace(/\./g, "").replace(",", ".");
  const n = Number.parseInt(s, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseLogFlag(value: unknown): boolean {
  const s = asTrimmedString(value).toUpperCase();
  return s === "SIM" || s === "S" || s === "YES" || s === "TRUE" || s === "1";
}

export function isMacroTipoMensagem(tipo: string): boolean {
  return normalizeMacroName(tipo) === "MACRO";
}

/**
 * Normalizes portal XLS rows into importable macros + driver logins (evt59).
 * Accepts Tipo=Macro and Tipo=Evento with "Senha identificada, condutor NOME".
 * Applies skipFromIso overlap filter when provided.
 */
export function normalizeXlsMacroRows(
  rows: XlsMacroRawRow[],
  options?: { skipFromIso?: string | null }
): { items: NormalizedImportMacro[]; stats: ParseXlsMacroStats } {
  const skipFromMs =
    options?.skipFromIso && Number.isFinite(Date.parse(options.skipFromIso))
      ? Date.parse(options.skipFromIso)
      : null;

  const errors: string[] = [];
  const plates = new Set<string>();
  const seenKeys = new Set<string>();
  const items: NormalizedImportMacro[] = [];
  let rowsMacro = 0;
  let rowsDriverLogin = 0;
  let rowsAcceptedMacros = 0;
  let rowsAcceptedDriverLogins = 0;
  let rowsSkippedOverlap = 0;
  let rowsSkippedInvalid = 0;
  let internalDuplicates = 0;
  let unmatchedMacroNames = 0;
  let periodStartIso: string | null = null;
  let periodEndIso: string | null = null;

  for (const row of rows) {
    const tipo = asTrimmedString(row.tipoMensagem);
    const isMacro = isMacroTipoMensagem(tipo);
    const isEvento = isEventoTipoMensagem(tipo);
    if (!isMacro && !isEvento) continue;

    const dMac = asTrimmedString(row.descricao);
    let kind: ImportRowKind | null = null;
    let motNome: string | null = null;
    if (isMacro) {
      kind = "macro";
      rowsMacro += 1;
    } else {
      motNome = parseSenhaIdentificadaCondutor(dMac);
      if (!motNome) continue; // outros Eventos (ignição etc.) ignorados
      kind = "driver_login";
      rowsDriverLogin += 1;
    }

    const placa = normalizeSinglePlate(asTrimmedString(row.placa));
    if (!isValidPlate(placa)) {
      rowsSkippedInvalid += 1;
      if (errors.length < 50) errors.push("placa_invalida");
      continue;
    }
    plates.add(placa);

    // Prefer Data; Hora is redundant in portal exports but accepted as fallback.
    const dtIso = cellToBrtIso(row.data) ?? cellToBrtIso(row.hora);
    if (!dtIso) {
      rowsSkippedInvalid += 1;
      if (errors.length < 50) errors.push("datahora_invalida");
      continue;
    }
    const dtMs = Date.parse(dtIso);
    if (!Number.isFinite(dtMs)) {
      rowsSkippedInvalid += 1;
      continue;
    }

    if (periodStartIso === null || dtIso < periodStartIso) periodStartIso = dtIso;
    if (periodEndIso === null || dtIso > periodEndIso) periodEndIso = dtIso;

    if (skipFromMs !== null && dtMs >= skipFromMs) {
      rowsSkippedOverlap += 1;
      continue;
    }

    if (!dMac) {
      rowsSkippedInvalid += 1;
      if (errors.length < 50) errors.push("descricao_vazia");
      continue;
    }

    const sentido = asTrimmedString(row.sentido) || null;
    const dedupeKey =
      kind === "macro"
        ? buildMacroDedupeKey({ placa, dtIso, dMac, sentido })
        : buildDriverLoginDedupeKey({ placa, dtIso, motNome: motNome!, sentido });
    if (seenKeys.has(dedupeKey)) {
      internalDuplicates += 1;
      continue;
    }
    seenKeys.add(dedupeKey);

    const tfrId = kind === "macro" ? resolveTfrIdFromMacroName(dMac) : null;
    if (kind === "macro" && tfrId === null) unmatchedMacroNames += 1;

    const loc = parseLocationParts(asTrimmedString(row.localizacao));
    items.push({
      kind,
      dedupeKey,
      mId: syntheticMidFromDedupeKey(dedupeKey),
      placa,
      dtIso,
      dMac: dMac.slice(0, 4000),
      tfrId,
      sentido,
      lat: parseBrFloat(row.latitude),
      lon: parseBrFloat(row.longitude),
      mun: loc.mun,
      uf: loc.uf,
      rua: loc.rua,
      odm: parseOdm(row.hodometro),
      mLog: parseLogFlag(row.log),
      motNome: kind === "driver_login" ? motNome : null,
    });
    if (kind === "macro") rowsAcceptedMacros += 1;
    else rowsAcceptedDriverLogins += 1;
  }

  return {
    items,
    stats: {
      rowsTotal: rows.length,
      rowsMacro,
      rowsDriverLogin,
      rowsAccepted: items.length,
      rowsAcceptedMacros,
      rowsAcceptedDriverLogins,
      rowsSkippedOverlap,
      rowsSkippedInvalid,
      internalDuplicates,
      plates: Array.from(plates).sort(),
      periodStartIso,
      periodEndIso,
      unmatchedMacroNames,
      errors: Array.from(new Set(errors)),
    },
  };
}

/** Fix period ISO: Date.toISOString is UTC; re-derive from dtIso strings instead. */
export function summarizePeriodFromItems(items: NormalizedImportMacro[]): {
  periodStartIso: string | null;
  periodEndIso: string | null;
} {
  if (items.length === 0) return { periodStartIso: null, periodEndIso: null };
  let min = items[0]!.dtIso;
  let max = items[0]!.dtIso;
  for (const it of items) {
    if (it.dtIso < min) min = it.dtIso;
    if (it.dtIso > max) max = it.dtIso;
  }
  return { periodStartIso: min, periodEndIso: max };
}

export function chunkItems<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  const n = Math.max(1, size);
  for (let i = 0; i < items.length; i += n) chunks.push(items.slice(i, i + n));
  return chunks;
}

export function sha256BufferHex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}
