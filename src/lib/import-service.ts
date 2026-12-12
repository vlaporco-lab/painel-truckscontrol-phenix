import { sql } from "./db";
import { normalizeMacroName } from "./phenix-macros";
import {
  IMPORT_BATCH_MAX_ROWS,
  IMPORT_SOURCE,
  SYNTHETIC_MID_BASE,
  type NormalizedImportMacro,
} from "./xls-macro-import";

/** Instant + content fingerprint so XLS rows collide with live CB (different m_id, null dedupe_key). */
function contentFingerprint(input: {
  veiId: number;
  dtIso: string;
  kind: "macro" | "driver_login";
  dMac: string;
  motNome: string | null;
}): string {
  const instant = Date.parse(input.dtIso);
  const t = Number.isFinite(instant) ? String(instant) : input.dtIso;
  if (input.kind === "driver_login") {
    return `${input.veiId}|${t}|evt59|${normalizeMacroName(input.motNome ?? "")}`;
  }
  return `${input.veiId}|${t}|macro|${normalizeMacroName(input.dMac)}`;
}

function contentFingerprintFromDb(row: {
  vei_id: string;
  dt: string;
  d_mac: string | null;
  evt59: boolean;
  mot_nome: string | null;
  tp_msg: string;
}): string | null {
  const veiId = Number(row.vei_id);
  if (!Number.isSafeInteger(veiId)) return null;
  const instant = Date.parse(row.dt);
  const t = Number.isFinite(instant) ? String(instant) : row.dt;
  if (row.evt59 || Number(row.tp_msg) === 2) {
    return `${veiId}|${t}|evt59|${normalizeMacroName(row.mot_nome ?? "")}`;
  }
  if (Number(row.tp_msg) === 3) {
    return `${veiId}|${t}|macro|${normalizeMacroName(row.d_mac ?? "")}`;
  }
  return null;
}

export interface ImportFileMeta {
  sha256: string;
  relativePath: string;
  byteSize: number;
  placa?: string | null;
  rowsTotal?: number;
  rowsMacros?: number;
  periodStartIso?: string | null;
  periodEndIso?: string | null;
}

function toBigIntText(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!/^-?\d+$/.test(s)) return null;
  return s;
}

/** Oldest message from continuous CB collection (excludes synthetic XLS m_ids). */
export async function getContinuousCollectionSkipFromIso(): Promise<string | null> {
  const rows = await sql<{ min_dt: string | null }>(
    `SELECT MIN(dt)::text AS min_dt
     FROM tc_messages
     WHERE m_id < $1::bigint
        OR COALESCE(source, 'cb') <> $2`,
    [String(SYNTHETIC_MID_BASE), IMPORT_SOURCE]
  );
  return rows[0]?.min_dt ?? null;
}

export async function getImportFileStatus(
  sha256: string
): Promise<{ status: string; rowsInserted: number; importedAt: string | null } | null> {
  const rows = await sql<{
    status: string;
    rows_inserted: string | number;
    imported_at: string | null;
  }>(
    `SELECT status, rows_inserted, imported_at::text
     FROM tc_import_files
     WHERE file_sha256 = $1
     LIMIT 1`,
    [sha256]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    status: row.status,
    rowsInserted: Number(row.rows_inserted) || 0,
    importedAt: row.imported_at,
  };
}

