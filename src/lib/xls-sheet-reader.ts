import * as XLSX from "xlsx";
import type { XlsMacroRawRow } from "./xls-macro-import";

const HEADER_ALIASES: Record<keyof XlsMacroRawRow, string[]> = {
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

function normHeader(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function mapHeaders(headerRow: unknown[]): Partial<Record<keyof XlsMacroRawRow, number>> {
  const map: Partial<Record<keyof XlsMacroRawRow, number>> = {};
  const normalized = headerRow.map(normHeader);
  for (const [field, aliases] of Object.entries(HEADER_ALIASES) as Array<
    [keyof XlsMacroRawRow, string[]]
  >) {
    const idx = normalized.findIndex((h) => aliases.includes(h));
    if (idx >= 0) map[field] = idx;
  }
  return map;
}

/**
 * Reads a TrucksControl portal .xls/.xlsx buffer into raw row objects (no PII logging).
 * Uses numeric Excel serials for dates (cellDates: false) for stable BRT conversion.
 */
export function readPortalXlsMacroRows(buf: Buffer): {
  rows: XlsMacroRawRow[];
  sheetName: string;
  headersFound: string[];
} {
  const workbook = XLSX.read(buf, {
    type: "buffer",
    cellDates: false,
    raw: true,
  });
  const sheetName = workbook.SheetNames[0] ?? "Sheet";
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) {
    return { rows: [], sheetName, headersFound: [] };
  }

  const matrix = XLSX.utils.sheet_to_json<(string | number | null)[]>(sheet, {
    header: 1,
    raw: true,
    defval: null,
  }) as unknown[][];

  if (matrix.length < 2) {
    return { rows: [], sheetName, headersFound: [] };
  }

  const headerRow = matrix[0] ?? [];
  const col = mapHeaders(headerRow);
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

  return {
    rows,
    sheetName,
    headersFound: headerRow.map((h) => String(h ?? "").trim()).filter(Boolean),
  };
}
