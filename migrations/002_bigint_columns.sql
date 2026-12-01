-- Migration 002: Widen all remaining INTEGER columns to BIGINT (idempotent)
-- Prevents int4 overflow (> 2,147,483,647) on TrucksControl IDs, telemetry fields, and counters.

ALTER TABLE tc_sync_state
  ALTER COLUMN last_duration_ms TYPE BIGINT,
  ALTER COLUMN last_record_count TYPE BIGINT;

ALTER TABLE tc_vehicles
  ALTER COLUMN v_manut TYPE BIGINT;

ALTER TABLE tc_macro_items
  ALTER COLUMN cod TYPE BIGINT;

ALTER TABLE tc_messages
  ALTER COLUMN tp_msg TYPE BIGINT,
  ALTER COLUMN ori TYPE BIGINT,
  ALTER COLUMN vel TYPE BIGINT,
  ALTER COLUMN evt4 TYPE BIGINT,
  ALTER COLUMN rpm TYPE BIGINT;

ALTER TABLE tc_accessories_catalog
  ALTER COLUMN acv_id TYPE BIGINT;
