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
} from "./truckscontrol";
import { formatIsoBrt } from "./date-brt";
import type { DataMode } from "./types";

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
const RETENTION_DAYS = 30;

interface SyncStateRow {
  endpoint: string;
  ultimo_mid: string;
  last_sync_at: string | null;
  next_allowed_at: string | null;
  cooldown_until: string | null;
}

export interface SyncRunResult {
  mode: DataMode;
  executedAtIso: string;
  lockAcquired: boolean;
  fleetGateOpen: boolean;
  ran: string[];
  skipped: Array<{ endpoint: string; reason: string }>;
  errors: Array<{ endpoint: string; code: string; message: string }>;
  messagesInserted: number;
}

async function getEndpointState(endpoint: string): Promise<SyncStateRow | null> {
  const rows = await sql<SyncStateRow>(
    `SELECT endpoint, ultimo_mid::text, last_sync_at::text, next_allowed_at::text, cooldown_until::text
     FROM tc_sync_state WHERE endpoint = $1 LIMIT 1`,
    [endpoint]
  );
  return rows[0] ?? null;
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

async function recordEndpointSuccess(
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
     VALUES ($1, COALESCE($2, 1), $3, $4, NULL, 'ok', NULL, NULL, $5, $6, COALESCE($7::jsonb, '{}'::jsonb), NOW())
     ON CONFLICT (endpoint) DO UPDATE SET
       ultimo_mid = COALESCE($2, tc_sync_state.ultimo_mid),
       last_sync_at = EXCLUDED.last_sync_at,
       next_allowed_at = EXCLUDED.next_allowed_at,
       cooldown_until = NULL,
       last_status = 'ok',
       last_error_code = NULL,
       last_error_message = NULL,
       last_duration_ms = EXCLUDED.last_duration_ms,
       last_record_count = EXCLUDED.last_record_count,
       meta_json = CASE WHEN $7 IS NOT NULL THEN $7::jsonb ELSE tc_sync_state.meta_json END,
       updated_at = NOW()`,
    [
      endpoint,
      ultimoMid ?? null,
      now.toISOString(),
      nextAllowed.toISOString(),
      durationMs,
      recordCount,
      metaJson ? JSON.stringify(metaJson) : null,
    ]
  );
}

async function recordEndpointError(endpoint: string, err: unknown): Promise<{ code: string; message: string }> {
  const code = err instanceof TrucksControlApiError ? err.code : "ERR";
  const message =
    err instanceof Error ? err.message.slice(0, 220) : "Falha desconhecida ao consultar WebService.";
  const now = new Date();
  const cooldownUntil = code === "7" ? new Date(now.getTime() + CODE_7_COOLDOWN_MS).toISOString() : null;
  const status = code === "7" ? "cooldown_7" : code === "2" ? "warning_codigo_2" : "error";

  await sql(
    `INSERT INTO tc_sync_state (
       endpoint, last_sync_at, cooldown_until, last_status, last_error_code,
       last_error_message, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (endpoint) DO UPDATE SET
       cooldown_until = COALESCE(EXCLUDED.cooldown_until, tc_sync_state.cooldown_until),
       last_status = EXCLUDED.last_status,
       last_error_code = EXCLUDED.last_error_code,
       last_error_message = EXCLUDED.last_error_message,
       updated_at = NOW()`,
    [endpoint, now.toISOString(), cooldownUntil, status, code, message]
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

/**
 * Runs a guarded, rate-limited synchronization cycle protected by a Postgres advisory lock.
 * - Demo mode (no TC_LOGIN/TC_SENHA): ensures sanitized demo data is seeded.
 * - Live mode: respects per-endpoint minimum intervals, ErrorRequest codigo=7 (7m cooldown),
 *   codigo=2 (preserves previous snapshot), and Fleet Gate (never calls RequestMensagemCB if active=0).
 */
export async function runGuardedSync(): Promise<SyncRunResult> {
  const nowIso = formatIsoBrt(new Date());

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

    const tryEndpoint = async (
      endpoint: keyof typeof INTERVAL_MS,
      runner: (state: SyncStateRow | null) => Promise<void>
    ) => {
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

    // 1. Server time heartbeat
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

    // 2. Active vehicles (every 10 min)
    await tryEndpoint("RequestVeiculo", async () => {
      const { items, durationMs } = await fetchActiveVehicles();
      for (const v of items) {
        await sql(
          `INSERT INTO tc_vehicles (
             vei_id, placa, chassi, eqp, vs, t_mac, t_cmd, mot_atual,
             val_espelhamento, v_manut, status_espelhamento, updated_at
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ativo',NOW())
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
          [
            v.veiId,
            v.placa,
            v.chassi,
            v.eqp,
            v.vs,
            v.tMac,
            v.tCmd,
            v.motAtual,
            v.valEspelhamento,
            v.vManut,
          ]
        );
      }
      await recordEndpointSuccess("RequestVeiculo", INTERVAL_MS.RequestVeiculo, durationMs, items.length);
    });

    // 3. Pending mirroring vehicles (every 10 min)
    await tryEndpoint("RequestEspelhamentoPendenteVeiculo", async () => {
      const { items, durationMs } = await fetchPendingMirroringVehicles();
      const pendingIds = items.map((p) => p.veiId);
      for (const p of items) {
        await sql(
          `INSERT INTO tc_vehicles (
             vei_id, placa, val_espelhamento, prop_nome, status_espelhamento, updated_at
           )
           VALUES ($1,$2,$3,$4,'pendente',NOW())
           ON CONFLICT (vei_id) DO UPDATE SET
             placa = EXCLUDED.placa,
             val_espelhamento = COALESCE(EXCLUDED.val_espelhamento, tc_vehicles.val_espelhamento),
             prop_nome = COALESCE(EXCLUDED.prop_nome, tc_vehicles.prop_nome),
             status_espelhamento = CASE
               WHEN tc_vehicles.status_espelhamento = 'ativo' THEN 'ativo'
               ELSE 'pendente'
             END,
             updated_at = NOW()`,
          [p.veiId, p.placa, p.valEspelhamento, p.propNome]
        );
      }
      // Clean stale pending entries that are no longer pending
      if (pendingIds.length === 0) {
        await sql("DELETE FROM tc_vehicles WHERE status_espelhamento = 'pendente'");
      } else {
        await sql(
          "DELETE FROM tc_vehicles WHERE status_espelhamento = 'pendente' AND NOT (vei_id = ANY($1::bigint[]))",
          [pendingIds]
        );
      }
      await recordEndpointSuccess(
        "RequestEspelhamentoPendenteVeiculo",
        INTERVAL_MS.RequestEspelhamentoPendenteVeiculo,
        durationMs,
        items.length
      );
    });

    // 4. Accessory catalog (every 30 min)
    await tryEndpoint("RequestAcessorio", async () => {
      const { items, durationMs } = await fetchAccessoryCatalog();
      for (const a of items) {
        await sql(
          `INSERT INTO tc_accessories_catalog (acv_id, descricao, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (acv_id) DO UPDATE SET descricao = EXCLUDED.descricao, updated_at = NOW()`,
          [a.acvId, a.descricao]
        );
      }
      await recordEndpointSuccess("RequestAcessorio", INTERVAL_MS.RequestAcessorio, durationMs, items.length);
    });

    // 5. Vehicle accessories (every 10 min)
    await tryEndpoint("RequestAcessorioVeiculo", async () => {
      const { items, durationMs } = await fetchVehicleAccessories();
      const byVehicle = new Map<number, number[]>();
      for (const link of items) {
        const list = byVehicle.get(link.veiId) ?? [];
        list.push(link.acvId);
        byVehicle.set(link.veiId, list);
      }
      for (const [veiId, acvIds] of byVehicle.entries()) {
        const fms = acvIds.includes(33);
        await sql(
          `UPDATE tc_vehicles
           SET acessorios_json = $2::jsonb, fms_ativo = $3, updated_at = NOW()
           WHERE vei_id = $1`,
          [veiId, JSON.stringify(acvIds), fms]
        );
      }
      await recordEndpointSuccess(
        "RequestAcessorioVeiculo",
        INTERVAL_MS.RequestAcessorioVeiculo,
        durationMs,
        items.length
      );
    });

    // 6. Macro groups & items (every 30 min)
    await tryEndpoint("RequestGrupoMacro", async () => {
      const { items, durationMs } = await fetchMacroGroups();
      for (const g of items) {
        await sql(
          `INSERT INTO tc_macro_groups (tgr_id, nm, d_grupo, tp, emb, tec, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,NOW())
           ON CONFLICT (tgr_id) DO UPDATE SET
             nm = EXCLUDED.nm,
             d_grupo = EXCLUDED.d_grupo,
             tp = EXCLUDED.tp,
             emb = EXCLUDED.emb,
             tec = EXCLUDED.tec,
             updated_at = NOW()`,
          [g.tgrId, g.nm, g.dGrupo, g.tp, g.emb, g.tec]
        );
      }
      await recordEndpointSuccess("RequestGrupoMacro", INTERVAL_MS.RequestGrupoMacro, durationMs, items.length);
    });

    await tryEndpoint("RequestItemMacro", async () => {
      const { items, durationMs } = await fetchMacroItems();
      for (const it of items) {
        await sql(
          `INSERT INTO tc_macro_items (tfr_id, tgr_id, cod, nm, funcao_jornada, tp, dir, exc, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
           ON CONFLICT (tfr_id) DO UPDATE SET
             tgr_id = EXCLUDED.tgr_id,
             cod = EXCLUDED.cod,
             nm = EXCLUDED.nm,
             funcao_jornada = EXCLUDED.funcao_jornada,
             tp = EXCLUDED.tp,
             dir = EXCLUDED.dir,
             exc = EXCLUDED.exc,
             updated_at = NOW()`,
          [it.tfrId, it.tgrId, it.cod, it.nm, it.funcaoJornada, it.tp, it.dir, it.exc]
        );
      }
      await recordEndpointSuccess("RequestItemMacro", INTERVAL_MS.RequestItemMacro, durationMs, items.length);
    });

    // 7. Embedded macro groups per vehicle (every 10 min)
    await tryEndpoint("RequestGrupoMacroEmbarcado", async () => {
      const { items, durationMs } = await fetchEmbeddedMacroGroups();
      for (const emb of items) {
        await sql(
          `UPDATE tc_vehicles
           SET ativo_vc_tgr_id = $2, ativo_cv_tgr_id = $3, updated_at = NOW()
           WHERE vei_id = $1`,
          [emb.veiId, emb.ativoVcTgrId, emb.ativoCvTgrId]
        );
      }
      await recordEndpointSuccess(
        "RequestGrupoMacroEmbarcado",
        INTERVAL_MS.RequestGrupoMacroEmbarcado,
        durationMs,
        items.length
      );
    });

    // 8. FLEET GATE: NEVER call RequestMensagemCB when active vehicles = 0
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
      await tryEndpoint("RequestMensagemCB", async (state) => {
        const lastMid = Number(state?.ultimo_mid ?? "1") || 1;
        const { items, maxMid, durationMs } = await fetchMessagesCB(lastMid);

        for (const m of items) {
          await sql(
            `INSERT INTO tc_messages (
               m_id, vei_id, dt, dt_inc, tp_msg, ori, lat, lon, mun, uf, rod, rua,
               vel, evt4, odm, rpm, bat, mot_id, mot_nome, tfr_id, d_mac,
               evt54, evt59, m_log, evt_json
             ) VALUES (
               $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
               $13,$14,$15,$16,$17,$18,$19,$20,$21,
               $22,$23,$24,$25::jsonb
             ) ON CONFLICT (m_id) DO NOTHING`,
            [
              m.mId,
              m.veiId,
              m.dtIso,
              m.dtIncIso,
              m.tpMsg,
              m.ori,
              m.lat,
              m.lon,
              m.mun,
              m.uf,
              m.rod,
              m.rua,
              m.vel,
              m.evt4,
              m.odm,
              m.rpm,
              m.bat,
              m.motId,
              m.motNome,
              m.tfrId,
              m.dMac,
              m.evt54,
              m.evt59,
              m.mLog,
              JSON.stringify(m.evtJson),
            ]
          );
          messagesInserted++;
        }

        // Retention policy: prune position-only (tp_msg=2) messages older than 30 days
        await sql(
          `DELETE FROM tc_messages
           WHERE tp_msg = 2 AND dt < NOW() - ($1::int * INTERVAL '1 day')`,
          [RETENTION_DAYS]
        );

        await recordEndpointSuccess(
          "RequestMensagemCB",
          INTERVAL_MS.RequestMensagemCB,
          durationMs,
          items.length,
          maxMid
        );
      });
    }

    return {
      mode: "live" as DataMode,
      executedAtIso: nowIso,
      lockAcquired: true,
      fleetGateOpen,
      ran,
      skipped,
      errors,
      messagesInserted,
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
    };
  }

  return lockResult.value;
}
