import type { DecodedDMac, JourneyFunction } from "./types";

export interface PhenixMacroDefinition {
  cod: number;
  tfrId: number;
  tgrId: number;
  nm: string;
  funcaoJornada: JourneyFunction;
}

export const PHENIX_MAIN_GROUP_ID = 76242;
export const PHENIX_MAIN_GROUP_NAME = "PHENIX 2025 2.0";

/**
 * Official 1-to-1 mapping of Phenix 2025 2.0 (tgrID=76242) x macros-funcoes.jpg
 * validated live in Round 3.
 */
export const PHENIX_17_MACROS: PhenixMacroDefinition[] = [
  { cod: 1, tfrId: 1533259, tgrId: 76242, nm: "TEXTO LIVRE", funcaoJornada: "[Sem Função]" },
  { cod: 2, tfrId: 1533260, tgrId: 76242, nm: "INICIO DE VIAGEM", funcaoJornada: "Início de Direção" },
  { cod: 3, tfrId: 1533261, tgrId: 76242, nm: "CHEGADA NO CLIENTE", funcaoJornada: "Início de Descanso" },
  { cod: 4, tfrId: 1533262, tgrId: 76242, nm: "SEM PROGRAMACAO", funcaoJornada: "Início de Interjornada" },
  { cod: 5, tfrId: 1533263, tgrId: 76242, nm: "CARREGAMENTO", funcaoJornada: "Início de Jornada" },
  { cod: 6, tfrId: 1533264, tgrId: 76242, nm: "FIM CARREGAMENTO", funcaoJornada: "Início de Descanso" },
  { cod: 7, tfrId: 1533265, tgrId: 76242, nm: "DESCARREGAMENTO", funcaoJornada: "Início de Jornada" },
  { cod: 8, tfrId: 1533266, tgrId: 76242, nm: "FIM DE DESCARREGAMENTO", funcaoJornada: "Início de Descanso" },
  { cod: 9, tfrId: 1533267, tgrId: 76242, nm: "REINICIO DE VIAGEM", funcaoJornada: "Início de Direção" },
  { cod: 10, tfrId: 1533268, tgrId: 76242, nm: "FIM DE TRAJETO", funcaoJornada: "Início de Descanso" },
  {
    cod: 11,
    tfrId: 1533269,
    tgrId: 76242,
    nm: "PARADA DE DIRECAO CONTINUA 30 MINUTOS",
    funcaoJornada: "Início de Descanso",
  },
  { cod: 12, tfrId: 1533270, tgrId: 76242, nm: "PARADA PARA ALIMENTACAO", funcaoJornada: "Início de Refeição" },
  {
    cod: 13,
    tfrId: 1533271,
    tgrId: 76242,
    nm: "PARADA PARA ABASTECIMENTO/INFORMACAO",
    funcaoJornada: "Início de Descanso",
  },
  { cod: 14, tfrId: 1533272, tgrId: 76242, nm: "PERNOITE", funcaoJornada: "Início de Interjornada" },
  { cod: 15, tfrId: 1533273, tgrId: 76242, nm: "FIM DE VIAGEM", funcaoJornada: "Início de Interjornada" },
  { cod: 16, tfrId: 1533274, tgrId: 76242, nm: "FIM DE JORNADA", funcaoJornada: "Início de Descanso Semanal" },
  { cod: 17, tfrId: 1533275, tgrId: 76242, nm: "MANUTENCAO/DESENGATE", funcaoJornada: "Início de Interjornada" },
];

export const ALL_JOURNEY_FUNCTIONS: JourneyFunction[] = [
  "Início de Direção",
  "Início de Jornada",
  "Início de Descanso",
  "Início de Refeição",
  "Início de Interjornada",
  "Início de Descanso Semanal",
  "[Sem Função]",
];

const BY_TFR_ID = new Map<number, JourneyFunction>(
  PHENIX_17_MACROS.map((m) => [m.tfrId, m.funcaoJornada])
);

