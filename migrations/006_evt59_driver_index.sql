-- Speeds LATERAL lookup of last driver auth/swap (evt59) per vehicle by dt.
CREATE INDEX IF NOT EXISTS idx_tc_messages_vei_evt59_dt
  ON tc_messages (vei_id, dt DESC, m_id DESC)
  WHERE evt59 = TRUE AND tp_msg <> 3 AND mot_nome IS NOT NULL;
