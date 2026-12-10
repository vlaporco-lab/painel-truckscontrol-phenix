import assert from "node:assert/strict";
import test from "node:test";
import {
  MOT_ATUAL_FALLBACK_HOURS,
  resolveDriverName,
  RESOLVED_MOT_NOME_SQL,
  EVT59_DRIVER_LATERAL_JOIN,
} from "../src/lib/driver-resolution.ts";
import { sql } from "../src/lib/db.ts";

test("resolveDriverName: prioridade mot_nome > evt59 > mot_atual recente", () => {
  const now = Date.parse("2026-12-09T21:00:00-03:00");
  const recent = now - 2 * 3600_000;
  const old = now - 48 * 3600_000;

  assert.equal(
    resolveDriverName({
      motNome: "  ANA  ",
      evt59MotNome: "CARLOS",
      motAtual: "JOAO",
      messageDtMs: recent,
      nowMs: now,
    }),
    "ANA"
  );

  assert.equal(
    resolveDriverName({
      motNome: null,
      evt59MotNome: "CARLOS MANUEL",
      motAtual: "JOAO",
      messageDtMs: old,
      nowMs: now,
    }),
    "CARLOS MANUEL"
  );

  assert.equal(
    resolveDriverName({
      motNome: "",
      evt59MotNome: null,
      motAtual: "JOAO",
      messageDtMs: recent,
      nowMs: now,
    }),
    "JOAO"
  );

  assert.equal(
    resolveDriverName({
      motNome: null,
      evt59MotNome: null,
      motAtual: "JOAO",
      messageDtMs: old,
      nowMs: now,
    }),
    null
  );

  assert.equal(MOT_ATUAL_FALLBACK_HOURS, 24);
  assert.ok(RESOLVED_MOT_NOME_SQL.includes("evt_drv.mot_nome"));
  assert.ok(EVT59_DRIVER_LATERAL_JOIN.includes("evt59 = TRUE"));
});

test("SQL LATERAL: macro herda motorista do evt59 anterior (PGlite)", async () => {
  await sql(`
    INSERT INTO tc_vehicles (vei_id, placa, mot_atual, status_espelhamento, updated_at)
    VALUES (900001, 'SUX3F79', 'MOTORISTA ATUAL', 'ativo', NOW())
    ON CONFLICT (vei_id) DO UPDATE SET
      placa = EXCLUDED.placa,
      mot_atual = EXCLUDED.mot_atual,
      status_espelhamento = 'ativo'
  `);

  await sql(`DELETE FROM tc_messages WHERE vei_id = 900001`);

  // Login/troca às 20:00
  await sql(
    `INSERT INTO tc_messages (
       m_id, vei_id, dt, tp_msg, mot_id, mot_nome, evt59, evt54, m_log, evt_json
     ) VALUES (
       90000101, 900001, '2026-11-10T23:00:00Z', 2, 77, 'CARLOS MANUEL FERNANDES LUIS',
       TRUE, FALSE, FALSE, '{}'::jsonb
     )
     ON CONFLICT (m_id) DO NOTHING`
  );

  // Macro PERNOITE 21:09 BRT = 00:09 UTC next day... 10/11 21:09 BRT = 2026-11-11T00:09:00Z
  // User said 10/11/2026 21:09 — BRT is UTC-3 so 2026-11-11T00:09:00Z
  await sql(
    `INSERT INTO tc_messages (
       m_id, vei_id, dt, tp_msg, mot_id, mot_nome, tfr_id, evt59, evt54, m_log, evt_json
     ) VALUES (
       90000102, 900001, '2026-11-11T00:09:00Z', 3, NULL, NULL,
       1533272, FALSE, FALSE, FALSE, '{}'::jsonb
     )
     ON CONFLICT (m_id) DO NOTHING`
  );

  // Macro antiga sem evt59 → não deve pegar mot_atual (fora de 24h)
  await sql(
    `INSERT INTO tc_messages (
       m_id, vei_id, dt, tp_msg, mot_id, mot_nome, evt59, evt54, m_log, evt_json
     ) VALUES (
       90000103, 900001, '2026-10-01T12:00:00Z', 3, NULL, NULL,
       FALSE, FALSE, FALSE, '{}'::jsonb
     )
     ON CONFLICT (m_id) DO NOTHING`
  );

  const rows = await sql<{ m_id: string; mot_nome: string | null }>(
    `SELECT m.m_id::text,
            (${RESOLVED_MOT_NOME_SQL}) AS mot_nome
     FROM tc_messages m
     INNER JOIN tc_vehicles v ON v.vei_id = m.vei_id
     ${EVT59_DRIVER_LATERAL_JOIN}
     WHERE m.vei_id = 900001
     ORDER BY m.m_id ASC`
  );

  const byId = new Map(rows.map((r) => [r.m_id, r.mot_nome]));
  assert.equal(byId.get("90000101"), "CARLOS MANUEL FERNANDES LUIS");
  assert.equal(byId.get("90000102"), "CARLOS MANUEL FERNANDES LUIS");
  assert.equal(byId.get("90000103"), null);
});
