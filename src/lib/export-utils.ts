import { formatBrtDisplay, formatDurationSecondsPtBr, formatNumBr } from "./date-brt";
import { maskDriverName, normalizeSinglePlate } from "./plate-utils";
import type { FleetMetadataRow, IdleSpeedKpis, IdleSpeedVehicleRow } from "./types";

export const MAX_AUX_CSV_BYTES = 5 * 1024 * 1024; // 5 MB

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function detectDelimiter(headerLine: string): "," | ";" {
  const semicolons = (headerLine.match(/;/g) ?? []).length;
  const commas = (headerLine.match(/,/g) ?? []).length;
  return semicolons >= commas ? ";" : ",";
}

function parseCsvLine(line: string, delimiter: "," | ";"): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function normalizeHeaderName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

export interface AuxCsvParseResult {
  rows: Map<string, FleetMetadataRow>;
  totalRowsRead: number;
  invalidRows: number;
}

export function parseAuxCsv(rawText: string): AuxCsvParseResult {
  const cleaned = stripBom(rawText).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = cleaned.split("\n").filter((l) => l.trim().length > 0);

  if (lines.length < 2) {
    throw new Error("O arquivo CSV precisa conter cabeçalho e ao menos uma linha de dados.");
  }

  const delimiter = detectDelimiter(lines[0]);
  const headers = parseCsvLine(lines[0], delimiter).map(normalizeHeaderName);

  const plateIdx = headers.findIndex((h) =>
    ["placa", "veiculo", "vehicle", "vehicleidentification", "idveiculo"].includes(h)
  );
  if (plateIdx === -1) {
    throw new Error(
      'Coluna "Placa" não encontrada no cabeçalho. Use o modelo: Placa;Filial;Operacao;Modelo.'
    );
  }

  const filialIdx = headers.findIndex((h) => ["filial", "unidade", "base", "garagem"].includes(h));
  const operacaoIdx = headers.findIndex((h) =>
    ["operacao", "rota", "cliente", "contrato", "segmento"].includes(h)
  );
  const modeloIdx = headers.findIndex((h) =>
    ["modelo", "veiculomodelo", "tipo", "categoria", "equipamento"].includes(h)
  );

  const rows = new Map<string, FleetMetadataRow>();
  let invalidRows = 0;

  for (let i = 1; i < lines.length; i++) {
    const cells = parseCsvLine(lines[i], delimiter);
    const rawPlate = cells[plateIdx] ?? "";
    const plate = normalizeSinglePlate(rawPlate);
    if (!plate || plate.length < 4) {
      invalidRows++;
      continue;
    }

    rows.set(plate, {
      plate,
      filial: filialIdx >= 0 ? (cells[filialIdx] ?? "").trim() : "",
      operacao: operacaoIdx >= 0 ? (cells[operacaoIdx] ?? "").trim() : "",
      modelo: modeloIdx >= 0 ? (cells[modeloIdx] ?? "").trim() : "",
    });
  }

  if (rows.size === 0) {
    throw new Error("Nenhuma placa válida foi encontrada nas linhas do CSV.");
  }

  return {
    rows,
    totalRowsRead: lines.length - 1,
    invalidRows,
  };
}

