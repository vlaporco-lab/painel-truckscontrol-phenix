-- Migration 003: Persistent global login brute-force lockout table (idempotent)

CREATE TABLE IF NOT EXISTS tc_auth_lockout (
  scope_key TEXT PRIMARY KEY,
  failed_count BIGINT NOT NULL DEFAULT 0,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
