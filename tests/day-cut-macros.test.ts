import assert from "node:assert/strict";
import test from "node:test";
import { sqlExcludeSyntheticMidnightDayCut, isSyntheticMidnightDayCut } from "../src/lib/day-cut-macros.ts";
import { buildHistoryWhere, countHistoryMessages, fetchHistoryPage } from "../src/lib/history.ts";
import { buildMacrosFeedWhere } from "../src/lib/macros-feed-filters.ts";
import { sql } from "../src/lib/db.ts";
import {
  buildMacroDedupeKey,
  syntheticMidFromDedupeKey,
} from "../src/lib/xls-macro-import.ts";

const VEI_ID = 86202016;
const PLACA = "TOT2020";

function midFor(dtIso: string, dMac: string): string {
  return syntheticMidFromDedupeKey(
    buildMacroDedupeKey({ placa: PLACA, dtIso, dMac, sentido: null })
  );
}

test("corte de dia: só mId sintético exatamente 00:00:00 BRT", () => {
  assert.equal(isSyntheticMidnightDayCut("8718873224971568", "2026-12-16T00:00:00-03:00"), true);
  assert.equal(isSyntheticMidnightDayCut("191700000001", "2026-12-16T00:00:00-03:00"), false);
  assert.equal(isSyntheticMidnightDayCut("8718873224971568", "2026-12-16T00:05:00-03:00"), false);
  assert.equal(isSyntheticMidnightDayCut("8718873224971568", "2026-12-16T03:00:00.000Z"), true);
  assert.equal(isSyntheticMidnightDayCut("8718873224971568", "2026-12-15T23:59:59-03:00"), false);
});

test("TOT2020 16/12: duas cópias 00:00 ficam no banco e somem da leitura; macro real 00:05 permanece", async () => {
  const copyFimViagem = midFor("2026-12-16T00:00:00-03:00", "FIM DE VIAGEM");
  const copyFimJornada = midFor("2026-12-16T00:00:00-03:00", "FIM DE JORNADA");
  const realMidnightCb = "191612160000";
  const realAt0005 = "191612160005";
  const previous = "191612152338";

  await sql(
    `INSERT INTO tc_vehicles (vei_id, placa, status_espelhamento, mot_atual)
     VALUES ($1, $2, 'ativo', 'MOTORISTA TESTE')
     ON CONFLICT (vei_id) DO UPDATE SET placa = EXCLUDED.placa, status_espelhamento = 'ativo'`,
    [VEI_ID, PLACA]
  );
  await sql(`DELETE FROM tc_messages WHERE vei_id = $1`, [VEI_ID]);

  const rows: Array<[string, string, string, string]> = [
    [previous, "2026-12-15T23:38:07-03:00", "FIM DE VIAGEM", "cb"],
    [copyFimViagem, "2026-12-16T00:00:00-03:00", "FIM DE VIAGEM", "xls_import"],
    [copyFimJornada, "2026-12-16T00:00:00-03:00", "FIM DE JORNADA", "xls_import"],
    [realMidnightCb, "2026-12-16T00:00:00-03:00", "PARADA PARA ABASTECIMENTO/INFORMACAO", "cb"],
    [realAt0005, "2026-12-16T00:05:00-03:00", "REINICIO DE VIAGEM", "cb"],
  ];
  for (const [mId, dt, dMac, source] of rows) {
    await sql(
      `INSERT INTO tc_messages (
         m_id, vei_id, dt, tp_msg, d_mac, tfr_id, mot_nome, evt54, evt59, m_log, evt_json, source
       ) VALUES (
         $1::bigint, $2::bigint, $3::timestamptz, 3, $4, NULL, 'MOTORISTA TESTE',
         FALSE, FALSE, FALSE, '{}'::jsonb, $5
       )`,
      [mId, VEI_ID, dt, dMac, source]
    );
  }

  const stored = await sql<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM tc_messages WHERE vei_id = $1`,
    [VEI_ID]
  );
  assert.equal(stored[0]?.c, "5");

  const filters = {
    startDate: new Date("2026-12-15T00:00:00-03:00"),
    endDate: new Date("2026-12-16T23:59:59-03:00"),
    plates: [PLACA],
    driverName: null,
    motId: null,
  };
  const count = await countHistoryMessages(filters);
  assert.equal(count.ok, true);
  if (!count.ok) return;
  assert.equal(count.total, 3);

  const page = await fetchHistoryPage(filters, 50, null, null);
  assert.equal(page.ok, true);
  if (!page.ok) return;
  const ids = page.rows.map((r) => r.mId);
  assert.deepEqual(ids, [previous, realMidnightCb, realAt0005]);
  assert.equal(page.rows.some((r) => r.dtIso === "2026-12-16T00:00:00-03:00" && r.mId === realMidnightCb), true);
  assert.equal(page.rows.some((r) => r.mId === copyFimViagem || r.mId === copyFimJornada), false);

  const feedWhere = buildMacrosFeedWhere({
    plateNorm: PLACA,
    driverRaw: "",
    funcFilter: "all",
  });
  const feed = await sql<{ m_id: string; dt: string; d_mac: string }>(
    `SELECT m.m_id::text, m.dt::text, m.d_mac
     FROM tc_messages m
     INNER JOIN tc_vehicles v ON v.vei_id = m.vei_id
     WHERE m.dt >= $1::timestamptz
       AND m.dt <= $2::timestamptz
       AND ${feedWhere.parts.join(" AND ")}
     ORDER BY m.dt DESC, m.m_id DESC`,
    [
      "2026-12-16T00:00:00-03:00",
      "2026-12-16T23:59:59-03:00",
      ...feedWhere.params,
    ]
  );
  assert.deepEqual(
    feed.map((r) => r.m_id),
    [realAt0005, realMidnightCb]
  );
  assert.equal(feed[0]?.d_mac, "REINICIO DE VIAGEM");

  const weekly = buildMacrosFeedWhere({
    plateNorm: PLACA,
    driverRaw: "",
    funcFilter: "Início de Descanso Semanal",
  });
  // tfr_id is null in this fixture; function filter also matches catalog. Use text check via unfiltered feed above.
  assert.ok(weekly.parts.some((p) => p.includes("America/Sao_Paulo")));

  const historyWhere = await buildHistoryWhere(filters, null, null);
  assert.equal(historyWhere.ok, true);
  if (historyWhere.ok) {
    assert.ok(historyWhere.clause.includes(sqlExcludeSyntheticMidnightDayCut("m")));
  }

  const stillThere = await sql<{ m_id: string }>(
    `SELECT m_id::text FROM tc_messages
     WHERE vei_id = $1 AND m_id = ANY($2::bigint[])
     ORDER BY m_id`,
    [VEI_ID, [copyFimViagem, copyFimJornada]]
  );
  assert.equal(stillThere.length, 2);
});
