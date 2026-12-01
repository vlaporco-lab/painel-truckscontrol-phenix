import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { zipSync, strToU8 } from "fflate";
import { computeVehicleIdleAndSpeed } from "../src/lib/idle-engine.ts";
import {
  extractXmlFromBuffer,
  parseBrFloat,
  parseRawMessageRecord,
  parseServerTimeFromParsed,
  parseTcBool,
  TrucksControlApiError,
} from "../src/lib/truckscontrol.ts";
import { decodeDMac, PHENIX_17_MACROS, resolveJourneyFunction } from "../src/lib/phenix-macros.ts";
import { maskDriverName, normalizeSinglePlate, parsePastedPlates } from "../src/lib/plate-utils.ts";
import { sql, withTrySyncLock } from "../src/lib/db.ts";
import {
  getCriticalSyncWarning,
  recordEndpointError,
  updateEmbeddedMacroGroupsBatch,
  updateVehicleAccessoriesBatch,
  upsertActiveVehiclesBatch,
  upsertMacroItemsBatch,
  upsertMessagesBatch,
  upsertPendingVehiclesBatch,
} from "../src/lib/sync-service.ts";

test("computeVehicleIdleAndSpeed: exclui tpMsg=3 (vel=-1, evt4=-1) e aplica teto de gap de 15 min", () => {
  const base = Date.parse("2026-12-01T11:00:00-03:00");
  const min = 60_000;

  const result = computeVehicleIdleAndSpeed(
    86196,
    "PHX1A01",
    [
      // Idle start (t = 0)
      { veiId: 86196, placa: "PHX1A01", dtMs: base, tpMsg: 2, vel: 0, evt4: 1, odm: 10000, evt54: false, motNome: null },
      // Macro in between with sentinel vel=-1, evt4=-1 (MUST BE IGNORED for idle/speed)
      { veiId: 86196, placa: "PHX1A01", dtMs: base + 5 * min, tpMsg: 3, vel: -1, evt4: -1, odm: 10000, evt54: false, motNome: "A*** V*** P***" },
      // Idle point at t = 10m -> +10m (600s)
      { veiId: 86196, placa: "PHX1A01", dtMs: base + 10 * min, tpMsg: 2, vel: 0, evt4: 1, odm: 10000, evt54: true, motNome: null },
      // Signal loss gap of 45m while idle -> MUST BE CAPPED at 15m (900s)
      { veiId: 86196, placa: "PHX1A01", dtMs: base + 55 * min, tpMsg: 2, vel: 0, evt4: 1, odm: 10000, evt54: false, motNome: null },
      // Another invalid sentinel on tpMsg=1 (vel=-1) -> ignored
      { veiId: 86196, placa: "PHX1A01", dtMs: base + 57 * min, tpMsg: 1, vel: -1, evt4: 1, odm: 10000, evt54: false, motNome: null },
      // Moving at t = 65m (vel=80) -> moving interval 10m (600s)
      { veiId: 86196, placa: "PHX1A01", dtMs: base + 65 * min, tpMsg: 2, vel: 80, evt4: 1, odm: 10015, evt54: false, motNome: null },
      // Moving at t = 75m (vel=60) -> moving interval 10m (600s)
      { veiId: 86196, placa: "PHX1A01", dtMs: base + 75 * min, tpMsg: 2, vel: 60, evt4: 1, odm: 10025, evt54: false, motNome: null },
    ],
    15
  );

  // Idle: 10m + capped 15m = 25m = 1500s
  assert.equal(result.idleSeconds, 1500);
  assert.equal(result.cappedGapsCount, 1);
  assert.equal(result.evt54Count, 1);
  assert.equal(result.maxSpeedKmh, 80);
  assert.equal(result.avgMovingSpeedKmh, 70);
  assert.equal(result.deltaOdmKm, 25);
  assert.equal(result.validPositionsCount, 5);
  assert.deepEqual(result.drivers, ["A*** V*** P***"]);
});

