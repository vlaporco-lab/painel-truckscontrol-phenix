import type { IdleSpeedKpis, IdleSpeedVehicleRow } from "./types";

export const DEFAULT_MAX_GAP_MINUTES = 15;

export interface TelemetryMessageInput {
  veiId: number;
  placa: string;
  dtMs: number;
  tpMsg: number;
  vel: number | null;
  evt4: number | null;
  odm: number | null;
  evt54: boolean;
  motNome: string | null;
}

/**
 * Computes idle-engine-on (evt4=1 & vel=0), moving time, speed stats and delta-odometer
 * for a single vehicle over a sorted or unsorted list of messages.
 *
 * Critical rules validated in Round 3:
 * 1. Macros (tpMsg === 3) and negative sentinels (vel < 0 or evt4 < 0) are EXCLUDED
 *    from speed and ignition/idle integration.
 * 2. Consecutive idle intervals (prev: evt4=1 & vel=0, curr: evt4=1 & vel=0) are
 *    integrated with a gap cap of `maxGapMinutes` (default 15 min) against signal loss.
 */
export function computeVehicleIdleAndSpeed(
  veiId: number,
  placa: string,
  messages: TelemetryMessageInput[],
  maxGapMinutes = DEFAULT_MAX_GAP_MINUTES
): IdleSpeedVehicleRow {
  const maxGapSec = Math.max(60, maxGapMinutes * 60);
  const sorted = [...messages].sort((a, b) => a.dtMs - b.dtMs);

  const driverSet = new Set<string>();
  let evt54Count = 0;

  let minOdm: number | null = null;
  let maxOdm: number | null = null;

  const validPoints: Array<{ dtMs: number; vel: number; evt4: number }> = [];

  for (const m of sorted) {
    if (m.motNome && m.motNome.trim()) {
      driverSet.add(m.motNome.trim());
    }
    if (m.evt54) {
      evt54Count++;
    }
    if (m.odm !== null && Number.isFinite(m.odm) && m.odm > 0) {
      if (minOdm === null || m.odm < minOdm) minOdm = m.odm;
      if (maxOdm === null || m.odm > maxOdm) maxOdm = m.odm;
    }

    // Strict Round 3 rule: exclude macros (tpMsg=3) and invalid sentinels (-1)
    if (
      m.tpMsg === 3 ||
      m.vel === null ||
      m.evt4 === null ||
      !Number.isFinite(m.vel) ||
      !Number.isFinite(m.evt4) ||
      m.vel < 0 ||
      m.evt4 < 0
    ) {
      continue;
    }

    validPoints.push({ dtMs: m.dtMs, vel: m.vel, evt4: m.evt4 });
  }

  let idleSeconds = 0;
  let movingSeconds = 0;
  let cappedGapsCount = 0;
  let maxSpeedKmh = 0;
  let movingSpeedSum = 0;
  let movingSpeedCount = 0;

  for (let i = 0; i < validPoints.length; i++) {
    const curr = validPoints[i];
    if (curr.vel > maxSpeedKmh) {
      maxSpeedKmh = curr.vel;
    }
    if (curr.vel > 0) {
      movingSpeedSum += curr.vel;
      movingSpeedCount++;
    }

    if (i === 0) continue;
    const prev = validPoints[i - 1];
    const rawDeltaSec = (curr.dtMs - prev.dtMs) / 1000;
    if (rawDeltaSec <= 0) continue;

    const wasCapped = rawDeltaSec > maxGapSec;
    const effectiveSec = wasCapped ? maxGapSec : rawDeltaSec;

    // Idle engine on: consecutive points with evt4=1 and vel=0
    if (prev.evt4 === 1 && prev.vel === 0 && curr.evt4 === 1 && curr.vel === 0) {
      idleSeconds += effectiveSec;
      if (wasCapped) cappedGapsCount++;
    } else if (prev.evt4 === 1 && (prev.vel > 0 || curr.vel > 0)) {
      // Moving interval
      movingSeconds += effectiveSec;
    }
  }

  const deltaOdmKm =
    minOdm !== null && maxOdm !== null && maxOdm >= minOdm
      ? Math.round((maxOdm - minOdm) * 10) / 10
      : 0;

  const avgMovingSpeedKmh =
    movingSpeedCount > 0 ? Math.round((movingSpeedSum / movingSpeedCount) * 10) / 10 : 0;

  return {
    veiId,
    placa,
    drivers: Array.from(driverSet),
    idleSeconds: Math.round(idleSeconds),
    idleHours: Math.round((idleSeconds / 3600) * 100) / 100,
    evt54Count,
    movingSeconds: Math.round(movingSeconds),
    movingHours: Math.round((movingSeconds / 3600) * 100) / 100,
    avgMovingSpeedKmh,
    maxSpeedKmh,
    deltaOdmKm,
    validPositionsCount: validPoints.length,
    totalMessagesCount: sorted.length,
    cappedGapsCount,
  };
}

export function computeIdleSpeedKpis(rows: IdleSpeedVehicleRow[]): IdleSpeedKpis {
  const totalVehicles = rows.length;
  const vehiclesWithIdle = rows.filter((r) => r.idleSeconds > 0).length;
  const totalIdleSec = rows.reduce((acc, r) => acc + r.idleSeconds, 0);
  const totalMovingSec = rows.reduce((acc, r) => acc + r.movingSeconds, 0);
  const totalIdleHours = Math.round((totalIdleSec / 3600) * 100) / 100;
  const totalMovingHours = Math.round((totalMovingSec / 3600) * 100) / 100;
  const avgIdleHoursPerVehicle =
    totalVehicles > 0 ? Math.round((totalIdleHours / totalVehicles) * 100) / 100 : 0;
  const totalEvt54 = rows.reduce((acc, r) => acc + r.evt54Count, 0);
  const maxSpeedKmh = rows.reduce((max, r) => (r.maxSpeedKmh > max ? r.maxSpeedKmh : max), 0);
  const totalDeltaOdmKm =
    Math.round(rows.reduce((acc, r) => acc + r.deltaOdmKm, 0) * 10) / 10;

  return {
    totalVehicles,
    vehiclesWithIdle,
    totalIdleHours,
    avgIdleHoursPerVehicle,
    totalEvt54,
    maxSpeedKmh,
    totalDeltaOdmKm,
    totalMovingHours,
  };
}
