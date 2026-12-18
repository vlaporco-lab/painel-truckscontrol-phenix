import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMacrosFeedWhere,
  buildMacrosVehicleWhere,
  parseMacrosFeedFilters,
  shouldRestrictByVehicleToFeedActivity,
} from "../src/lib/macros-feed-filters.ts";
import { PHENIX_17_MACROS } from "../src/lib/phenix-macros.ts";

test("parseMacrosFeedFilters: placa + motorista + função", () => {
  const sp = new URLSearchParams({
    placa: "TOT-2020",
    driver: "João",
    funcao: "Início de Direção",
  });
  const parsed = parseMacrosFeedFilters(sp);
  assert.equal(parsed.plateNorm, "TOT2020");
  assert.equal(parsed.driverRaw, "João");
  assert.equal(parsed.funcFilter, "Início de Direção");
});

test("parseMacrosFeedFilters: troca_motorista e aliases", () => {
  const sp = new URLSearchParams({
    plate: "abc1d23",
    motorista: "Maria",
    func: "troca_motorista",
  });
  const parsed = parseMacrosFeedFilters(sp);
  assert.equal(parsed.plateNorm, "ABC1D23");
  assert.equal(parsed.driverRaw, "Maria");
  assert.equal(parsed.funcFilter, "troca_motorista");
});

test("parseMacrosFeedFilters: função inválida vira all", () => {
  const sp = new URLSearchParams({ funcao: "Sem macro no período" });
  assert.equal(parseMacrosFeedFilters(sp).funcFilter, "all");
});

test("buildMacrosFeedWhere: placa + motorista + período (params $3/$4)", () => {
  const where = buildMacrosFeedWhere({
    plateNorm: "TOT2020",
    driverRaw: "Silva",
    funcFilter: "all",
  });
  assert.ok(where.parts.some((p) => p.includes("tp_msg = 3 OR m.evt59")));
  assert.ok(where.parts.some((p) => p.includes("America/Sao_Paulo") && p.includes("8000000000000000")));
  assert.ok(where.parts.some((p) => p.includes("LIKE $3")));
  assert.ok(where.parts.some((p) => p.includes("ILIKE $4")));
  assert.ok(where.parts.some((p) => p.includes("evt_drv.mot_nome")));
  assert.deepEqual(where.params, ["%TOT2020%", "%Silva%"]);
});

test("buildMacrosFeedWhere: função de jornada usa tfr_id + mi.funcao_jornada", () => {
  const where = buildMacrosFeedWhere({
    plateNorm: "",
    driverRaw: "",
    funcFilter: "Início de Direção",
  });
  assert.ok(where.parts.includes("m.tp_msg = 3"));
  assert.ok(where.parts.some((p) => p.includes("mi.funcao_jornada = $3")));
  assert.ok(where.parts.some((p) => p.includes("ANY($4::bigint[])")));
  const expectedTfr = PHENIX_17_MACROS.filter((m) => m.funcaoJornada === "Início de Direção").map(
    (m) => m.tfrId
  );
  assert.equal(where.params[0], "Início de Direção");
  assert.deepEqual(where.params[1], expectedTfr);
});

test("buildMacrosFeedWhere: troca_motorista restringe evt59", () => {
  const where = buildMacrosFeedWhere({
    plateNorm: "TOT2019",
    driverRaw: "Ana",
    funcFilter: "troca_motorista",
  });
  assert.ok(where.parts.includes("m.evt59 = TRUE"));
  assert.ok(where.parts.includes("m.tp_msg <> 3"));
  assert.ok(where.parts.some((p) => p.includes("LIKE $3")));
  assert.ok(where.parts.some((p) => p.includes("ILIKE $4")));
});

test("buildMacrosVehicleWhere: só placa (motorista vem do feed)", () => {
  const where = buildMacrosVehicleWhere({
    plateNorm: "TOT2026",
    driverRaw: "X",
    funcFilter: "Início de Jornada",
  });
  assert.equal(where.parts.length, 2);
  assert.deepEqual(where.params, ["%TOT2026%"]);
});

test("shouldRestrictByVehicleToFeedActivity", () => {
  assert.equal(
    shouldRestrictByVehicleToFeedActivity({
      plateNorm: "A",
      driverRaw: "",
      funcFilter: "all",
    }),
    false
  );
  assert.equal(
    shouldRestrictByVehicleToFeedActivity({
      plateNorm: "",
      driverRaw: "João",
      funcFilter: "all",
    }),
    true
  );
  assert.equal(
    shouldRestrictByVehicleToFeedActivity({
      plateNorm: "",
      driverRaw: "",
      funcFilter: "troca_motorista",
    }),
    true
  );
});
