import * as XLSX from "xlsx";
import type { XlsMacroRawRow } from "./xls-macro-import";

/** Portal TrucksControl export (mensagem a mensagem). */
const PORTAL_HEADER_ALIASES: Record<keyof XlsMacroRawRow, string[]> = {
  placa: ["placa"],
  sentido: ["sentido"],
  data: ["data"],
  hora: ["hora"],
  localizacao: ["localizacao", "localização", "localizaçao"],
  descricao: ["descricao", "descrição", "descriçao"],
  velocidade: ["velocidade (km/h)", "velocidade"],
  hodometro: ["hodometro", "hodômetro", "odometro", "odômetro"],
  tipoMensagem: ["tipo mensagem", "tipomensagem"],
  log: ["log ?", "log"],
  latitude: ["latitude"],
  longitude: ["longitude"],
};

/**
 * Relatório Bittruck / jornada (segmentos com coluna Macro Mensagem).
 * Mapeado para o mesmo XlsMacroRawRow do portal.
 */
const BITRUCK_FIELD_ALIASES: Record<string, string[]> = {
  placa: ["placa"],
  dataHoraInicial: ["data hora inicial", "data/hora inicial", "datahora inicial"],
  localizacaoInicial: [
    "localizacao inicial",
    "localização inicial",
    "localizaçao inicial",
  ],
  macroMensagem: ["macro mensagem", "macromensagem"],
  odometroInicial: [
    "odometro inicial",
    "odômetro inicial",
    "hodometro inicial",
    "hodômetro inicial",
  ],
  velMedia: ["vel. media (km/h)", "vel. média (km/h)", "vel media (km/h)", "velocidade media"],
};

export type XlsMacroSheetFormat = "portal" | "bitruck";

