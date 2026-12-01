-- Migration 001: Initial TrucksControl Phenix schema (idempotent & additive)

CREATE TABLE IF NOT EXISTS tc_sync_state (
  endpoint TEXT PRIMARY KEY,
  ultimo_mid BIGINT NOT NULL DEFAULT 1,
  last_sync_at TIMESTAMPTZ,
  next_allowed_at TIMESTAMPTZ,
  cooldown_until TIMESTAMPTZ,
  last_status TEXT NOT NULL DEFAULT 'idle',
  last_error_code TEXT,
  last_error_message TEXT,
  last_duration_ms INTEGER,
  last_record_count INTEGER NOT NULL DEFAULT 0,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tc_vehicles (
  vei_id BIGINT PRIMARY KEY,
  placa TEXT NOT NULL,
  chassi TEXT,
  eqp TEXT,
  vs TEXT,
  t_mac BOOLEAN NOT NULL DEFAULT FALSE,
  t_cmd BOOLEAN NOT NULL DEFAULT FALSE,
  mot_atual TEXT,
  val_espelhamento TEXT,
  v_manut INTEGER NOT NULL DEFAULT 0,
  ativo_vc_tgr_id BIGINT,
  ativo_cv_tgr_id BIGINT,
  fms_ativo BOOLEAN NOT NULL DEFAULT FALSE,
  acessorios_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status_espelhamento TEXT NOT NULL DEFAULT 'ativo',
  prop_nome TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tc_macro_groups (
  tgr_id BIGINT PRIMARY KEY,
  nm TEXT NOT NULL,
  d_grupo TEXT,
  tp TEXT,
  emb TEXT,
  tec TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tc_macro_items (
  tfr_id BIGINT PRIMARY KEY,
  tgr_id BIGINT NOT NULL,
  cod INTEGER,
  nm TEXT NOT NULL,
  funcao_jornada TEXT NOT NULL DEFAULT '[Sem Função]',
  tp TEXT,
  dir TEXT,
  exc BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tc_messages (
  m_id BIGINT PRIMARY KEY,
  vei_id BIGINT NOT NULL,
  dt TIMESTAMPTZ NOT NULL,
  dt_inc TIMESTAMPTZ,
  tp_msg INTEGER NOT NULL,
  ori INTEGER,
  lat DOUBLE PRECISION,
  lon DOUBLE PRECISION,
  mun TEXT,
  uf TEXT,
  rod TEXT,
  rua TEXT,
  vel INTEGER,
  evt4 INTEGER,
  odm BIGINT,
  rpm INTEGER,
  bat DOUBLE PRECISION,
  mot_id BIGINT,
  mot_nome TEXT,
  tfr_id BIGINT,
  d_mac TEXT,
  evt54 BOOLEAN NOT NULL DEFAULT FALSE,
  evt59 BOOLEAN NOT NULL DEFAULT FALSE,
  m_log BOOLEAN NOT NULL DEFAULT FALSE,
  evt_json JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS tc_accessories_catalog (
  acv_id INTEGER PRIMARY KEY,
  descricao TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tc_revoked_sessions (
  jti TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tc_messages_vei_dt ON tc_messages (vei_id, dt DESC);
CREATE INDEX IF NOT EXISTS idx_tc_messages_tp_dt ON tc_messages (tp_msg, dt DESC);
CREATE INDEX IF NOT EXISTS idx_tc_messages_dt ON tc_messages (dt DESC);
CREATE INDEX IF NOT EXISTS idx_tc_vehicles_status_placa ON tc_vehicles (status_espelhamento, placa);
CREATE INDEX IF NOT EXISTS idx_tc_macro_items_tgr ON tc_macro_items (tgr_id, cod);
CREATE INDEX IF NOT EXISTS idx_tc_revoked_sessions_exp ON tc_revoked_sessions (expires_at);
