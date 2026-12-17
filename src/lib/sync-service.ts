import { sql, withTrySyncLock } from "./db";
import { ensureDemoDataSeeded } from "./demo-seed";
import {
  fetchAccessoryCatalog,
  fetchActiveVehicles,
  fetchEmbeddedMacroGroups,
  fetchMacroGroups,
  fetchMacroItems,
  fetchMessagesCB,
  fetchPendingMirroringVehicles,
  fetchServerTime,
  fetchVehicleAccessories,
  isLiveTrucksControlConfigured,
  TrucksControlApiError,
  type ParsedAccessoryCatalog,
  type ParsedAccessoryLink,
  type ParsedEmbeddedMacroGroup,
  type ParsedMacroGroup,
  type ParsedMacroItem,
  type ParsedPendingVehicle,
  type ParsedTcMessage,
  type ParsedTcVehicle,
} from "./truckscontrol";
import { formatIsoBrt } from "./date-brt";
import type { DataMode } from "./types";
import { IMPORT_SOURCE, SYNTHETIC_MID_BASE } from "./xls-macro-import";

const SYNC_LOCK_ID = 7272901;

// Conservative intervals above observed Round 3 rate limits
const INTERVAL_MS = {
  RequestDataHoraServidor: 60 * 1000, // 60s
  RequestMensagemCB: 45 * 1000, // 45s (spec: max 1x/45s)
  RequestVeiculo: 10 * 60 * 1000, // 10 min
  RequestEspelhamentoPendenteVeiculo: 10 * 60 * 1000, // 10 min
  RequestAcessorioVeiculo: 10 * 60 * 1000, // 10 min
  RequestGrupoMacroEmbarcado: 10 * 60 * 1000, // 10 min
  RequestAcessorio: 30 * 60 * 1000, // 30 min
  RequestGrupoMacro: 30 * 60 * 1000, // 30 min
  RequestItemMacro: 30 * 60 * 1000, // 30 min
} as const;

const CODE_7_COOLDOWN_MS = 7 * 60 * 1000; // 7 min cooldown on ErrorRequest codigo=7
const GENERIC_ERROR_BACKOFF_MS = 60 * 1000; // 60s backoff on other errors to prevent retry storms
/** Position-message (tp_msg=2) retention. Default 180 days; override with MESSAGE_RETENTION_DAYS. */
export function getMessageRetentionDays(): number {
  const raw = process.env.MESSAGE_RETENTION_DAYS?.trim();
  if (!raw) return 180;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 180;
  return Math.max(30, Math.min(730, Math.floor(parsed)));
}
const DEFAULT_BATCH_SIZE = 200;

interface SyncStateRow {
  endpoint: string;
  ultimo_mid: string;
  last_sync_at: string | null;
  next_allowed_at: string | null;
  cooldown_until: string | null;
  last_status?: string | null;
  last_error_code?: string | null;
  last_error_message?: string | null;
}

export interface SyncRunOptions {
  /** Soft wall-clock budget in milliseconds; secondary catalogs yield if exceeded after critical syncs. */
  timeBudgetMs?: number;
}

export type MensagemCbAnomalyReason =
  | "zero_items_high_lag"
  | "zero_items_active_fleet"
  | "suspicious_mid_jump";

export interface SyncRunResult {
  mode: DataMode;
  executedAtIso: string;
  lockAcquired: boolean;
  fleetGateOpen: boolean;
  ran: string[];
  skipped: Array<{ endpoint: string; reason: string }>;
  errors: Array<{ endpoint: string; code: string; message: string }>;
  messagesInserted: number;
  /** Anomalia CB detectada neste ciclo (sem payloads). */
  cbAnomaly?: boolean;
  cbAnomalyReasons?: MensagemCbAnomalyReason[];
  /** Quantas buscas CB extras foram feitas no ciclo (0 = sem retry). */
  cbAnomalyRetries?: number;
  /** true se a anomalia persistiu após o(s) retry(s). */
  cbAnomalyPersisted?: boolean;
}

function dedupeByKey<T, K>(items: T[], getKey: (item: T) => K): T[] {
  const map = new Map<K, T>();
  for (const item of items) {
    map.set(getKey(item), item);
  }
  return Array.from(map.values());
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Safely serializes an integer for PostgreSQL BIGINT parameters as text so `pg`
 * never attempts 32-bit int4 binding and out-of-range values never break a batch.
 */
function toSafeBigIntParam(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isSafeInteger(Math.trunc(value))) {
    return null;
  }
  return String(Math.trunc(value));
}

export async function upsertActiveVehiclesBatch(items: ParsedTcVehicle[]): Promise<number> {
  const unique = dedupeByKey(items, (v) => v.veiId);
  for (const chunk of chunkArray(unique, DEFAULT_BATCH_SIZE)) {
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    for (const v of chunk) {
      const base = params.length;
      valuesSql.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},'ativo',NOW())`
      );
      params.push(
        toSafeBigIntParam(v.veiId),
        v.placa,
        v.chassi,
        v.eqp,
        v.vs,
        v.tMac,
        v.tCmd,
        v.motAtual,
        v.valEspelhamento,
        toSafeBigIntParam(v.vManut) ?? "0"
      );
    }
    await sql(
      `INSERT INTO tc_vehicles (
         vei_id, placa, chassi, eqp, vs, t_mac, t_cmd, mot_atual,
         val_espelhamento, v_manut, status_espelhamento, updated_at
       )
       VALUES ${valuesSql.join(",")}
       ON CONFLICT (vei_id) DO UPDATE SET
         placa = EXCLUDED.placa,
         chassi = EXCLUDED.chassi,
         eqp = EXCLUDED.eqp,
         vs = EXCLUDED.vs,
         t_mac = EXCLUDED.t_mac,
         t_cmd = EXCLUDED.t_cmd,
         mot_atual = COALESCE(EXCLUDED.mot_atual, tc_vehicles.mot_atual),
         val_espelhamento = EXCLUDED.val_espelhamento,
         v_manut = EXCLUDED.v_manut,
         status_espelhamento = 'ativo',
         updated_at = NOW()`,
      params
    );
  }
  return unique.length;
}

export async function upsertPendingVehiclesBatch(items: ParsedPendingVehicle[]): Promise<number> {
  const unique = dedupeByKey(items, (p) => p.veiId);
  for (const chunk of chunkArray(unique, DEFAULT_BATCH_SIZE)) {
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    for (const p of chunk) {
      const base = params.length;
      valuesSql.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},'pendente',NOW())`);
      params.push(toSafeBigIntParam(p.veiId), p.placa, p.valEspelhamento, p.propNome);
    }
    await sql(
      `INSERT INTO tc_vehicles (
         vei_id, placa, val_espelhamento, prop_nome, status_espelhamento, updated_at
       )
       VALUES ${valuesSql.join(",")}
       ON CONFLICT (vei_id) DO UPDATE SET
         placa = EXCLUDED.placa,
         val_espelhamento = COALESCE(EXCLUDED.val_espelhamento, tc_vehicles.val_espelhamento),
         prop_nome = COALESCE(EXCLUDED.prop_nome, tc_vehicles.prop_nome),
         status_espelhamento = CASE
           WHEN tc_vehicles.status_espelhamento = 'ativo' THEN 'ativo'
           ELSE 'pendente'
         END,
         updated_at = NOW()`,
      params
    );
  }

  const pendingIds = unique.map((p) => p.veiId);
  if (pendingIds.length === 0) {
    await sql("DELETE FROM tc_vehicles WHERE status_espelhamento = 'pendente'");
  } else {
    await sql(
      "DELETE FROM tc_vehicles WHERE status_espelhamento = 'pendente' AND NOT (vei_id = ANY($1::bigint[]))",
      [pendingIds]
    );
  }
  return unique.length;
}