export async function resolvePlacaToVeiId(placa: string): Promise<number | null> {
  const rows = await sql<{ vei_id: string }>(
    `SELECT vei_id::text
     FROM tc_vehicles
     WHERE placa = $1
     ORDER BY CASE WHEN status_espelhamento = 'ativo' THEN 0 ELSE 1 END, vei_id ASC
     LIMIT 1`,
    [placa]
  );
  const raw = rows[0]?.vei_id;
  if (!raw) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

export async function upsertImportedMacrosBatch(
  items: NormalizedImportMacro[]
): Promise<{ inserted: number; skipped: number; missingPlates: string[] }> {
  if (items.length === 0) return { inserted: 0, skipped: 0, missingPlates: [] };
  if (items.length > IMPORT_BATCH_MAX_ROWS) {
    throw new Error(`Lote excede o máximo de ${IMPORT_BATCH_MAX_ROWS} linhas.`);
  }

  const plateCache = new Map<string, number | null>();
  const missing = new Set<string>();
  const resolved: Array<NormalizedImportMacro & { veiId: number }> = [];

  for (const item of items) {
    let veiId = plateCache.get(item.placa);
    if (veiId === undefined) {
      veiId = await resolvePlacaToVeiId(item.placa);
      plateCache.set(item.placa, veiId);
    }
    if (veiId === null) {
      missing.add(item.placa);
      continue;
    }
    resolved.push({ ...item, veiId });
  }

  if (resolved.length === 0) {
    return { inserted: 0, skipped: items.length, missingPlates: Array.from(missing).sort() };
  }

  // Existing XLS rows: synthetic m_id / dedupe_key.
  const existing = await sql<{ m_id: string }>(
    `SELECT m_id::text
     FROM tc_messages
     WHERE m_id = ANY($1::bigint[])
        OR dedupe_key = ANY($2::text[])`,
    [resolved.map((r) => r.mId), resolved.map((r) => r.dedupeKey)]
  );
  const existingSet = new Set(existing.map((e) => e.m_id));
  const existingKeys = new Set(
    (
      await sql<{ dedupe_key: string }>(
        `SELECT dedupe_key FROM tc_messages WHERE dedupe_key = ANY($1::text[])`,
        [resolved.map((r) => r.dedupeKey)]
      )
    ).map((r) => r.dedupe_key)
  );

  // Live CB rows: same vei_id+dt+texto, but real m_id and usually NULL dedupe_key.
  const contentHits = await sql<{
    vei_id: string;
    dt: string;
    d_mac: string | null;
    evt59: boolean;
    mot_nome: string | null;
    tp_msg: string;
  }>(
    `SELECT vei_id::text, dt::text, d_mac, evt59, mot_nome, tp_msg::text
     FROM tc_messages
     WHERE vei_id = ANY($1::bigint[])
       AND dt = ANY($2::timestamptz[])`,
    [resolved.map((r) => r.veiId), resolved.map((r) => r.dtIso)]
  );
  const existingContent = new Set<string>();
  for (const row of contentHits) {
    const fp = contentFingerprintFromDb(row);
    if (fp) existingContent.add(fp);
  }

  const valuesSql: string[] = [];
  const params: unknown[] = [];
  let wouldInsert = 0;

  for (const m of resolved) {
    const contentKey = contentFingerprint(m);
    if (
      existingSet.has(m.mId) ||
      existingKeys.has(m.dedupeKey) ||
      existingContent.has(contentKey)
    ) {
      continue;
    }
    wouldInsert += 1;
    const base = params.length;
    const isLogin = m.kind === "driver_login";
    // Macro: tp_msg=3, evt59=false. Login: tp_msg=2, evt59=true, mot_nome preenchido.
    valuesSql.push(
      `($${base + 1}::bigint,$${base + 2}::bigint,$${base + 3}::timestamptz,NULL,$${base + 4}::integer,NULL,$${base + 5},$${base + 6},$${base + 7},$${base + 8},NULL,$${base + 9},NULL,NULL,$${base + 10}::bigint,NULL,NULL,NULL,$${base + 11},$${base + 12}::bigint,$${base + 13},FALSE,$${base + 14}::boolean,$${base + 15},'{}'::jsonb,$${base + 16},$${base + 17})`
    );
    params.push(
      toBigIntText(m.mId),
      toBigIntText(m.veiId),
      m.dtIso,
      isLogin ? 2 : 3,
      m.lat,
      m.lon,
      m.mun,
      m.uf,
      m.rua,
      toBigIntText(m.odm),
      isLogin ? m.motNome : null,
      isLogin ? null : toBigIntText(m.tfrId),
      m.dMac,
      isLogin,
      m.mLog,
      IMPORT_SOURCE,
      m.dedupeKey
    );
  }

  if (valuesSql.length > 0) {
    await sql(
      `INSERT INTO tc_messages (
         m_id, vei_id, dt, dt_inc, tp_msg, ori, lat, lon, mun, uf, rod, rua,
         vel, evt4, odm, rpm, bat, mot_id, mot_nome, tfr_id, d_mac,
         evt54, evt59, m_log, evt_json, source, dedupe_key
       )
       VALUES ${valuesSql.join(",")}
       ON CONFLICT (m_id) DO NOTHING`,
      params
    );
    // Second protection: unique dedupe_key index may also skip; count after insert.
  }

  const after = await sql<{ c: string }>(
    `SELECT COUNT(*)::text AS c
     FROM tc_messages
     WHERE dedupe_key = ANY($1::text[])`,
    [resolved.map((r) => r.dedupeKey)]
  );
  const present = Number(after[0]?.c ?? 0);
  const inserted = Math.max(0, present - existingKeys.size);
  const skipped = items.length - inserted;

  return {
    inserted: Number.isFinite(inserted) ? inserted : wouldInsert,
    skipped: Number.isFinite(skipped) ? skipped : items.length - wouldInsert,
    missingPlates: Array.from(missing).sort(),
  };
}

export async function markImportFileDone(
  file: ImportFileMeta,
  stats: {
    rowsInserted: number;
    rowsSkipped: number;
    status?: string;
    errorSummary?: string | null;
    meta?: Record<string, unknown>;
  }
): Promise<void> {
  await sql(
    `INSERT INTO tc_import_files (
       file_sha256, relative_path, byte_size, placa,
       rows_total, rows_macros, rows_inserted, rows_skipped,
       period_start, period_end, status, error_summary, meta_json, imported_at
     ) VALUES (
       $1,$2,$3,$4,
       $5,$6,$7,$8,
       $9::timestamptz,$10::timestamptz,$11,$12,$13::jsonb,NOW()
     )
     ON CONFLICT (file_sha256) DO UPDATE SET
       relative_path = EXCLUDED.relative_path,
       byte_size = EXCLUDED.byte_size,
       placa = COALESCE(EXCLUDED.placa, tc_import_files.placa),
       rows_total = EXCLUDED.rows_total,
       rows_macros = EXCLUDED.rows_macros,
       rows_inserted = EXCLUDED.rows_inserted,
       rows_skipped = EXCLUDED.rows_skipped,
       period_start = EXCLUDED.period_start,
       period_end = EXCLUDED.period_end,
       status = EXCLUDED.status,
       error_summary = EXCLUDED.error_summary,
       meta_json = EXCLUDED.meta_json,
       imported_at = NOW()`,
    [
      file.sha256,
      file.relativePath.slice(0, 1000),
      file.byteSize,
      file.placa ?? null,
      file.rowsTotal ?? 0,
      file.rowsMacros ?? 0,
      stats.rowsInserted,
      stats.rowsSkipped,
      file.periodStartIso ?? null,
      file.periodEndIso ?? null,
      stats.status ?? "done",
      stats.errorSummary ?? null,
      JSON.stringify(stats.meta ?? {}),
    ]
  );
}
