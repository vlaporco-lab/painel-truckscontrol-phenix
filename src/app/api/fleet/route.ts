import { jsonNoStore, verifyRequestSession } from "@/lib/auth";
import { sql } from "@/lib/db";
import { daysUntilBrDate, formatIsoBrt } from "@/lib/date-brt";
import { sqlExcludeSyntheticMidnightDayCut } from "@/lib/day-cut-macros";
import { resolveJourneyFunction } from "@/lib/phenix-macros";
import {
  ensureDataReady,
  getCriticalSyncWarning,
  syncIfNeeded,
} from "@/lib/sync-service";
import type {
  FleetLiveKpis,
  FleetLiveResponse,
  FleetLiveVehicle,
  VehicleLiveStatus,
} from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface FleetRowDb {
  vei_id: string;
  placa: string;
  eqp: string | null;
  t_mac: boolean;
  mot_atual: string | null;
  val_espelhamento: string | null;
  v_manut: string | number;
  ativo_vc_tgr_id: string | null;
  grupo_macro_nome: string | null;
  fms_ativo: boolean;
  last_dt: string | null;
  last_vel: string | number | null;
  last_evt4: string | number | null;
  last_odm: string | null;
  last_rpm: string | number | null;
  last_bat: number | null;
  last_lat: number | null;
  last_lon: number | null;
  last_mun: string | null;
  last_uf: string | null;
  last_rod: string | null;
  last_rua: string | null;
  last_ori: string | number | null;
  last_msg_mot: string | null;
  last_macro_dt: string | null;
  last_macro_tfr_id: string | null;
  last_macro_nm: string | null;
  last_macro_funcao: string | null;
  last_macro_dmac: string | null;
}