test("TrucksControl magic bytes (ZIP, GZIP, XML), vírgula decimal, booleanos e sentinela tpMsg=3", () => {
  const xmlSample = `<?xml version="1.0" encoding="UTF-8"?><ResponseDataHoraServidor><dataHora>2026-12-01T10:07:50-03:00</dataHora></ResponseDataHoraServidor>`;

  // Plain XML
  const plain = extractXmlFromBuffer(Buffer.from(xmlSample, "utf8"));
  assert.equal(plain.format, "plain_xml");
  assert.ok(plain.xml.includes("ResponseDataHoraServidor"));

  // GZIP
  const gz = extractXmlFromBuffer(gzipSync(Buffer.from(xmlSample, "utf8")));
  assert.equal(gz.format, "gzip");
  assert.ok(gz.xml.includes("2026-12-01T10:07:50-03:00"));

  // ZIP
  const zipped = zipSync({ "response.xml": strToU8(xmlSample) });
  const zipRes = extractXmlFromBuffer(Buffer.from(zipped));
  assert.equal(zipRes.format, "zip");
  assert.ok(zipRes.xml.includes("ResponseDataHoraServidor"));

  // Comma decimal & booleans
  assert.equal(parseBrFloat("-22,7329"), -22.7329);
  assert.equal(parseTcBool("true"), true);
  assert.equal(parseTcBool("1"), true);
  assert.equal(parseTcBool("false"), false);
  assert.equal(parseTcBool("0"), false);

  // Message parser with tpMsg=3 sentinel exclusion & dtInc camelCase
  const macroMsg = parseRawMessageRecord({
    mId: "190660822430",
    veiID: "85045",
    dt: "2026-12-01T08:38:49-03:00",
    dtInc: "2026-12-01T08:39:00-03:00",
    lat: "-23,0522",
    lon: "-45,6235",
    vel: "-1",
    evt4: "-1",
    tpMsg: "3",
    tfrID: "1533267",
    evt54: "false",
    evt59: "true",
    dMac: "REINICIO DE VIAGEM\n DESTINO:TTE\n KM:385815",
  });
  assert.ok(macroMsg);
  assert.equal(macroMsg.vel, null);
  assert.equal(macroMsg.evt4, null);
  assert.equal(macroMsg.lat, -23.0522);
  assert.equal(macroMsg.dtIncIso, "2026-12-01T08:39:00-03:00");
  assert.equal(macroMsg.evt59, true);
});

test("Placas compostas (1ª placa), 17 macros Phenix, decodeDMac e máscara LGPD", () => {
  assert.equal(normalizeSinglePlate("RHJ9I41 + ABC1D23"), "RHJ9I41");
  assert.deepEqual(
    parsePastedPlates("PHX1A01 + XYZ9K88\nPHX2B14; PHX3C22 + DEF4G56"),
    ["PHX1A01", "PHX2B14", "PHX3C22"]
  );

  assert.equal(PHENIX_17_MACROS.length, 17);
  assert.equal(resolveJourneyFunction(1533260, null), "Início de Direção");
  assert.equal(resolveJourneyFunction(1533270, null), "Início de Refeição");
  assert.equal(resolveJourneyFunction(1533274, null), "Início de Descanso Semanal");
  assert.equal(resolveJourneyFunction(9999999, "PARADA DE DIRECAO CONTINUA 30 MIN"), "Início de Descanso");

  const decoded = decodeDMac("REINICIO DE VIAGEM\n DESTINO:TTE\n KM:385815\n TRAJETO:DUTRA");
  assert.ok(decoded);
  assert.equal(decoded.titulo, "REINICIO DE VIAGEM");
  assert.equal(decoded.destino, "TTE");
  assert.equal(decoded.km, "385815");
  assert.equal(decoded.trajeto, "DUTRA");

  assert.equal(maskDriverName("CARLOS EDUARDO SILVA"), "C*** E*** S***");
  assert.equal(maskDriverName("A*** V*** P***"), "A*** V*** P***");
});

test("parseServerTimeFromParsed e normalização de timezone sem offset em parseRawMessageRecord", () => {
  assert.equal(
    parseServerTimeFromParsed({
      ResponseDataHoraServidor: { DataHoraServidor: { dataHora: "2026-12-01T11:30:00-03:00" } },
    }),
    "2026-12-01T11:30:00-03:00"
  );
  assert.equal(
    parseServerTimeFromParsed({
      ResponseDataHoraServidor: { dataHora: "2026-12-01T11:30:00-03:00" },
    }),
    "2026-12-01T11:30:00-03:00"
  );

  const bareMsg = parseRawMessageRecord({
    mId: "190660900001",
    veiID: "85045",
    dt: "2026-12-01 08:38:49",
    dtInc: "2026-12-01T08:39:00",
    vel: "65",
    evt4: "1",
    tpMsg: "2",
  });
  assert.ok(bareMsg);
  assert.equal(bareMsg.dtIso, "2026-12-01T08:38:49-03:00");
  assert.equal(bareMsg.dtIncIso, "2026-12-01T08:39:00-03:00");
});