export function normalizeMacroName(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

const MACROS_BY_NAME_LEN = [...PHENIX_17_MACROS].sort(
  (a, b) => normalizeMacroName(b.nm).length - normalizeMacroName(a.nm).length
);

/**
 * Maps free-text macro titles from portal XLS exports onto the official Phenix 17 tfrId.
 * Longer names win first so "FIM CARREGAMENTO" is not stolen by "CARREGAMENTO".
 */
export function resolveTfrIdFromMacroName(macroName: string | null | undefined): number | null {
  if (!macroName) return null;
  const norm = normalizeMacroName(macroName);
  if (!norm) return null;

  if (norm.startsWith("MENSAGEM LIVRE") || norm.startsWith("TEXTO LIVRE")) {
    return 1533259; // TEXTO LIVRE
  }
  if (norm.startsWith("FIM DE CARREGAMENTO") || norm.startsWith("FIM CARREGAMENTO")) {
    return 1533263; // FIM CARREGAMENTO
  }
  if (norm.startsWith("FIM DE DESCARREGAMENTO") || norm.startsWith("FIM DESCARREGAMENTO")) {
    return 1533266;
  }

  for (const m of MACROS_BY_NAME_LEN) {
    const nm = normalizeMacroName(m.nm);
    if (norm.startsWith(nm)) return m.tfrId;
  }
  return null;
}

/**
 * Resolves the Phenix Journey Function from tfrID (exact match) or normalized macro name
 * (handles sibling Phenix macro groups such as 73166, 76068, 76237, 76240, 76094, 73181).
 */
export function resolveJourneyFunction(
  tfrId?: number | null,
  macroName?: string | null
): JourneyFunction {
  if (tfrId !== null && tfrId !== undefined && BY_TFR_ID.has(tfrId)) {
    return BY_TFR_ID.get(tfrId)!;
  }
  if (!macroName) return "[Sem Função]";

  const norm = normalizeMacroName(macroName);
  if (norm.includes("TEXTO LIVRE")) return "[Sem Função]";
  if (norm.startsWith("INICIO DE VIAGEM") || norm.startsWith("REINICIO DE VIAGEM")) {
    return "Início de Direção";
  }
  if (norm.startsWith("FIM DE JORNADA")) return "Início de Descanso Semanal";
  if (
    norm.startsWith("PERNOITE") ||
    norm.startsWith("FIM DE VIAGEM") ||
    norm.startsWith("SEM PROGRAMACAO") ||
    norm.startsWith("MANUTENCAO")
  ) {
    return "Início de Interjornada";
  }
  if (norm.includes("ALIMENTACAO") || norm.includes("REFEICAO")) {
    return "Início de Refeição";
  }
  if (
    norm.startsWith("FIM CARREGAMENTO") ||
    norm.startsWith("FIM DE CARREGAMENTO") ||
    norm.startsWith("FIM DE DESCARREGAMENTO") ||
    norm.startsWith("FIM DESCARREGAMENTO") ||
    norm.startsWith("CHEGADA NO CLIENTE") ||
    norm.startsWith("FIM DE TRAJETO") ||
    norm.includes("DIRECAO CONTINUA") ||
    norm.includes("ABASTECIMENTO")
  ) {
    return "Início de Descanso";
  }
  if (norm.startsWith("CARREGAMENTO") || norm.startsWith("DESCARREGAMENTO")) {
    return "Início de Jornada";
  }

  return "[Sem Função]";
}

/**
 * Decodes structured fields from TrucksControl dMac multiline text, e.g.:
 * "REINICIO DE VIAGEM\n DESTINO:TTE\n KM:385815\n TRAJETO:"
 */
export function decodeDMac(raw: string | null | undefined): DecodedDMac | null {
  if (!raw || !raw.trim()) return null;

  const lines = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return null;

  const titulo = lines[0];
  let destino: string | null = null;
  let km: string | null = null;
  let local: string | null = null;
  let hora: string | null = null;
  let trajeto: string | null = null;
  const extra: string[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const match = /^([A-ZÀ-Ú\s/]+?):\s*(.*)$/i.exec(line);
    if (match) {
      const key = normalizeMacroName(match[1]);
      const val = match[2].trim();
      if (!val) continue;
      if (key === "DESTINO") {
        destino = val;
      } else if (key === "KM" || key === "ODOMETRO") {
        km = val;
      } else if (key === "LOCAL") {
        local = val;
      } else if (key === "HORA" || key === "PREVISAO") {
        hora = val;
      } else if (key === "TRAJETO" || key === "ROTA") {
        trajeto = val;
      } else {
        extra.push(`${match[1].trim()}: ${val}`);
      }
    } else {
      // Skip standard Phenix instructional prompts from observations
      const normLine = normalizeMacroName(line);
      if (
        normLine.startsWith("ENVIAR SEMPRE QUE") ||
        normLine.startsWith("QUANDO COMPLETAR") ||
        normLine === "PARADA"
      ) {
        continue;
      }
      extra.push(line);
    }
  }

  return {
    titulo,
    destino,
    km,
    local,
    hora,
    trajeto,
    observacao: extra.length > 0 ? extra.join(" • ") : null,
  };
}
