import { jsonNoStore, verifyRequestSession } from "@/lib/auth";
import { sql } from "@/lib/db";
import {
  applyRowLimit,
  formatIsoBrt,
  getBrtPresetRange,
  MAX_IDLE_SPEED_MESSAGES,
  validateQueryDateRange,
} from "@/lib/date-brt";
import {
  computeIdleSpeedKpis,
  computeVehicleIdleAndSpeed,
  DEFAULT_MAX_GAP_MINUTES,
  type TelemetryMessageInput,
} from "@/lib/idle-engine";
import { ensureDataReady, syncIfNeeded } from "@/lib/sync-service";
import type { IdleSpeedResponse, IdleSpeedVehicleRow } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface MsgDbRow {
  vei_id: string;
  placa: string;
  mot_atual: string | null;
  dt: string;
  tp_msg: string | number;
  vel: string | number | null;
  evt4: string | number | null;
  odm: string | null;
  evt54: boolean;
  mot_nome: string | null;
}

export async function GET(request: Request) {
  const session = await verifyRequestSession(request);
  if (!session) {
    return jsonNoStore({ error: "Autenticação necessária." }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const defaultRange = getBrtPresetRange("today");

    const startRaw = searchParams.get("start") || defaultRange.startIso;
    const endRaw = searchParams.get("end") || defaultRange.endIso;
    const range = validateQueryDateRange(startRaw, endRaw);
    if (!range.ok) {
      return jsonNoStore({ error: range.error }, { status: 400 });
    }
    const { startDate, endDate } = range;

    const mode = await ensureDataReady();
    if (mode === "live") {
      await syncIfNeeded({ timeBudgetMs: 24_000 }).catch(() => null);
    }

    const [vehicles, rawMessages] = await Promise.all([
      sql<{ vei_id: string; placa: string; mot_atual: string | null }>(
        `SELECT vei_id::text, placa, mot_atual
         FROM tc_vehicles
         WHERE status_espelhamento = 'ativo'
         ORDER BY placa ASC`
      ),
      sql<MsgDbRow>(
        `SELECT
           m.vei_id::text,
           v.placa,
           v.mot_atual,
           m.dt::text,
           m.tp_msg,
           m.vel,
           m.evt4,
           m.odm::text,
           m.evt54,
           m.mot_nome
         FROM tc_messages m
         INNER JOIN tc_vehicles v ON v.vei_id = m.vei_id
         WHERE v.status_espelhamento = 'ativo'
           AND m.dt >= $1::timestamptz
           AND m.dt <= $2::timestamptz
         ORDER BY m.vei_id ASC, m.dt ASC
         LIMIT $3`,
        [startDate.toISOString(), endDate.toISOString(), MAX_IDLE_SPEED_MESSAGES + 1]
      ),
    ]);

    const { items: messages, truncated } = applyRowLimit(rawMessages, MAX_IDLE_SPEED_MESSAGES);

    const grouped = new Map<number, { placa: string; motAtual: string | null; msgs: TelemetryMessageInput[] }>();
    for (const v of vehicles) {
      grouped.set(Number(v.vei_id), {
        placa: v.placa,
        motAtual: v.mot_atual,
        msgs: [],
      });
    }

    for (const m of messages) {
      const veiId = Number(m.vei_id);
      const bucket = grouped.get(veiId);
      if (!bucket) continue;
      const dtMs = new Date(m.dt).getTime();
      if (!Number.isFinite(dtMs)) continue;
      bucket.msgs.push({
        veiId,
        placa: m.placa,
        dtMs,
        tpMsg: Number(m.tp_msg),
        vel: m.vel !== null ? Number(m.vel) : null,
        evt4: m.evt4 !== null ? Number(m.evt4) : null,
        odm: m.odm !== null ? Number(m.odm) : null,
        evt54: Boolean(m.evt54),
        motNome: m.mot_nome,
      });
    }

    const rows: IdleSpeedVehicleRow[] = [];
    for (const [veiId, bucket] of grouped.entries()) {
      const computed = computeVehicleIdleAndSpeed(
        veiId,
        bucket.placa,
        bucket.msgs,
        DEFAULT_MAX_GAP_MINUTES
      );
      if (computed.drivers.length === 0 && bucket.motAtual) {
        computed.drivers = [bucket.motAtual];
      }
      rows.push(computed);
    }

    rows.sort((a, b) => b.idleSeconds - a.idleSeconds || b.deltaOdmKm - a.deltaOdmKm);
    const kpis = computeIdleSpeedKpis(rows);

    const response: IdleSpeedResponse = {
      mode,
      startIso: formatIsoBrt(startDate),
      endIso: formatIsoBrt(endDate),
      maxGapMinutes: DEFAULT_MAX_GAP_MINUTES,
      generatedAtIso: formatIsoBrt(new Date()),
      truncated,
      messageLimit: MAX_IDLE_SPEED_MESSAGES,
      kpis,
      rows,
    };

    return jsonNoStore(response);
  } catch {
    return jsonNoStore(
      { error: "Não foi possível calcular indicadores de Motor Ligado Parado e Velocidade." },
      { status: 500 }
    );
  }
}