export async function upsertAccessoryCatalogBatch(items: ParsedAccessoryCatalog[]): Promise<number> {
  const unique = dedupeByKey(items, (a) => a.acvId);
  for (const chunk of chunkArray(unique, DEFAULT_BATCH_SIZE)) {
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    for (const a of chunk) {
      const base = params.length;
      valuesSql.push(`($${base + 1},$${base + 2},NOW())`);
      params.push(toSafeBigIntParam(a.acvId), a.descricao);
    }
    await sql(
      `INSERT INTO tc_accessories_catalog (acv_id, descricao, updated_at)
       VALUES ${valuesSql.join(",")}
       ON CONFLICT (acv_id) DO UPDATE SET
         descricao = EXCLUDED.descricao,
         updated_at = NOW()`,
      params
    );
  }
  return unique.length;
}

export async function updateVehicleAccessoriesBatch(items: ParsedAccessoryLink[]): Promise<number> {
  const byVehicle = new Map<number, number[]>();
  for (const link of items) {
    const list = byVehicle.get(link.veiId) ?? [];
    if (!list.includes(link.acvId)) list.push(link.acvId);
    byVehicle.set(link.veiId, list);
  }
  const entries = Array.from(byVehicle.entries());
  for (const chunk of chunkArray(entries, DEFAULT_BATCH_SIZE)) {
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    for (const [veiId, acvIds] of chunk) {
      const base = params.length;
      valuesSql.push(`($${base + 1}::bigint,$${base + 2}::jsonb,$${base + 3}::boolean)`);
      params.push(veiId, JSON.stringify(acvIds), acvIds.includes(33));
    }
    await sql(
      `UPDATE tc_vehicles AS v
       SET acessorios_json = u.acessorios_json,
           fms_ativo = u.fms_ativo,
           updated_at = NOW()
       FROM (VALUES ${valuesSql.join(",")}) AS u(vei_id, acessorios_json, fms_ativo)
       WHERE v.vei_id = u.vei_id`,
      params
    );
  }
  return entries.length;
}

export async function upsertMacroGroupsBatch(items: ParsedMacroGroup[]): Promise<number> {
  const unique = dedupeByKey(items, (g) => g.tgrId);
  for (const chunk of chunkArray(unique, DEFAULT_BATCH_SIZE)) {
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    for (const g of chunk) {
      const base = params.length;
      valuesSql.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},NOW())`);
      params.push(toSafeBigIntParam(g.tgrId), g.nm, g.dGrupo, g.tp, g.emb, g.tec);
    }
    await sql(
      `INSERT INTO tc_macro_groups (tgr_id, nm, d_grupo, tp, emb, tec, updated_at)
       VALUES ${valuesSql.join(",")}
       ON CONFLICT (tgr_id) DO UPDATE SET
         nm = EXCLUDED.nm,
         d_grupo = EXCLUDED.d_grupo,
         tp = EXCLUDED.tp,
         emb = EXCLUDED.emb,
         tec = EXCLUDED.tec,
         updated_at = NOW()`,
      params
    );
  }
  return unique.length;
}

export async function upsertMacroItemsBatch(items: ParsedMacroItem[]): Promise<number> {
  const unique = dedupeByKey(items, (it) => it.tfrId);
  for (const chunk of chunkArray(unique, DEFAULT_BATCH_SIZE)) {
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    for (const it of chunk) {
      const base = params.length;
      valuesSql.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},NOW())`
      );
      params.push(
        toSafeBigIntParam(it.tfrId),
        toSafeBigIntParam(it.tgrId),
        toSafeBigIntParam(it.cod),
        it.nm,
        it.funcaoJornada,
        it.tp,
        it.dir,
        it.exc
      );
    }
    await sql(
      `INSERT INTO tc_macro_items (tfr_id, tgr_id, cod, nm, funcao_jornada, tp, dir, exc, updated_at)
       VALUES ${valuesSql.join(",")}
       ON CONFLICT (tfr_id) DO UPDATE SET
         tgr_id = EXCLUDED.tgr_id,
         cod = EXCLUDED.cod,
         nm = EXCLUDED.nm,
         funcao_jornada = EXCLUDED.funcao_jornada,
         tp = EXCLUDED.tp,
         dir = EXCLUDED.dir,
         exc = EXCLUDED.exc,
         updated_at = NOW()`,
      params
    );
  }
  return unique.length;
}

export async function updateEmbeddedMacroGroupsBatch(
  items: ParsedEmbeddedMacroGroup[]
): Promise<number> {
  const unique = dedupeByKey(items, (emb) => emb.veiId);
  for (const chunk of chunkArray(unique, DEFAULT_BATCH_SIZE)) {
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    for (const emb of chunk) {
      const base = params.length;
      valuesSql.push(`($${base + 1}::bigint,$${base + 2}::bigint,$${base + 3}::bigint)`);
      params.push(emb.veiId, emb.ativoVcTgrId, emb.ativoCvTgrId);
    }
    await sql(
      `UPDATE tc_vehicles AS v
       SET ativo_vc_tgr_id = u.ativo_vc_tgr_id,
           ativo_cv_tgr_id = u.ativo_cv_tgr_id,
           updated_at = NOW()
       FROM (VALUES ${valuesSql.join(",")}) AS u(vei_id, ativo_vc_tgr_id, ativo_cv_tgr_id)
       WHERE v.vei_id = u.vei_id`,
      params
    );
  }
  return unique.length;
}

