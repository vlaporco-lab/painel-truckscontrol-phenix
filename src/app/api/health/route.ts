import { jsonNoStore, verifyRequestSession } from "@/lib/auth";
import { sql } from "@/lib/db";
import { daysUntilBrDate, formatIsoBrt } from "@/lib/date-brt";
import { PHENIX_17_MACROS, PHENIX_MAIN_GROUP_ID, PHENIX_MAIN_GROUP_NAME } from "@/lib/phenix-macros";
import { ensureDataReady, getMessageRetentionDays, syncIfNeeded } from "@/lib/sync-service";
import { TRUCKSCONTROL_ENDPOINT } from "@/lib/truckscontrol";
import type {
  AccessoryDistItem,
  EndpointSyncStatus,
  HealthCatalogsResponse,
  JourneyFunction,
  MacroCatalogItem,
  MirroringVehicleItem,
} from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const session = await verifyRequestSession(request);
  if (!session) {
    return jsonNoStore({ error: "Autenticação necessária." }, { status: 401 });
  }

  try {
    const mode = await ensureDataReady();
    if (mode === "live") {
      await syncIfNeeded({ timeBudgetMs: 24_000 }).catch(() => null);
    }
    const now = new Date();

    const [
      syncRows,
      vehicleRows,
      msgCountRows,
      macroCatalogRows,
      accCatalogRows,
    ] = await Promise.all([
      sql<{
        endpoint: string;
        ultimo_mid: string;
        last_sync_at: string | null;
        next_allowed_at: string | null;
        cooldown_until: string | null;
        last_status: string;
        last_error_code: string | null;
        last_error_message: string | null;
        last_duration_ms: string | number | null;
        last_record_count: string | number;
      }>(`
        SELECT
          endpoint,
          ultimo_mid::text,
          last_sync_at::text,
          next_allowed_at::text,
          cooldown_until::text,
          last_status,
          last_error_code,
          last_error_message,
          last_duration_ms,
          last_record_count
        FROM tc_sync_state
        WHERE endpoint NOT LIKE '__%'
        ORDER BY endpoint ASC
      `),
      sql<{
        vei_id: string;
        placa: string;
        status_espelhamento: string;
        val_espelhamento: string | null;
        prop_nome: string | null;
        acessorios_json: unknown;
      }>(`
        SELECT
          vei_id::text,
          placa,
          status_espelhamento,
          val_espelhamento,
          prop_nome,
          acessorios_json
        FROM tc_vehicles
        ORDER BY status_espelhamento ASC, placa ASC
      `),
      sql<{
        total: string;
        macros: string;
        max_mid: string | null;
        min_dt: string | null;
        max_dt: string | null;
      }>(`
        SELECT
          COUNT(*)::text AS total,
          COUNT(*) FILTER (WHERE tp_msg = 3)::text AS macros,
          MAX(m_id)::text AS max_mid,
          MIN(dt)::text AS min_dt,
          MAX(dt)::text AS max_dt
        FROM tc_messages
      `),
      sql<{
        cod: string | number | null;
        tfr_id: string;
        tgr_id: string;
        group_name: string | null;
        nm: string;
        funcao_jornada: string;
      }>(
        `SELECT
           mi.cod,
           mi.tfr_id::text,
           mi.tgr_id::text,
           mg.nm AS group_name,
           mi.nm,
           mi.funcao_jornada
         FROM tc_macro_items mi
         LEFT JOIN tc_macro_groups mg ON mg.tgr_id = mi.tgr_id
         WHERE mi.tgr_id = $1
         ORDER BY COALESCE(mi.cod, 999) ASC, mi.tfr_id ASC`,
        [PHENIX_MAIN_GROUP_ID]
      ),
      sql<{ acv_id: string | number; descricao: string }>(
        "SELECT acv_id, descricao FROM tc_accessories_catalog ORDER BY acv_id ASC"
      ),
    ]);

    const endpoints: EndpointSyncStatus[] = syncRows.map((s) => ({
      endpoint: s.endpoint,
      ultimoMid: s.ultimo_mid,
      lastSyncAtIso: s.last_sync_at ? formatIsoBrt(new Date(s.last_sync_at)) : null,
      nextAllowedAtIso: s.next_allowed_at ? formatIsoBrt(new Date(s.next_allowed_at)) : null,
      cooldownUntilIso: s.cooldown_until ? formatIsoBrt(new Date(s.cooldown_until)) : null,
      lastStatus: s.last_status,
      lastErrorCode: s.last_error_code,
      lastErrorMessage: s.last_error_message,
      lastDurationMs: s.last_duration_ms !== null ? Number(s.last_duration_ms) : null,
      lastRecordCount: Number(s.last_record_count ?? 0),
    }));

    const accNameMap = new Map<number, string>(
      accCatalogRows.map((a) => [Number(a.acv_id), a.descricao])
    );
    const accCounts = new Map<number, number>();

    let activeVehiclesCount = 0;
    let pendingVehiclesCount = 0;
    const mirroringAll: MirroringVehicleItem[] = [];

    for (const v of vehicleRows) {
      const status = v.status_espelhamento === "pendente" ? "pendente" : "ativo";
      if (status === "ativo") activeVehiclesCount++;
      else pendingVehiclesCount++;

      const daysLeft = daysUntilBrDate(v.val_espelhamento, now);
      mirroringAll.push({
        veiId: Number(v.vei_id),
        placa: v.placa,
        status,
        valEspelhamento: v.val_espelhamento,
        daysLeft,
        propNome: v.prop_nome,
      });

      if (status === "ativo" && Array.isArray(v.acessorios_json)) {
        const uniqueIds = new Set<number>();
        for (const item of v.acessorios_json) {
          const n = Number(item);
          if (Number.isFinite(n)) uniqueIds.add(n);
        }
        for (const acvId of uniqueIds) {
          accCounts.set(acvId, (accCounts.get(acvId) ?? 0) + 1);
        }
      }
    }

    const expiringMirroring = mirroringAll
      .filter((m) => m.daysLeft !== null && m.daysLeft <= 30)
      .sort((a, b) => (a.daysLeft ?? 9999) - (b.daysLeft ?? 9999));

    const accessoriesDist: AccessoryDistItem[] = Array.from(accCounts.entries())
      .map(([acvId, vehicleCount]) => ({
        acvId,
        descricao: accNameMap.get(acvId) ?? `Acessório #${acvId}`,
        vehicleCount,
      }))
      .sort((a, b) => b.vehicleCount - a.vehicleCount);

    const phenixMacroMap: MacroCatalogItem[] =
      macroCatalogRows.length > 0
        ? macroCatalogRows.map((m) => ({
            cod: m.cod !== null ? Number(m.cod) : null,
            tfrId: Number(m.tfr_id),
            tgrId: Number(m.tgr_id),
            groupName: m.group_name || PHENIX_MAIN_GROUP_NAME,
            nm: m.nm,
            funcaoJornada: m.funcao_jornada as JourneyFunction,
          }))
        : PHENIX_17_MACROS.map((m) => ({
            cod: m.cod,
            tfrId: m.tfrId,
            tgrId: m.tgrId,
            groupName: PHENIX_MAIN_GROUP_NAME,
            nm: m.nm,
            funcaoJornada: m.funcaoJornada,
          }));

    const msgCbState = endpoints.find((e) => e.endpoint === "RequestMensagemCB");
    const ultimoMid = msgCbState?.ultimoMid || msgCountRows[0]?.max_mid || "1";
    const cbLastSyncMs = msgCbState?.lastSyncAtIso
      ? new Date(msgCbState.lastSyncAtIso).getTime()
      : NaN;
    const cbCollectionLagMinutes =
      Number.isFinite(cbLastSyncMs) && msgCbState?.lastStatus === "ok"
        ? Math.max(0, Math.round((now.getTime() - cbLastSyncMs) / 60_000))
        : null;
    // Soft warning: Help CB ~1h / parado ≳50 min → perda; ops target lag ≤15 min.
    const cbCollectionLagWarning =
      cbCollectionLagMinutes !== null && cbCollectionLagMinutes >= 15;

    const response: HealthCatalogsResponse = {
      mode,
      serverTimeBrtIso: formatIsoBrt(now),
      webserviceUrl: TRUCKSCONTROL_ENDPOINT,
      readOnlyEnforced: true,
      fleetGateOpen: activeVehiclesCount > 0,
      activeVehiclesCount,
      pendingVehiclesCount,
      totalMirroredCount: activeVehiclesCount + pendingVehiclesCount,
      ultimoMid,
      totalMessagesStored: Number(msgCountRows[0]?.total ?? "0"),
      macroMessagesStored: Number(msgCountRows[0]?.macros ?? "0"),
      oldestMessageIso: msgCountRows[0]?.min_dt
        ? formatIsoBrt(new Date(msgCountRows[0].min_dt))
        : null,
      newestMessageIso: msgCountRows[0]?.max_dt
        ? formatIsoBrt(new Date(msgCountRows[0].max_dt))
        : null,
      messageRetentionDays: getMessageRetentionDays(),
      cbCollectionLagMinutes,
      cbCollectionLagWarning,
      endpoints,
      mirroringSample: mirroringAll.slice(0, 60),
      expiringMirroring,
      phenixMacroMap,
      accessoriesDist,
    };

    return jsonNoStore(response);
  } catch {
    return jsonNoStore(
      { error: "Não foi possível carregar o diagnóstico de saúde e catálogos." },
      { status: 500 }
    );
  }
}