export function buildAuxCsvTemplate(): string {
  const lines = [
    "Placa;Filial;Operacao;Modelo",
    "PHX1A01;Botucatu - SP;Rodoviario Longa Distancia;Volvo FH 540",
    "PHX2B14;Botucatu - SP;Transferencia SP-RJ;Scania R450",
    "PHX3C22;Bauru - SP;Carga Pesada;Mercedes-Benz Actros 2651",
    "PHX4D35;Campinas - SP;Distribuicao Regional;DAF XF 480",
    "PHX5E48;Curitiba - PR;Rodoviario Sul;Scania R540",
  ];
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export function sanitizeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  const trimmedStart = raw.replace(/^\s+/, "");
  const safe =
    typeof value === "string" && /^[=+\-@\t\r]/.test(trimmedStart) ? `'${raw}` : raw;

  if (/[;"\n\r,]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatDriverList(drivers: string[], maskLgpd: boolean): string {
  if (drivers.length === 0) return "—";
  return drivers.map((d) => (maskLgpd ? maskDriverName(d) : d)).join(" / ");
}

export function buildIdleSpeedCsvPtBr(
  rows: IdleSpeedVehicleRow[],
  auxMap: Map<string, FleetMetadataRow>,
  maskLgpd: boolean
): string {
  const hasAux = auxMap.size > 0;
  const header = [
    "Placa",
    ...(hasAux ? ["Filial", "Operacao", "Modelo"] : []),
    "Motoristas",
    "Horas_Motor_Ligado_Parado",
    "Motor_Ligado_Parado_Formatado",
    "Alertas_evt54",
    "Horas_Em_Movimento",
    "Vel_Media_Mov_km_h",
    "Vel_Maxima_km_h",
    "Km_Estimado_Delta_Odm",
    "Posicoes_Validas",
  ];

  const csvRows = rows.map((r) => {
    const meta = auxMap.get(r.placa);
    return [
      sanitizeCsvCell(r.placa),
      ...(hasAux
        ? [
            sanitizeCsvCell(meta?.filial ?? ""),
            sanitizeCsvCell(meta?.operacao ?? ""),
            sanitizeCsvCell(meta?.modelo ?? ""),
          ]
        : []),
      sanitizeCsvCell(formatDriverList(r.drivers, maskLgpd)),
      sanitizeCsvCell(formatNumBr(r.idleHours, 2)),
      sanitizeCsvCell(formatDurationSecondsPtBr(r.idleSeconds)),
      sanitizeCsvCell(r.evt54Count),
      sanitizeCsvCell(formatNumBr(r.movingHours, 2)),
      sanitizeCsvCell(formatNumBr(r.avgMovingSpeedKmh, 1)),
      sanitizeCsvCell(r.maxSpeedKmh),
      sanitizeCsvCell(formatNumBr(r.deltaOdmKm, 1)),
      sanitizeCsvCell(r.validPositionsCount),
    ].join(";");
  });

  return `\uFEFF${[header.join(";"), ...csvRows].join("\r\n")}\r\n`;
}

export function buildIdleSpeedMarkdownForClaude(
  rows: IdleSpeedVehicleRow[],
  kpis: IdleSpeedKpis,
  auxMap: Map<string, FleetMetadataRow>,
  meta: {
    startIso: string;
    endIso: string;
    mode: "live" | "demo";
    maskLgpd: boolean;
    maxGapMinutes: number;
  }
): string {
  const hasAux = auxMap.size > 0;
  const topIdle = [...rows]
    .filter((r) => r.idleSeconds > 0)
    .sort((a, b) => b.idleSeconds - a.idleSeconds)
    .slice(0, 5);

  const headerCols = [
    "Placa",
    ...(hasAux ? ["Filial", "Operação"] : []),
    "Motorista(s)",
    "Motor Ligado Parado (h)",
    "evt54",
    "Em Movimento (h)",
    "Vel. Méd. (km/h)",
    "Vel. Máx. (km/h)",
    "Δ Odômetro (km)",
  ];

  const tableRows = rows.map((r) => {
    const aux = auxMap.get(r.placa);
    return [
      r.placa,
      ...(hasAux
        ? [(aux?.filial || "—").replace(/\|/g, "/"), (aux?.operacao || "—").replace(/\|/g, "/")]
        : []),
      formatDriverList(r.drivers, meta.maskLgpd).replace(/\|/g, "/"),
      `${formatNumBr(r.idleHours, 2)} h (${formatDurationSecondsPtBr(r.idleSeconds)})`,
      String(r.evt54Count),
      formatNumBr(r.movingHours, 2),
      formatNumBr(r.avgMovingSpeedKmh, 1),
      String(r.maxSpeedKmh),
      formatNumBr(r.deltaOdmKm, 1),
    ].join(" | ");
  });

  const lines = [
    `# Relatório de Motor Ligado Parado & Velocidade — TrucksControl (Phenix Transportes)`,
    "",
    `- **Período (BRT):** ${formatBrtDisplay(meta.startIso)} até ${formatBrtDisplay(meta.endIso)}`,
    `- **Origem dos dados:** ${meta.mode === "live" ? "TrucksControl WebService (ao vivo via PostgreSQL)" : "Modo Demonstração (amostra sanitizada)"}`,
    `- **Proteção LGPD:** ${meta.maskLgpd ? "Nomes de motoristas mascarados" : "Nomes completos habilitados pelo operador"}`,
    `- **Regra de cálculo:** intervalos consecutivos \`evt4=1 & vel=0\` com teto de gap de ${meta.maxGapMinutes} min (excluindo macros \`tpMsg=3\` com \`vel=-1\`/\`evt4=-1\`).`,
    "",
    "## KPIs Consolidados",
    `- **Veículos no recorte:** ${kpis.totalVehicles} (${kpis.vehiclesWithIdle} com motor ligado parado > 0)`,
    `- **Total Horas Motor Ligado Parado:** ${formatNumBr(kpis.totalIdleHours, 2)} h (média: ${formatNumBr(kpis.avgIdleHoursPerVehicle, 2)} h/caminhão)`,
    `- **Alertas nativos \`evt54\` (parado excedido):** ${kpis.totalEvt54}`,
    `- **Velocidade máxima registrada:** ${kpis.maxSpeedKmh} km/h`,
    `- **Distância estimada (Σ Δodm):** ${formatNumBr(kpis.totalDeltaOdmKm, 1)} km`,
    "",
    ...(topIdle.length > 0
      ? [
          "## Top 5 Maior Tempo de Motor Ligado Parado",
          ...topIdle.map(
            (r) =>
              `- \`${r.placa}\` (${formatDriverList(r.drivers, meta.maskLgpd)}): **${formatNumBr(r.idleHours, 2)} h** (${formatDurationSecondsPtBr(r.idleSeconds)}) • ${r.evt54Count} alerta(s) evt54`
          ),
          "",
        ]
      : []),
    `## Tabela por Placa (${rows.length} veículos)`,
    "",
    `| ${headerCols.join(" | ")} |`,
    `| ${headerCols.map(() => "---").join(" | ")} |`,
    ...tableRows.map((r) => `| ${r} |`),
  ];

  return lines.join("\n");
}

export function triggerBrowserDownload(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