export async function upsertMessagesBatch(items: ParsedTcMessage[]): Promise<number> {
  const unique = dedupeByKey(items, (m) => m.mId);
  // 25 columns per row -> 200 rows = 5,000 bind parameters per query (Postgres limit: 65,535)
  for (const chunk of chunkArray(unique, DEFAULT_BATCH_SIZE)) {
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    for (const m of chunk) {
      const base = params.length;
      valuesSql.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13},$${base + 14},$${base + 15},$${base + 16},$${base + 17},$${base + 18},$${base + 19},$${base + 20},$${base + 21},$${base + 22},$${base + 23},$${base + 24},$${base + 25}::jsonb)`
      );
      params.push(
        toSafeBigIntParam(m.mId),
        toSafeBigIntParam(m.veiId),
        m.dtIso,
        m.dtIncIso,
        toSafeBigIntParam(m.tpMsg) ?? "2",
        toSafeBigIntParam(m.ori),
        m.lat,
        m.lon,
        m.mun,
        m.uf,
        m.rod,
        m.rua,
        toSafeBigIntParam(m.vel),
        toSafeBigIntParam(m.evt4),
        toSafeBigIntParam(m.odm),
        toSafeBigIntParam(m.rpm),
        m.bat,
        toSafeBigIntParam(m.motId),
        m.motNome,
        toSafeBigIntParam(m.tfrId),
        m.dMac,
        m.evt54,
        m.evt59,
        m.mLog,
        JSON.stringify(m.evtJson)
      );
    }
    await sql(
      `INSERT INTO tc_messages (
         m_id, vei_id, dt, dt_inc, tp_msg, ori, lat, lon, mun, uf, rod, rua,
         vel, evt4, odm, rpm, bat, mot_id, mot_nome, tfr_id, d_mac,
         evt54, evt59, m_log, evt_json
       )
       VALUES ${valuesSql.join(",")}
       ON CONFLICT (m_id) DO NOTHING`,
      params
    );
  }
  return unique.length;
}

async function getEndpointState(endpoint: string): Promise<SyncStateRow | null> {
  const rows = await sql<SyncStateRow>(
    `SELECT endpoint, ultimo_mid::text, last_sync_at::text, next_allowed_at::text, cooldown_until::text,
            last_status, last_error_code, last_error_message
     FROM tc_sync_state WHERE endpoint = $1 LIMIT 1`,
    [endpoint]
  );
  return rows[0] ?? null;
}

/**
 * Resolves the RequestMensagemCB cursor.
 * When ultimo_mid is missing/≤1 (cold start), seeds from MAX(m_id) of **live CB**
 * rows only — excludes XLS synthetic ids (≥ SYNTHETIC_MID_BASE) and import source.
 */
export async function resolveMensagemCbCursor(
  storedUltimoMid: string | null | undefined
): Promise<number> {
  const stateMid = Number(storedUltimoMid ?? "1") || 1;
  if (stateMid > 1) return stateMid;

  const maxRow = await sql<{ max_mid: string | null }>(
    `SELECT MAX(m_id)::text AS max_mid
     FROM tc_messages
     WHERE m_id < $1::bigint
       AND COALESCE(source, 'cb') <> $2`,
    [String(SYNTHETIC_MID_BASE), IMPORT_SOURCE]
  );
  const existingMax = Number(maxRow[0]?.max_mid ?? "1") || 1;
  return existingMax > 1 ? existingMax : 1;
}

export interface SeedMensagemCbCursorOptions {
  /** Default true — limpa cooldown_until / next_allowed_at (ex. código 7). */
  clearCooldown?: boolean;
  /** Motivo operacional gravado em meta_json.cursorSeed (sem secrets). */
  reason?: string;
}

export interface SeedMensagemCbCursorResult {
  previousUltimoMid: string;
  newUltimoMid: string;
}

/**
 * Seeds RequestMensagemCB.ultimo_mid to a real TC mid (ops recovery after cold-start).
 * Rejects mid ≤ 1 and synthetic XLS range (≥ SYNTHETIC_MID_BASE).
 */
export async function seedMensagemCbCursor(
  mid: number | string,
  options?: SeedMensagemCbCursorOptions
): Promise<SeedMensagemCbCursorResult> {
  const raw = typeof mid === "string" ? mid.trim() : mid;
  const parsed = typeof raw === "string" ? Number(raw) : Number(raw);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed <= 1 ||
    parsed >= SYNTHETIC_MID_BASE
  ) {
    throw new Error(
      `ultimoMid inválido: informe inteiro > 1 e < ${SYNTHETIC_MID_BASE} (não sintético XLS).`
    );
  }

  const clearCooldown = options?.clearCooldown !== false;
  const reason =
    options?.reason?.trim() || "post_revive_cold_start_code7_loop";

  const existing = await sql<{ ultimo_mid: string }>(
    `SELECT ultimo_mid::text FROM tc_sync_state WHERE endpoint = 'RequestMensagemCB' LIMIT 1`
  );
  const previousUltimoMid = existing[0]?.ultimo_mid ?? "1";
  const newUltimoMid = String(Math.trunc(parsed));

  const cursorSeed = {
    cursorSeed: {
      atIso: new Date().toISOString(),
      fromMid: Number(previousUltimoMid) || 1,
      toMid: Math.trunc(parsed),
      reason,
    },
  };

  if (clearCooldown) {
    await sql(
      `INSERT INTO tc_sync_state (
         endpoint, ultimo_mid, cooldown_until, next_allowed_at,
         last_status, last_error_code, last_error_message, meta_json, updated_at
       )
       VALUES (
         'RequestMensagemCB', $1::bigint, NULL, NULL,
         'idle', NULL, NULL, $2::jsonb, NOW()
       )
       ON CONFLICT (endpoint) DO UPDATE SET
         ultimo_mid = EXCLUDED.ultimo_mid,
         cooldown_until = NULL,
         next_allowed_at = NULL,
         last_status = 'idle',
         last_error_code = NULL,
         last_error_message = NULL,
         meta_json = COALESCE(tc_sync_state.meta_json, '{}'::jsonb) || EXCLUDED.meta_json,
         updated_at = NOW()`,
      [newUltimoMid, JSON.stringify(cursorSeed)]
    );
  } else {
    await sql(
      `INSERT INTO tc_sync_state (
         endpoint, ultimo_mid, last_status, last_error_code, last_error_message,
         meta_json, updated_at
       )
       VALUES (
         'RequestMensagemCB', $1::bigint, 'idle', NULL, NULL, $2::jsonb, NOW()
       )
       ON CONFLICT (endpoint) DO UPDATE SET
         ultimo_mid = EXCLUDED.ultimo_mid,
         last_status = 'idle',
         last_error_code = NULL,
         last_error_message = NULL,
         meta_json = COALESCE(tc_sync_state.meta_json, '{}'::jsonb) || EXCLUDED.meta_json,
         updated_at = NOW()`,
      [newUltimoMid, JSON.stringify(cursorSeed)]
    );
  }

  return { previousUltimoMid, newUltimoMid };
}

function canRunEndpoint(state: SyncStateRow | null, nowMs: number): { ok: true } | { ok: false; reason: string } {
  if (!state) return { ok: true };
  if (state.cooldown_until) {
    const cdMs = new Date(state.cooldown_until).getTime();
    if (Number.isFinite(cdMs) && cdMs > nowMs) {
      const remSec = Math.ceil((cdMs - nowMs) / 1000);
      return { ok: false, reason: `cooldown_codigo_7 (${remSec}s restantes)` };
    }
  }
  if (state.next_allowed_at) {
    const nextMs = new Date(state.next_allowed_at).getTime();
    if (Number.isFinite(nextMs) && nextMs > nowMs) {
      const remSec = Math.ceil((nextMs - nowMs) / 1000);
      return { ok: false, reason: `intervalo_minimo (${remSec}s restantes)` };
    }
  }
  return { ok: true };
}

export async function recordEndpointSuccess(
  endpoint: string,
  intervalMs: number,
  durationMs: number,
  recordCount: number,
  ultimoMid?: number,
  metaJson?: Record<string, unknown>
): Promise<void> {
  const now = new Date();
  const nextAllowed = new Date(now.getTime() + intervalMs);
  await sql(
    `INSERT INTO tc_sync_state (
       endpoint, ultimo_mid, last_sync_at, next_allowed_at, cooldown_until,
       last_status, last_error_code, last_error_message, last_duration_ms,
       last_record_count, meta_json, updated_at
     )
     VALUES ($1, COALESCE($2::bigint, 1::bigint), $3, $4, NULL, 'ok', NULL, NULL, $5::bigint, $6::bigint, COALESCE($7::jsonb, '{}'::jsonb), NOW())
     ON CONFLICT (endpoint) DO UPDATE SET
       ultimo_mid = COALESCE($2::bigint, tc_sync_state.ultimo_mid),
       last_sync_at = EXCLUDED.last_sync_at,
       next_allowed_at = EXCLUDED.next_allowed_at,
       cooldown_until = NULL,
       last_status = 'ok',
       last_error_code = NULL,
       last_error_message = NULL,
       last_duration_ms = EXCLUDED.last_duration_ms,
       last_record_count = EXCLUDED.last_record_count,
       meta_json = CASE
         WHEN $7 IS NOT NULL THEN COALESCE(tc_sync_state.meta_json, '{}'::jsonb) || $7::jsonb
         ELSE tc_sync_state.meta_json
       END,
       updated_at = NOW()`,
    [
      endpoint,
      toSafeBigIntParam(ultimoMid),
      now.toISOString(),
      nextAllowed.toISOString(),
      toSafeBigIntParam(durationMs) ?? "0",
      toSafeBigIntParam(recordCount) ?? "0",
      metaJson ? JSON.stringify(metaJson) : null,
    ]
  );
}

export async function recordEndpointError(
  endpoint: string,
  err: unknown
): Promise<{ code: string; message: string }> {
  const code = err instanceof TrucksControlApiError ? err.code : "ERR";
  const message =
    err instanceof Error ? err.message.slice(0, 220) : "Falha desconhecida ao consultar WebService.";
  const now = new Date();
  const isCode7 = code === "7";
  const cooldownUntil = isCode7 ? new Date(now.getTime() + CODE_7_COOLDOWN_MS).toISOString() : null;
  const nextAllowedAt = new Date(
    now.getTime() + (isCode7 ? CODE_7_COOLDOWN_MS : GENERIC_ERROR_BACKOFF_MS)
  ).toISOString();
  const status = isCode7 ? "cooldown_7" : code === "2" ? "warning_codigo_2" : "error";

  await sql(
    `INSERT INTO tc_sync_state (
       endpoint, last_sync_at, next_allowed_at, cooldown_until, last_status, last_error_code,
       last_error_message, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (endpoint) DO UPDATE SET
       next_allowed_at = EXCLUDED.next_allowed_at,
       cooldown_until = COALESCE(EXCLUDED.cooldown_until, tc_sync_state.cooldown_until),
       last_status = EXCLUDED.last_status,
       last_error_code = EXCLUDED.last_error_code,
       last_error_message = EXCLUDED.last_error_message,
       updated_at = NOW()`,
    [endpoint, now.toISOString(), nextAllowedAt, cooldownUntil, status, code, message]
  );

  return { code, message };
}

export async function ensureDataReady(): Promise<DataMode> {
  if (!isLiveTrucksControlConfigured()) {
    await ensureDemoDataSeeded();
    return "demo";
  }
  return "live";
}

/** Ops limiar: avisar antes da retenção CB (~50–60 min) estourar. */
export const CB_COLLECTION_LAG_WARN_MINUTES = 15;

/**
 * Retry no mesmo ciclo só em anomalia (não em silêncio normal da frota).
 * Limite TC: RequestMensagemCB ≤1×/45s — o retry imediato é excepcional e pode
 * receber código 7; o handler de erro existente cobre isso.
 */
export const CB_ANOMALY_MAX_RETRIES = 1;

/** Lag mínimo (min) para tratar 0 itens + frota ativa como anomalia (evita retry em quietude). */
export const CB_ZERO_ITEMS_LAG_RETRY_MINUTES = 5;

/**
 * Salto de mId suspeito: span alto com baixa densidade sugere buffer CB incompleto
 * ou cursor desalinhado. Limite: se a TC omitir a msg do ZIP, live sync não recupera.
 */
export const CB_SUSPICIOUS_MID_SPAN = 50_000;
export const CB_SUSPICIOUS_MID_AVG_GAP = 1_000;

export interface MensagemCbAnomalyInput {
  fromMid: number;
  maxMid: number;
  itemCount: number;
  fleetActive: boolean;
  lagMinutes: number | null;
}

export interface MensagemCbAnomalyResult {
  anomalous: boolean;
  reasons: MensagemCbAnomalyReason[];
}

/**
 * Detecta anomalia no resultado de RequestMensagemCB (lógica pura, testável).
 * Não inspeciona payloads — só contagens / cursor / lag.
 */
export function detectMensagemCbAnomaly(
  input: MensagemCbAnomalyInput
): MensagemCbAnomalyResult {
  const reasons: MensagemCbAnomalyReason[] = [];
  const fromMid = Math.max(1, Math.floor(input.fromMid));
  const maxMid = Math.max(fromMid, Math.floor(input.maxMid));
  const itemCount = Math.max(0, Math.floor(input.itemCount));
  const lag = input.lagMinutes;

  if (itemCount === 0 && input.fleetActive) {
    if (lag !== null && lag >= CB_COLLECTION_LAG_WARN_MINUTES) {
      reasons.push("zero_items_high_lag");
    } else if (lag !== null && lag >= CB_ZERO_ITEMS_LAG_RETRY_MINUTES) {
      reasons.push("zero_items_active_fleet");
    }
  }

  if (itemCount > 0) {
    const span = maxMid - fromMid;
    const avgGap = span / itemCount;
    if (span >= CB_SUSPICIOUS_MID_SPAN && avgGap >= CB_SUSPICIOUS_MID_AVG_GAP) {
      reasons.push("suspicious_mid_jump");
    }
  }

  return { anomalous: reasons.length > 0, reasons };
}

export interface MensagemCbFetchBatch {
  items: ParsedTcMessage[];
  maxMid: number;
  durationMs: number;
}

/** Mescla lotes CB por mId (retry no mesmo ciclo). */
export function mergeMensagemCbBatches(
  batches: Array<MensagemCbFetchBatch>,
  fromMid: number
): MensagemCbFetchBatch {
  const byMid = new Map<number, ParsedTcMessage>();
  let maxMid = Math.max(1, Math.floor(fromMid));
  let durationMs = 0;
  for (const batch of batches) {
    durationMs += batch.durationMs;
    for (const item of batch.items) {
      byMid.set(item.mId, item);
      if (item.mId > maxMid) maxMid = item.mId;
    }
    if (batch.maxMid > maxMid) maxMid = batch.maxMid;
  }
  return { items: Array.from(byMid.values()), maxMid, durationMs };
}

export interface MensagemCbRetryFailure {
  code: string;
  message: string;
}

export interface FetchMensagemCbWithAnomalyRetryResult {
  merged: MensagemCbFetchBatch;
  /** Anomalia no 1º lote (antes do retry). */
  anomalyDetected: boolean;
  anomalyReasons: MensagemCbAnomalyReason[];
  /** true se a anomalia ainda vale após retry(s) bem-sucedidos. */
  anomalyPersisted: boolean;
  retries: number;
  /**
   * Se o 1º fetch ok e o retry lançar (ex. código 7), o 1º lote é mantido
   * e este campo descreve a falha — NÃO descartar o lote.
   */
  retryFailure: MensagemCbRetryFailure | null;
}

/**
 * 1º fetch CB + retry em anomalia no mesmo ciclo.
 * Se o retry falhar após 1º lote ok, persiste o 1º lote (não rethrow).
 */
export async function fetchMensagemCbWithAnomalyRetry(options: {
  fromMid: number;
  lagMinutes: number | null;
  fleetActive: boolean;
  maxRetries?: number;
  withinBudget?: () => boolean;
  fetchBatch: (fromMid: number) => Promise<MensagemCbFetchBatch>;
}): Promise<FetchMensagemCbWithAnomalyRetryResult> {
  const fromMid = Math.max(1, Math.floor(options.fromMid));
  const maxRetries = options.maxRetries ?? CB_ANOMALY_MAX_RETRIES;
  const withinBudget = options.withinBudget ?? (() => true);

  const batches: MensagemCbFetchBatch[] = [];
  batches.push(await options.fetchBatch(fromMid));

  let merged = mergeMensagemCbBatches(batches, fromMid);
  let anomaly = detectMensagemCbAnomaly({
    fromMid,
    maxMid: merged.maxMid,
    itemCount: merged.items.length,
    fleetActive: options.fleetActive,
    lagMinutes: options.lagMinutes,
  });
  const firstReasons = anomaly.reasons;
  let retries = 0;
  let retryFailure: MensagemCbRetryFailure | null = null;

  while (anomaly.anomalous && retries < maxRetries && withinBudget()) {
    retries += 1;
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "tc_cb_anomaly_retry",
        reasons: anomaly.reasons,
        attempt: retries,
        fromMid,
        itemCount: merged.items.length,
        maxMid: merged.maxMid,
        lagMinutes: options.lagMinutes,
      })
    );
    try {
      batches.push(await options.fetchBatch(fromMid));
      merged = mergeMensagemCbBatches(batches, fromMid);
      anomaly = detectMensagemCbAnomaly({
        fromMid,
        maxMid: merged.maxMid,
        itemCount: merged.items.length,
        fleetActive: options.fleetActive,
        lagMinutes: options.lagMinutes,
      });
    } catch (err) {
      // Fix #20 mitigação: 1º lote ok + retry código 7 → não descartar o 1º lote.
      const code = err instanceof TrucksControlApiError ? err.code : "ERR";
      const message =
        err instanceof Error
          ? err.message.slice(0, 220)
          : "Falha no retry RequestMensagemCB.";
      retryFailure = { code, message };
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "tc_cb_anomaly_retry_failed_persist_first",
          reasons: firstReasons,
          attempt: retries,
          fromMid,
          firstItemCount: batches[0]?.items.length ?? 0,
          firstMaxMid: batches[0]?.maxMid ?? fromMid,
          retryCode: code,
        })
      );
      merged = mergeMensagemCbBatches([batches[0]!], fromMid);
      break;
    }
  }

  return {
    merged,
    anomalyDetected: firstReasons.length > 0,
    anomalyReasons: anomaly.anomalous ? anomaly.reasons : firstReasons,
    anomalyPersisted: anomaly.anomalous || retryFailure !== null,
    retries,
    retryFailure,
  };
}

export function computeCbCollectionLagMinutes(
  lastSyncAtIso: string | null | undefined,
  lastStatus: string | null | undefined,
  nowMs: number = Date.now()
): number | null {
  if (!lastSyncAtIso || lastStatus !== "ok") return null;
  const lastMs = new Date(lastSyncAtIso).getTime();
  if (!Number.isFinite(lastMs)) return null;
  return Math.max(0, Math.round((nowMs - lastMs) / 60_000));
}

export interface CbCollectionStatus {
  ultimoMid: string | null;
  lastSyncAtIso: string | null;
  lastStatus: string | null;
  cbCollectionLagMinutes: number | null;
  cbCollectionLagWarning: boolean;
}

/** Snapshot do lag da coleta RequestMensagemCB (para /api/sync e alerta Actions). */
export async function getCbCollectionStatus(
  nowMs: number = Date.now()
): Promise<CbCollectionStatus> {
  const row = await getEndpointState("RequestMensagemCB");
  const lastSyncAtIso = row?.last_sync_at ?? null;
  const lastStatus = row?.last_status ?? null;
  const lag = computeCbCollectionLagMinutes(lastSyncAtIso, lastStatus, nowMs);
  return {
    ultimoMid: row?.ultimo_mid ?? null,
    lastSyncAtIso,
    lastStatus,
    cbCollectionLagMinutes: lag,
    cbCollectionLagWarning:
      lag !== null && lag >= CB_COLLECTION_LAG_WARN_MINUTES,
  };
}

/** Persiste o lag medido em meta_json do endpoint CB (sem segredos). */
export async function recordCbLagMeta(lagMinutes: number | null): Promise<void> {
  if (lagMinutes === null) return;
  await sql(
    `UPDATE tc_sync_state
     SET meta_json = COALESCE(meta_json, '{}'::jsonb) || $1::jsonb,
         updated_at = NOW()
     WHERE endpoint = 'RequestMensagemCB'`,
    [
      JSON.stringify({
        cbLagMinutes: lagMinutes,
        cbLagMeasuredAtIso: new Date().toISOString(),
      }),
    ]
  );
}

/**
 * Persiste alerta operacional de anomalia CB em meta_json (sem secrets/payloads).
 * Usado quando a anomalia continua após retry no mesmo ciclo.
 */
export async function recordCbAnomalyAlert(alert: {
  reasons: MensagemCbAnomalyReason[];
  retries: number;
  fromMid: number;
  maxMid: number;
  itemCount: number;
  lagMinutes: number | null;
}): Promise<void> {
  await sql(
    `UPDATE tc_sync_state
     SET meta_json = COALESCE(meta_json, '{}'::jsonb) || $1::jsonb,
         updated_at = NOW()
     WHERE endpoint = 'RequestMensagemCB'`,
    [
      JSON.stringify({
        cbAnomalyAlert: {
          atIso: new Date().toISOString(),
          reasons: alert.reasons,
          retries: alert.retries,
          fromMid: alert.fromMid,
          maxMid: alert.maxMid,
          itemCount: alert.itemCount,
          lagMinutes: alert.lagMinutes,
        },
      }),
    ]
  );
}

/**
 * Returns a concise, sanitized diagnostic string when critical sync endpoints
 * (`RequestVeiculo` or `RequestMensagemCB`) are in error or cooldown state.
 */
export async function getCriticalSyncWarning(): Promise<string | null> {
  const rows = await sql<SyncStateRow>(
    `SELECT endpoint, ultimo_mid::text, last_sync_at::text, next_allowed_at::text,
            cooldown_until::text, last_status, last_error_code, last_error_message
     FROM tc_sync_state
     WHERE endpoint IN ('RequestVeiculo', 'RequestMensagemCB')`
  );

  const nowMs = Date.now();
  for (const target of ["RequestVeiculo", "RequestMensagemCB"]) {
    const row = rows.find((r) => r.endpoint === target);
    if (!row) continue;
    if (row.cooldown_until) {
      const cdMs = new Date(row.cooldown_until).getTime();
      if (Number.isFinite(cdMs) && cdMs > nowMs) {
        const remMin = Math.max(1, Math.ceil((cdMs - nowMs) / 60_000));
        return `${target} em cooldown temporário (código 7 TrucksControl — ~${remMin} min restantes).`;
      }
    }
    if (row.last_status === "error" || row.last_status === "warning_codigo_2") {
      const codeLabel = row.last_error_code ? `código ${row.last_error_code}` : "erro";
      const detail = row.last_error_message ? `: ${row.last_error_message}` : "";
      return `Falha na última sincronização de ${target} (${codeLabel})${detail}`;
    }
  }
  return null;
}

/**
 * Runs a guarded, rate-limited synchronization cycle protected by an atomic Postgres lease lock.
 * - Demo mode (no TC_LOGIN/TC_SENHA): ensures sanitized demo data is seeded.
 * - Live mode: prioritizes RequestVeiculo -> RequestMensagemCB first using batched multi-row SQL
 *   upserts, then secondary catalogs within `timeBudgetMs`. Respects per-endpoint minimum intervals,
 *   ErrorRequest codigo=7 (7m cooldown), codigo=2 (preserves previous snapshot), and Fleet Gate.
 */
export async function runGuardedSync(options?: SyncRunOptions): Promise<SyncRunResult> {
  const nowIso = formatIsoBrt(new Date());
  const startedAtMs = Date.now();
  const timeBudgetMs = options?.timeBudgetMs ?? 45_000;

  if (!isLiveTrucksControlConfigured()) {
    await ensureDemoDataSeeded();
    return {
      mode: "demo",
      executedAtIso: nowIso,
      lockAcquired: true,
      fleetGateOpen: true,
      ran: [],
      skipped: [{ endpoint: "ALL", reason: "modo_demonstracao_sem_credenciais_tc" }],
      errors: [],
      messagesInserted: 0,
    };
  }

  const lockResult = await withTrySyncLock(SYNC_LOCK_ID, async () => {
    const ran: string[] = [];
    const skipped: Array<{ endpoint: string; reason: string }> = [];
    const errors: Array<{ endpoint: string; code: string; message: string }> = [];
    let messagesInserted = 0;
    let cbAnomaly = false;
    let cbAnomalyReasons: MensagemCbAnomalyReason[] = [];
    let cbAnomalyRetries = 0;
    let cbAnomalyPersisted = false;

    const withinBudget = () => Date.now() - startedAtMs < timeBudgetMs;

    const tryEndpoint = async (
      endpoint: keyof typeof INTERVAL_MS,
      runner: (state: SyncStateRow | null) => Promise<void>,
      critical = false
    ) => {
      if (!critical && !withinBudget()) {
        skipped.push({ endpoint, reason: "orcamento_tempo_ciclo" });
        return;
      }
      const state = await getEndpointState(endpoint);
      const check = canRunEndpoint(state, Date.now());
      if (!check.ok) {
        skipped.push({ endpoint, reason: check.reason });
        return;
      }
      try {
        await runner(state);
        ran.push(endpoint);
      } catch (err) {
        const rec = await recordEndpointError(endpoint, err);
        errors.push({ endpoint, ...rec });
      }
    };

    // 1. CRITICAL: Active vehicles first so the Fleet Gate opens immediately on cold start
    await tryEndpoint(
      "RequestVeiculo",
      async () => {
        const { items, durationMs } = await fetchActiveVehicles();
        await upsertActiveVehiclesBatch(items);
        await recordEndpointSuccess("RequestVeiculo", INTERVAL_MS.RequestVeiculo, durationMs, items.length);
      },
      true
    );

    // 2. CRITICAL + FLEET GATE: NEVER call RequestMensagemCB when active vehicles = 0
    const activeCountRes = await sql<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM tc_vehicles WHERE status_espelhamento = 'ativo'"
    );
    const activeCount = Number(activeCountRes[0]?.cnt ?? "0");
    const fleetGateOpen = activeCount > 0;

    if (!fleetGateOpen) {
      skipped.push({ endpoint: "RequestMensagemCB", reason: "fleet_gate_bloqueado_zero_ativos" });
      await sql(
        `INSERT INTO tc_sync_state (endpoint, last_status, last_error_message, updated_at)
         VALUES ('RequestMensagemCB', 'fleet_gate_blocked', 'Fleet Gate: aguardando veículos ativos (> 0).', NOW())
         ON CONFLICT (endpoint) DO UPDATE SET
           last_status = 'fleet_gate_blocked',
           last_error_message = EXCLUDED.last_error_message,
           updated_at = NOW()`
      );
    } else {
      await tryEndpoint(
        "RequestMensagemCB",
        async (state) => {
          // Cold-start: never seed the CB cursor from XLS synthetic m_ids (8e15+),
          // or the live stream would jump into the reserved range and go silent.
          // Cursor: só avança para maxMid das msgs retornadas; omissão no buffer CB
          // não é recuperável via live (ver PR / docs).
          const lastMid = await resolveMensagemCbCursor(state?.ultimo_mid);
          const lagBefore = computeCbCollectionLagMinutes(
            state?.last_sync_at,
            state?.last_status,
            Date.now()
          );

          // Retry em anomalia; se retry falhar (ex. código 7), persiste o 1º lote.
          const cbFetch = await fetchMensagemCbWithAnomalyRetry({
            fromMid: lastMid,
            lagMinutes: lagBefore,
            fleetActive: true,
            maxRetries: CB_ANOMALY_MAX_RETRIES,
            withinBudget,
            fetchBatch: fetchMessagesCB,
          });

          cbAnomaly = cbFetch.anomalyDetected;
          cbAnomalyReasons = cbFetch.anomalyReasons;
          cbAnomalyRetries = cbFetch.retries;
          cbAnomalyPersisted = cbFetch.anomalyPersisted;

          if (cbAnomalyPersisted) {
            console.warn(
              JSON.stringify({
                level: "warn",
                event: "tc_cb_anomaly_persisted",
                reasons: cbFetch.anomalyReasons,
                retries: cbAnomalyRetries,
                fromMid: lastMid,
                itemCount: cbFetch.merged.items.length,
                maxMid: cbFetch.merged.maxMid,
                lagMinutes: lagBefore,
                retryFailure: cbFetch.retryFailure,
              })
            );
            await recordCbAnomalyAlert({
              reasons: cbFetch.anomalyReasons,
              retries: cbAnomalyRetries,
              fromMid: lastMid,
              maxMid: cbFetch.merged.maxMid,
              itemCount: cbFetch.merged.items.length,
              lagMinutes: lagBefore,
            });
          }

          const { items, maxMid, durationMs } = cbFetch.merged;
          // Não “pular” mIds: ultimo_mid = max das msgs realmente vistas neste ciclo.
          messagesInserted = await upsertMessagesBatch(items);

          // Retention policy: prune position-only (tp_msg=2) older than MESSAGE_RETENTION_DAYS (default 180)
          await sql(
            `DELETE FROM tc_messages
             WHERE tp_msg = 2 AND dt < NOW() - ($1::int * INTERVAL '1 day')`,
            [getMessageRetentionDays()]
          );

          const anomalyMeta = cbFetch.retryFailure
            ? {
                cbAnomalyAlert: {
                  atIso: new Date().toISOString(),
                  reasons: cbAnomalyReasons,
                  retries: cbAnomalyRetries,
                  fromMid: lastMid,
                  maxMid,
                  itemCount: items.length,
                  lagMinutes: lagBefore,
                },
                cbAnomalyRetryFailure: {
                  atIso: new Date().toISOString(),
                  code: cbFetch.retryFailure.code,
                  message: cbFetch.retryFailure.message,
                  persistedFirstBatch: true,
                  fromMid: lastMid,
                  maxMid,
                  itemCount: items.length,
                },
              }
            : cbAnomalyPersisted
              ? {
                  cbAnomalyAlert: {
                    atIso: new Date().toISOString(),
                    reasons: cbAnomalyReasons,
                    retries: cbAnomalyRetries,
                    fromMid: lastMid,
                    maxMid,
                    itemCount: items.length,
                    lagMinutes: lagBefore,
                  },
                }
              : cbAnomalyRetries > 0
                ? {
                    cbAnomalyRecovered: {
                      atIso: new Date().toISOString(),
                      retries: cbAnomalyRetries,
                      fromMid: lastMid,
                      maxMid,
                      itemCount: items.length,
                    },
                  }
                : undefined;

          await recordEndpointSuccess(
            "RequestMensagemCB",
            INTERVAL_MS.RequestMensagemCB,
            durationMs,
            items.length,
            maxMid,
            anomalyMeta
          );
        },
        true
      );
    }

    // 3. Secondary catalogs: macro groups, macro items, embedded macro groups
    await tryEndpoint("RequestGrupoMacro", async () => {
      const { items, durationMs } = await fetchMacroGroups();
      await upsertMacroGroupsBatch(items);
      await recordEndpointSuccess("RequestGrupoMacro", INTERVAL_MS.RequestGrupoMacro, durationMs, items.length);
    });

    await tryEndpoint("RequestItemMacro", async () => {
      const { items, durationMs } = await fetchMacroItems();
      await upsertMacroItemsBatch(items);
      await recordEndpointSuccess("RequestItemMacro", INTERVAL_MS.RequestItemMacro, durationMs, items.length);
    });

    await tryEndpoint("RequestGrupoMacroEmbarcado", async () => {
      const { items, durationMs } = await fetchEmbeddedMacroGroups();
      await updateEmbeddedMacroGroupsBatch(items);
      await recordEndpointSuccess(
        "RequestGrupoMacroEmbarcado",
        INTERVAL_MS.RequestGrupoMacroEmbarcado,
        durationMs,
        items.length
      );
    });

    // 4. Secondary catalogs: pending mirroring, accessories, server heartbeat
    await tryEndpoint("RequestEspelhamentoPendenteVeiculo", async () => {
      const { items, durationMs } = await fetchPendingMirroringVehicles();
      await upsertPendingVehiclesBatch(items);
      await recordEndpointSuccess(
        "RequestEspelhamentoPendenteVeiculo",
        INTERVAL_MS.RequestEspelhamentoPendenteVeiculo,
        durationMs,
        items.length
      );
    });

    await tryEndpoint("RequestAcessorio", async () => {
      const { items, durationMs } = await fetchAccessoryCatalog();
      await upsertAccessoryCatalogBatch(items);
      await recordEndpointSuccess("RequestAcessorio", INTERVAL_MS.RequestAcessorio, durationMs, items.length);
    });

    await tryEndpoint("RequestAcessorioVeiculo", async () => {
      const { items, durationMs } = await fetchVehicleAccessories();
      await updateVehicleAccessoriesBatch(items);
      await recordEndpointSuccess(
        "RequestAcessorioVeiculo",
        INTERVAL_MS.RequestAcessorioVeiculo,
        durationMs,
        items.length
      );
    });

    await tryEndpoint("RequestDataHoraServidor", async () => {
      const { dataHora, durationMs } = await fetchServerTime();
      await recordEndpointSuccess(
        "RequestDataHoraServidor",
        INTERVAL_MS.RequestDataHoraServidor,
        durationMs,
        dataHora ? 1 : 0,
        undefined,
        dataHora ? { serverTime: dataHora } : undefined
      );
    });

    return {
      mode: "live" as DataMode,
      executedAtIso: nowIso,
      lockAcquired: true,
      fleetGateOpen,
      ran,
      skipped,
      errors,
      messagesInserted,
      cbAnomaly,
      cbAnomalyReasons,
      cbAnomalyRetries,
      cbAnomalyPersisted,
    };
  });

  if (!lockResult.acquired) {
    return {
      mode: "live",
      executedAtIso: nowIso,
      lockAcquired: false,
      fleetGateOpen: true,
      ran: [],
      skipped: [{ endpoint: "ALL", reason: "sync_em_andamento_outro_processo" }],
      errors: [],
      messagesInserted: 0,
      cbAnomaly: false,
      cbAnomalyRetries: 0,
      cbAnomalyPersisted: false,
    };
  }

  return lockResult.value;
}

/**
 * Awaits a guarded sync synchronously when in live mode and the local Postgres cache is empty
 * or due for a scheduled refresh (RequestVeiculo / RequestMensagemCB).
 * Safe on serverless runtimes because work completes before the HTTP response is sent.
 */
export async function syncIfNeeded(options?: SyncRunOptions): Promise<SyncRunResult | null> {
  if (!isLiveTrucksControlConfigured()) {
    await ensureDemoDataSeeded();
    return null;
  }

  const [activeRows, stateRows] = await Promise.all([
    sql<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM tc_vehicles WHERE status_espelhamento = 'ativo'"
    ),
    sql<SyncStateRow>(
      `SELECT endpoint, ultimo_mid::text, last_sync_at::text, next_allowed_at::text, cooldown_until::text
       FROM tc_sync_state
       WHERE endpoint IN ('RequestVeiculo', 'RequestMensagemCB', 'RequestGrupoMacro')`
    ),
  ]);

  const activeCount = Number(activeRows[0]?.cnt ?? "0");
  const byEndpoint = new Map(stateRows.map((r) => [r.endpoint, r]));
  const nowMs = Date.now();

  const veiculoDue = canRunEndpoint(byEndpoint.get("RequestVeiculo") ?? null, nowMs).ok;
  const msgDue = canRunEndpoint(byEndpoint.get("RequestMensagemCB") ?? null, nowMs).ok;
  const catalogsMissing =
    activeCount > 0 &&
    !byEndpoint.get("RequestGrupoMacro")?.last_sync_at &&
    canRunEndpoint(byEndpoint.get("RequestGrupoMacro") ?? null, nowMs).ok;

  const shouldSync =
    (activeCount === 0 && veiculoDue) ||
    (activeCount > 0 && (msgDue || veiculoDue || catalogsMissing));

  if (!shouldSync) {
    return null;
  }

  const res = await runGuardedSync({ timeBudgetMs: options?.timeBudgetMs ?? 24_000 });

  // If another concurrent request holds the cold-start lock, wait briefly for it to commit vehicles
  if (!res.lockAcquired && activeCount === 0) {
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const check = await sql<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM tc_vehicles WHERE status_espelhamento = 'ativo'"
      );
      if (Number(check[0]?.cnt ?? "0") > 0) break;
    }
  }

  return res;
}
