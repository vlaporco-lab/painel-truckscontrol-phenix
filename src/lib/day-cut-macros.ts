import { toBrtComponents } from "./date-brt";
import {
  isSyntheticMid,
  SYNTHETIC_MID_BASE,
  SYNTHETIC_MID_SPAN,
} from "./xls-macro-import";

/**
 * Corte de dia do relatório de jornada/Bittruck: o segmento é reaberto
 * exatamente às 00:00:00 BRT com a mesma macro. O import grava mId sintético
 * (≥ 8e15). Macro real da CB nesse horário tem mId curto e continua válida.
 * As linhas permanecem no banco; só a leitura e o cálculo as ignoram.
 */
export const SYNTHETIC_MID_EXCLUSIVE_END = SYNTHETIC_MID_BASE + SYNTHETIC_MID_SPAN;

export function isSyntheticMidnightDayCut(
  mId: string | number | bigint,
  dt: Date | string
): boolean {
  if (!isSyntheticMid(mId)) return false;
  const date = dt instanceof Date ? dt : new Date(dt);
  if (!Number.isFinite(date.getTime())) return false;
  const brt = toBrtComponents(date);
  return brt.hours === 0 && brt.minutes === 0 && brt.seconds === 0;
}

/**
 * Predicado SQL: exclui cópia sintética exatamente à meia-noite BRT.
 * `alias` é o alias de tc_messages (ex.: "m"). Sem alias, passe "".
 */
export function sqlExcludeSyntheticMidnightDayCut(alias = "m"): string {
  const col = alias ? `${alias}.` : "";
  return `NOT (
    ${col}m_id >= ${SYNTHETIC_MID_BASE}::bigint
    AND ${col}m_id < ${SYNTHETIC_MID_EXCLUSIVE_END}::bigint
    AND (${col}dt AT TIME ZONE 'America/Sao_Paulo')::time = TIME '00:00:00'
  )`;
}