function normHeader(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function findCol(normalized: string[], aliases: string[]): number | undefined {
  const idx = normalized.findIndex((h) => aliases.includes(h));
  return idx >= 0 ? idx : undefined;
}

function mapPortalHeaders(headerRow: unknown[]): Partial<Record<keyof XlsMacroRawRow, number>> {
  const map: Partial<Record<keyof XlsMacroRawRow, number>> = {};
  const normalized = headerRow.map(normHeader);
  for (const [field, aliases] of Object.entries(PORTAL_HEADER_ALIASES) as Array<
    [keyof XlsMacroRawRow, string[]]
  >) {
    const idx = findCol(normalized, aliases);
    if (idx !== undefined) map[field] = idx;
  }
  return map;
}

function detectFormat(headerRow: unknown[]): XlsMacroSheetFormat | null {
  const normalized = headerRow.map(normHeader);
  const hasPortal =
    findCol(normalized, PORTAL_HEADER_ALIASES.placa) !== undefined &&
    findCol(normalized, PORTAL_HEADER_ALIASES.data) !== undefined &&
    findCol(normalized, PORTAL_HEADER_ALIASES.tipoMensagem) !== undefined;
  if (hasPortal) return "portal";

  const hasBitruck =
    findCol(normalized, BITRUCK_FIELD_ALIASES.placa!) !== undefined &&
    findCol(normalized, BITRUCK_FIELD_ALIASES.dataHoraInicial!) !== undefined &&
    findCol(normalized, BITRUCK_FIELD_ALIASES.macroMensagem!) !== undefined;
  if (hasBitruck) return "bitruck";
  return null;
}

function readPortalRows(matrix: unknown[][], headerRow: unknown[]): XlsMacroRawRow[] {
  const col = mapPortalHeaders(headerRow);
  if (col.placa === undefined || col.tipoMensagem === undefined || col.data === undefined) {
    throw new Error("Cabecalho XLS inesperado: precisa de Placa, Data e Tipo Mensagem.");
  }
  const rows: XlsMacroRawRow[] = [];
  for (let r = 1; r < matrix.length; r++) {
    const line = matrix[r] ?? [];
    if (!line.length) continue;
    const get = (key: keyof XlsMacroRawRow): unknown => {
      const idx = col[key];
      return idx === undefined ? null : (line[idx] ?? null);
    };
    rows.push({
      placa: get("placa"),
      sentido: get("sentido"),
      data: get("data"),
      hora: get("hora"),
      localizacao: get("localizacao"),
      descricao: get("descricao"),
      velocidade: get("velocidade"),
      hodometro: get("hodometro"),
      tipoMensagem: get("tipoMensagem"),
      log: get("log"),
      latitude: get("latitude"),
      longitude: get("longitude"),
    });
  }
  return rows;
}

function readBitruckRows(matrix: unknown[][], headerRow: unknown[]): XlsMacroRawRow[] {
  const normalized = headerRow.map(normHeader);
  const placaIdx = findCol(normalized, BITRUCK_FIELD_ALIASES.placa!);
  const dtIdx = findCol(normalized, BITRUCK_FIELD_ALIASES.dataHoraInicial!);
  const macIdx = findCol(normalized, BITRUCK_FIELD_ALIASES.macroMensagem!);
  const locIdx = findCol(normalized, BITRUCK_FIELD_ALIASES.localizacaoInicial!);
  const odmIdx = findCol(normalized, BITRUCK_FIELD_ALIASES.odometroInicial!);
  const velIdx = findCol(normalized, BITRUCK_FIELD_ALIASES.velMedia!);

  if (placaIdx === undefined || dtIdx === undefined || macIdx === undefined) {
    throw new Error(
      "Cabecalho Bittruck inesperado: precisa de Placa, Data Hora Inicial e Macro Mensagem."
    );
  }

  const rows: XlsMacroRawRow[] = [];
  for (let r = 1; r < matrix.length; r++) {
    const line = matrix[r] ?? [];
    if (!line.length) continue;
    const macro = line[macIdx];
    // Segmentos sem macro não entram (não inventar Tipo Mensagem).
    if (macro === null || macro === undefined || String(macro).trim() === "") continue;

    rows.push({
      placa: line[placaIdx] ?? null,
      sentido: null,
      data: line[dtIdx] ?? null,
      hora: null,
      localizacao: locIdx === undefined ? null : (line[locIdx] ?? null),
      descricao: macro,
      velocidade: velIdx === undefined ? null : (line[velIdx] ?? null),
      hodometro: odmIdx === undefined ? null : (line[odmIdx] ?? null),
      // Força caminho de macro no normalizer (formato Bittruck não tem Tipo Mensagem).
      tipoMensagem: "Macro",
      log: null,
      latitude: null,
      longitude: null,
    });
  }
  return rows;
}

/**
 * Reads a TrucksControl portal .xls/.xlsx or Bittruck macros report into raw rows (no PII logging).
 * Uses numeric Excel serials for dates (cellDates: false) for stable BRT conversion.
 */
export function readPortalXlsMacroRows(buf: Buffer): {
  rows: XlsMacroRawRow[];
  sheetName: string;
  headersFound: string[];
  format: XlsMacroSheetFormat;
} {
  const workbook = XLSX.read(buf, {
    type: "buffer",
    cellDates: false,
    raw: true,
  });
  const sheetName = workbook.SheetNames[0] ?? "Sheet";
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) {
    return { rows: [], sheetName, headersFound: [], format: "portal" };
  }

  const matrix = XLSX.utils.sheet_to_json<(string | number | null)[]>(sheet, {
    header: 1,
    raw: true,
    defval: null,
  }) as unknown[][];

  if (matrix.length < 2) {
    return { rows: [], sheetName, headersFound: [], format: "portal" };
  }

  const headerRow = matrix[0] ?? [];
  const headersFound = headerRow.map((h) => String(h ?? "").trim()).filter(Boolean);
  const format = detectFormat(headerRow);
  if (!format) {
    throw new Error(
      "Cabecalho XLS inesperado: use export do portal (Placa/Data/Tipo Mensagem) ou Bittruck (Placa/Data Hora Inicial/Macro Mensagem)."
    );
  }

  const rows = format === "portal" ? readPortalRows(matrix, headerRow) : readBitruckRows(matrix, headerRow);

  return {
    rows,
    sheetName,
    headersFound,
    format,
  };
}