test("Upserts em lote (veículos, mensagens, acessórios, macros) e lease lock no banco", async () => {
  const lock1 = await withTrySyncLock(998877, async () => {
    const nested = await withTrySyncLock(998877, async () => "blocked");
    assert.equal(nested.acquired, false);
    return "ok";
  });
  assert.equal(lock1.acquired, true);
  if (lock1.acquired) assert.equal(lock1.value, "ok");

  // Re-acquiring after release must succeed
  const lock2 = await withTrySyncLock(998877, async () => "ok2");
  assert.equal(lock2.acquired, true);

  // Batch upsert active vehicles (with duplicate veiId in same batch)
  const insertedVehicles = await upsertActiveVehiclesBatch([
    {
      veiId: 900001,
      placa: "PHX9A01",
      chassi: null,
      eqp: "Autotrac",
      vs: "1.0",
      tMac: true,
      tCmd: false,
      motAtual: "M*** T***",
      valEspelhamento: "31/12/2027",
      vManut: 0,
    },
    {
      veiId: 900001,
      placa: "PHX9A01",
      chassi: "9BW000",
      eqp: "Autotrac",
      vs: "1.1",
      tMac: true,
      tCmd: true,
      motAtual: "M*** T***",
      valEspelhamento: "31/12/2027",
      vManut: 0,
    },
    {
      veiId: 900002,
      placa: "PHX9B02",
      chassi: null,
      eqp: "Omnilink",
      vs: null,
      tMac: false,
      tCmd: false,
      motAtual: null,
      valEspelhamento: null,
      vManut: 0,
    },
  ]);
  assert.equal(insertedVehicles, 2);

  await upsertPendingVehiclesBatch([
    { veiId: 900003, placa: "PHX9P03", valEspelhamento: "15/06/2027", propNome: "PHENIX" },
  ]);
  await updateVehicleAccessoriesBatch([
    { veiId: 900001, acvId: 33 },
    { veiId: 900001, acvId: 12 },
    { veiId: 900002, acvId: 12 },
  ]);
  await updateEmbeddedMacroGroupsBatch([
    { veiId: 900001, ativoVcTgrId: 30016, ativoCvTgrId: null },
  ]);
  await upsertMacroItemsBatch([
    {
      tfrId: 1533260,
      tgrId: 30016,
      cod: 1,
      nm: "INICIO DE VIAGEM",
      funcaoJornada: "Início de Direção",
      tp: "1",
      dir: "1",
      exc: false,
    },
  ]);

  // Batch upsert 450 messages (crossing 200-row chunk boundary) including duplicate mId
  const batchMsgs = Array.from({ length: 450 }, (_, idx) => ({
    mId: 990000000 + (idx === 10 ? 9 : idx),
    veiId: idx % 2 === 0 ? 900001 : 900002,
    dtIso: new Date(Date.parse("2026-12-01T10:00:00-03:00") + idx * 1000).toISOString(),
    dtIncIso: null,
    tpMsg: 2,
    ori: 1,
    lat: -23.5,
    lon: -46.6,
    mun: "SAO PAULO",
    uf: "SP",
    rod: null,
    rua: "AV TESTE",
    vel: 60,
    evt4: 1,
    odm: 10000 + idx,
    rpm: 1400,
    bat: 24.2,
    motId: null,
    motNome: null,
    tfrId: null,
    dMac: null,
    evt54: false,
    evt59: false,
    mLog: false,
    evtJson: {},
  }));
  const insertedMsgs = await upsertMessagesBatch(batchMsgs);
  assert.equal(insertedMsgs, 449);

  const checkVeh = await sql<{ fms_ativo: boolean; ativo_vc_tgr_id: string | null }>(
    "SELECT fms_ativo, ativo_vc_tgr_id::text FROM tc_vehicles WHERE vei_id = 900001"
  );
  assert.equal(checkVeh[0]?.fms_ativo, true);
  assert.equal(checkVeh[0]?.ativo_vc_tgr_id, "30016");

  // Error backoff & critical warning check
  await recordEndpointError(
    "RequestVeiculo",
    new TrucksControlApiError("RequestVeiculo", "7", "Limite excedido")
  );
  const warning = await getCriticalSyncWarning();
  assert.ok(warning && warning.includes("código 7"));
});