export async function GET(request: Request) {
  const session = await verifyRequestSession(request);
  if (!session) {
    return jsonNoStore({ error: "Autenticação necessária." }, { status: 401 });
  }

  try {
    const mode = await ensureDataReady();
    // Await guarded sync synchronously in live mode so serverless runtimes complete DB commits
    if (mode === "live") {
      await syncIfNeeded({ timeBudgetMs: 24_000 }).catch(() => null);
    }

    const [rows, pendingRes, syncRes, syncWarning] = await Promise.all([
      sql<FleetRowDb>(`
        WITH latest_tel AS (
          SELECT DISTINCT ON (vei_id)
            vei_id, dt, vel, evt4, odm, rpm, bat, lat, lon, mun, uf, rod, rua, ori, mot_nome
          FROM tc_messages
          WHERE tp_msg <> 3
          ORDER BY vei_id, dt DESC
        ),
        latest_macro AS (
          SELECT DISTINCT ON (m.vei_id)
            m.vei_id, m.dt, m.tfr_id, m.d_mac, m.mot_nome,
            mi.nm AS macro_nm, mi.funcao_jornada
          FROM tc_messages m
          LEFT JOIN tc_macro_items mi ON mi.tfr_id = m.tfr_id
          WHERE m.tp_msg = 3
            AND ${sqlExcludeSyntheticMidnightDayCut("m")}
          ORDER BY m.vei_id, m.dt DESC
        )
        SELECT
          v.vei_id::text,
          v.placa,
          v.eqp,
          v.t_mac,
          COALESCE(lm.mot_nome, lt.mot_nome, v.mot_atual) AS mot_atual,
          v.val_espelhamento,
          v.v_manut,
          v.ativo_vc_tgr_id::text,
          mg.nm AS grupo_macro_nome,
          v.fms_ativo,
          lt.dt::text AS last_dt,
          lt.vel AS last_vel,
          lt.evt4 AS last_evt4,
          lt.odm::text AS last_odm,
          lt.rpm AS last_rpm,
          lt.bat AS last_bat,
          lt.lat AS last_lat,
          lt.lon AS last_lon,
          lt.mun AS last_mun,
          lt.uf AS last_uf,
          lt.rod AS last_rod,
          lt.rua AS last_rua,
          lt.ori AS last_ori,
          lt.mot_nome AS last_msg_mot,
          lm.dt::text AS last_macro_dt,
          lm.tfr_id::text AS last_macro_tfr_id,
          lm.macro_nm AS last_macro_nm,
          lm.funcao_jornada AS last_macro_funcao,
          lm.d_mac AS last_macro_dmac
        FROM tc_vehicles v
        LEFT JOIN tc_macro_groups mg ON mg.tgr_id = v.ativo_vc_tgr_id
        LEFT JOIN latest_tel lt ON lt.vei_id = v.vei_id
        LEFT JOIN latest_macro lm ON lm.vei_id = v.vei_id
        WHERE v.status_espelhamento = 'ativo'
        ORDER BY v.placa ASC
      `),
      sql<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM tc_vehicles WHERE status_espelhamento = 'pendente'"
      ),
      sql<{ last_sync_at: string | null }>(
        "SELECT MAX(last_sync_at)::text AS last_sync_at FROM tc_sync_state WHERE endpoint NOT LIKE '__%'"
      ),
      mode === "live" ? getCriticalSyncWarning() : Promise.resolve(null),
    ]);

    const now = new Date();
    const twoHoursMs = 2 * 60 * 60 * 1000;
    const groupCounts = new Map<number, { tgrId: number; nm: string; count: number }>();

    const kpis: FleetLiveKpis = {
      totalActive: rows.length,
      communicating2h: 0,
      moving: 0,
      idleEngineOn: 0,
      ignitionOff: 0,
      noSignal: 0,
      pendingMirroring: Number(pendingRes[0]?.cnt ?? "0"),
      expiringMirroring30d: 0,
    };

    const vehicles: FleetLiveVehicle[] = rows.map((r) => {
      const lastUpdateDate = r.last_dt ? new Date(r.last_dt) : null;
      const ageMs =
        lastUpdateDate && !Number.isNaN(lastUpdateDate.getTime())
          ? now.getTime() - lastUpdateDate.getTime()
          : Number.POSITIVE_INFINITY;
      const communicating2h = ageMs <= twoHoursMs;

      const lastEvt4 = r.last_evt4 !== null ? Number(r.last_evt4) : null;
      const lastVel = r.last_vel !== null ? Number(r.last_vel) : null;

      let status: VehicleLiveStatus = "sem_sinal";
      if (communicating2h && lastEvt4 !== null && Number.isFinite(lastEvt4)) {
        if (lastEvt4 === 1 && (lastVel ?? 0) > 0) {
          status = "em_movimento";
          kpis.moving++;
        } else if (lastEvt4 === 1 && (lastVel ?? 0) === 0) {
          status = "motor_ligado_parado";
          kpis.idleEngineOn++;
        } else {
          status = "desligado";
          kpis.ignitionOff++;
        }
      } else {
        kpis.noSignal++;
      }

      if (communicating2h) kpis.communicating2h++;

      const daysLeft = daysUntilBrDate(r.val_espelhamento, now);
      if (daysLeft !== null && daysLeft <= 30) {
        kpis.expiringMirroring30d++;
      }

      const ativoVcTgrId = r.ativo_vc_tgr_id ? Number(r.ativo_vc_tgr_id) : null;
      if (ativoVcTgrId) {
        const gName = r.grupo_macro_nome || `Grupo ${ativoVcTgrId}`;
        const existing = groupCounts.get(ativoVcTgrId);
        if (existing) existing.count++;
        else groupCounts.set(ativoVcTgrId, { tgrId: ativoVcTgrId, nm: gName, count: 1 });
      }

      const firstMacroLine = r.last_macro_dmac
        ? r.last_macro_dmac.split(/\r?\n/)[0]?.trim() || null
        : null;
      const macroName = r.last_macro_nm || firstMacroLine;
      const macroFunc = r.last_macro_dt
        ? resolveJourneyFunction(
            r.last_macro_tfr_id ? Number(r.last_macro_tfr_id) : null,
            macroName
          )
        : null;

      return {
        veiId: Number(r.vei_id),
        placa: r.placa,
        eqp: r.eqp,
        tMac: Boolean(r.t_mac),
        motAtual: r.mot_atual,
        valEspelhamento: r.val_espelhamento,
        valEspelhamentoDaysLeft: daysLeft,
        vManut: Number(r.v_manut ?? 0),
        ativoVcTgrId,
        grupoMacroNome: r.grupo_macro_nome,
        fmsAtivo: Boolean(r.fms_ativo),
        status,
        communicating2h,
        lastUpdateIso: lastUpdateDate ? formatIsoBrt(lastUpdateDate) : null,
        vel: r.last_vel !== null ? Number(r.last_vel) : null,
        evt4: r.last_evt4 !== null ? Number(r.last_evt4) : null,
        odm: r.last_odm !== null ? Number(r.last_odm) : null,
        rpm: r.last_rpm !== null ? Number(r.last_rpm) : null,
        bat: r.last_bat !== null ? Number(r.last_bat) : null,
        lat: r.last_lat !== null ? Number(r.last_lat) : null,
        lon: r.last_lon !== null ? Number(r.last_lon) : null,
        mun: r.last_mun,
        uf: r.last_uf,
        rod: r.last_rod,
        rua: r.last_rua,
        ori: r.last_ori !== null ? Number(r.last_ori) : null,
        lastMacroTimeIso: r.last_macro_dt ? formatIsoBrt(new Date(r.last_macro_dt)) : null,
        lastMacroName: macroName,
        lastMacroFunction: macroFunc,
        lastMacroText: r.last_macro_dmac,
      };
    });

    const response: FleetLiveResponse = {
      mode,
      generatedAtIso: formatIsoBrt(now),
      lastSyncAtIso: syncRes[0]?.last_sync_at
        ? formatIsoBrt(new Date(syncRes[0].last_sync_at))
        : null,
      syncWarning,
      kpis,
      macroGroups: Array.from(groupCounts.values()).sort((a, b) => b.count - a.count),
      vehicles,
    };

    return jsonNoStore(response);
  } catch {
    return jsonNoStore(
      { error: "Não foi possível consultar a frota ao vivo no banco de dados." },
      { status: 500 }
    );
  }
}
