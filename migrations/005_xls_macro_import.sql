-- Migration 005: Historical XLS macro import ledger + message provenance (idempotent)

CREATE TABLE IF NOT EXISTS tc_import_files (
  file_sha256 TEXT PRIMARY KEY,
  relative_path TEXT NOT NULL,
  byte_size BIGINT NOT NULL DEFAULT 0,
  placa TEXT,
  rows_total INTEGER NOT NULL DEFAULT 0,
  rows_macros INTEGER NOT NULL DEFAULT 0,
  rows_inserted INTEGER NOT NULL DEFAULT 0,
  rows_skipped INTEGER NOT NULL DEFAULT 0,
  period_start TIMESTAMPTZ,
  period_end TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'done',
  error_summary TEXT,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tc_import_files_imported_at
  ON tc_import_files (imported_at DESC);

ALTER TABLE tc_messages
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'cb';

ALTER TABLE tc_messages
  ADD COLUMN IF NOT EXISTS dedupe_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tc_messages_dedupe_key
  ON tc_messages (dedupe_key)
  WHERE dedupe_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tc_messages_source_dt
  ON tc_messages (source, dt DESC);
