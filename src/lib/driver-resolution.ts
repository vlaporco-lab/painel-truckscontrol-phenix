/**
 * Resolução de motorista (Histórico + Macros & Jornada):
 * 1) mot_nome da própria mensagem, se preenchido;
 * 2) senão, último evt59 (troca/login) do mesmo vei_id com dt <= dt da mensagem;
 * 3) senão, mot_atual do veículo só se a mensagem for recente
 *    (janela MOT_ATUAL_FALLBACK_HOURS). Fora dessa janela fica NULL
 *    ("Não identificado" com máscara LGPD) para não atribuir motorista
 *    atual a macros antigas.
 */

export const MOT_ATUAL_FALLBACK_HOURS = 24;

/** LATERAL: último login/troca com nome, mesma placa/vei, dt <= mensagem. */
export const EVT59_DRIVER_LATERAL_JOIN = `
LEFT JOIN LATERAL (
  SELECT e.mot_nome, e.mot_id
  FROM tc_messages e
  WHERE e.vei_id = m.vei_id
    AND e.evt59 = TRUE
    AND e.tp_msg <> 3
    AND e.dt <= m.dt
    AND e.mot_nome IS NOT NULL
    AND BTRIM(e.mot_nome) <> ''
  ORDER BY e.dt DESC, e.m_id DESC
  LIMIT 1
) evt_drv ON TRUE
`;

/** Expressão SQL do nome resolvido (requer join com v e evt_drv). */
export const RESOLVED_MOT_NOME_SQL = `COALESCE(
  NULLIF(BTRIM(m.mot_nome), ''),
  NULLIF(BTRIM(evt_drv.mot_nome), ''),
  CASE
    WHEN m.dt >= (NOW() AT TIME ZONE 'UTC') - make_interval(hours => ${MOT_ATUAL_FALLBACK_HOURS})
    THEN NULLIF(BTRIM(v.mot_atual), '')
    ELSE NULL
  END
)`;

/** Expressão SQL do mot_id resolvido (mensagem ou evt59 anterior). */
export const RESOLVED_MOT_ID_SQL = `COALESCE(m.mot_id, evt_drv.mot_id)`;

export function resolveDriverName(input: {
  motNome: string | null | undefined;
  evt59MotNome: string | null | undefined;
  motAtual: string | null | undefined;
  messageDtMs: number;
  nowMs: number;
  fallbackHours?: number;
}): string | null {
  const own = input.motNome?.trim() || "";
  if (own) return own;
  const fromEvt = input.evt59MotNome?.trim() || "";
  if (fromEvt) return fromEvt;
  const hours = input.fallbackHours ?? MOT_ATUAL_FALLBACK_HOURS;
  const ageMs = input.nowMs - input.messageDtMs;
  if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= hours * 3600_000) {
    const atual = input.motAtual?.trim() || "";
    if (atual) return atual;
  }
  return null;
}
