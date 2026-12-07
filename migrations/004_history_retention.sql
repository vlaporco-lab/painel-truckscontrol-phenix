-- Migration 004: Indexes for history queries by driver and plate timeline (idempotent)

CREATE INDEX IF NOT EXISTS idx_tc_messages_mot_id_dt
  ON tc_messages (mot_id, dt ASC, m_id ASC)
  WHERE mot_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tc_messages_mot_nome_dt
  ON tc_messages (mot_nome, dt ASC, m_id ASC)
  WHERE mot_nome IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tc_messages_vei_dt_asc
  ON tc_messages (vei_id, dt ASC, m_id ASC);
