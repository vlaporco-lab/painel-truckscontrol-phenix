import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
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
import {
  applyRowLimit,
  MAX_IDLE_SPEED_MESSAGES,
  MAX_QUERY_RANGE_DAYS,
  validateQueryDateRange,
} from "../src/lib/date-brt.ts";
import {
  HISTORY_MAX_EXPORT_ROWS,
  MAX_HISTORY_RANGE_DAYS,
  historyCsvHeader,
  historyRowToCsv,
  mapHistoryRow,
  parseHistoryFilters,
  parsePageParams,
  type HistoryDbRow,
} from "../src/lib/history.ts";
import {
  clearClientLoginFailures,
  createSessionToken,
  getLoginClientScopeKey,
  getTrustedProxyHop,
  GLOBAL_LOGIN_FAIL_SCOPE,
  GLOBAL_LOGIN_RATE_SCOPE,
  hasAuthorizationBearer,
  LOGIN_CLIENT_BUCKET_COUNT,
  MAX_LOGIN_FAILURES,
  parseAndVerifySignature,
  peekClientLoginLockout,
  revokeSessionToken,
  runAtomicLoginAttempt,
  verifyCronBearer,
  verifyCsrfHeaders,
  verifySessionToken,
} from "../src/lib/auth.ts";
import crypto from "node:crypto";
import { sql, withTrySyncLock } from "../src/lib/db.ts";
import {
  CB_COLLECTION_LAG_WARN_MINUTES,
  CB_SUSPICIOUS_MID_AVG_GAP,
  CB_SUSPICIOUS_MID_SPAN,
  CB_ZERO_ITEMS_LAG_RETRY_MINUTES,
  computeCbCollectionLagMinutes,
  detectMensagemCbAnomaly,
  fetchMensagemCbWithAnomalyRetry,
  getCriticalSyncWarning,
  getMessageRetentionDays,
  mergeMensagemCbBatches,
  recordEndpointError,
  recordEndpointSuccess,
  resolveMensagemCbCursor,
  seedMensagemCbCursor,
  updateEmbeddedMacroGroupsBatch,
  updateVehicleAccessoriesBatch,
  upsertActiveVehiclesBatch,
  upsertMacroItemsBatch,
  upsertMessagesBatch,
  upsertPendingVehiclesBatch,
} from "../src/lib/sync-service.ts";
import { SYNTHETIC_MID_BASE } from "../src/lib/xls-macro-import.ts";
import type { ParsedTcMessage } from "../src/lib/truckscontrol.ts";

test("computeCbCollectionLagMinutes: só com last_status=ok", () => {
  const now = Date.parse("2026-12-12T12:00:00.000Z");
  assert.equal(computeCbCollectionLagMinutes(null, "ok", now), null);
  assert.equal(
    computeCbCollectionLagMinutes("2026-12-12T11:40:00.000Z", "error", now),
    null
  );
  assert.equal(
    computeCbCollectionLagMinutes("2026-12-12T11:40:00.000Z", "ok", now),
    20
  );
  assert.ok(CB_COLLECTION_LAG_WARN_MINUTES === 15);
});

test("detectMensagemCbAnomaly: quietude curta não é anomalia; lag+zero sim", () => {
  assert.equal(
    detectMensagemCbAnomaly({
      fromMid: 100,
      maxMid: 100,
      itemCount: 0,
      fleetActive: true,
      lagMinutes: 0,
    }).anomalous,
    false
  );
  assert.equal(
    detectMensagemCbAnomaly({
      fromMid: 100,
      maxMid: 100,
      itemCount: 0,
      fleetActive: true,
      lagMinutes: CB_ZERO_ITEMS_LAG_RETRY_MINUTES,
    }).reasons.includes("zero_items_active_fleet"),
    true
  );
  assert.equal(
    detectMensagemCbAnomaly({
      fromMid: 100,
      maxMid: 100,
      itemCount: 0,
      fleetActive: true,
      lagMinutes: CB_COLLECTION_LAG_WARN_MINUTES,
    }).reasons.includes("zero_items_high_lag"),
    true
  );
  assert.equal(
    detectMensagemCbAnomaly({
      fromMid: 100,
      maxMid: 100,
      itemCount: 0,
      fleetActive: false,
      lagMinutes: 20,
    }).anomalous,
    false
  );
});

test("detectMensagemCbAnomaly: salto suspeito de mId", () => {
  const fromMid = 1_000;
  const maxMid = fromMid + CB_SUSPICIOUS_MID_SPAN;
  const itemCount = Math.max(1, Math.floor(CB_SUSPICIOUS_MID_SPAN / CB_SUSPICIOUS_MID_AVG_GAP));
  // densidade exatamente no limiar → anomalia
  const hit = detectMensagemCbAnomaly({
    fromMid,
    maxMid,
    itemCount,
    fleetActive: true,
    lagMinutes: 0,
  });
  assert.equal(hit.anomalous, true);
  assert.ok(hit.reasons.includes("suspicious_mid_jump"));

  // muitos itens no mesmo span → densidade baixa o bastante para NÃO ser salto
  const dense = detectMensagemCbAnomaly({
    fromMid,
    maxMid,
    itemCount: CB_SUSPICIOUS_MID_SPAN,
    fleetActive: true,
    lagMinutes: 0,
  });
  assert.equal(dense.anomalous, false);
});

test("mergeMensagemCbBatches: dedupe por mId e soma duração", () => {
  const stub = (mId: number): ParsedTcMessage =>
    ({
      mId,
      veiId: 1,
      dtIso: "2026-12-16T10:00:00.000-03:00",
      dtIncIso: null,
      tpMsg: 3,
      ori: null,
      lat: null,
      lon: null,
      mun: null,
      uf: null,
      rod: null,
      rua: null,
      vel: null,
      evt4: null,
      odm: null,
      rpm: null,
      bat: null,
      motId: null,
      motNome: null,
      tfrId: 1533267,
      dMac: "REINICIO",
      evt54: false,
      evt59: false,
      mLog: false,
      evtJson: {},
    }) as ParsedTcMessage;

  const merged = mergeMensagemCbBatches(
    [
      { items: [stub(10), stub(11)], maxMid: 11, durationMs: 100 },
      { items: [stub(11), stub(12)], maxMid: 12, durationMs: 50 },
    ],
    9
  );
  assert.equal(merged.items.length, 3);
  assert.equal(merged.maxMid, 12);
  assert.equal(merged.durationMs, 150);
});

test("fetchMensagemCbWithAnomalyRetry: 1º lote ok + retry código 7 → persiste 1º lote", async () => {
  const stub = (mId: number): ParsedTcMessage =>
    ({
      mId,
      veiId: 1,
      dtIso: "2026-12-16T10:00:00.000-03:00",
      dtIncIso: null,
      tpMsg: 3,
      ori: null,
      lat: null,
      lon: null,
      mun: null,
      uf: null,
      rod: null,
      rua: null,
      vel: null,
      evt4: null,
      odm: null,
      rpm: null,
      bat: null,
      motId: null,
      motNome: null,
      tfrId: 1533267,
      dMac: "REINICIO",
      evt54: false,
      evt59: false,
      mLog: false,
      evtJson: {},
    }) as ParsedTcMessage;

  // Salto suspeito: span alto + baixa densidade → dispara retry
  const fromMid = 1_000;
  const firstMax = fromMid + CB_SUSPICIOUS_MID_SPAN;
  const sparseCount = Math.max(
    1,
    Math.floor(CB_SUSPICIOUS_MID_SPAN / CB_SUSPICIOUS_MID_AVG_GAP)
  );
  const firstItems = Array.from({ length: sparseCount }, (_, i) =>
    stub(fromMid + 1 + i * CB_SUSPICIOUS_MID_AVG_GAP)
  );

  let calls = 0;
  const result = await fetchMensagemCbWithAnomalyRetry({
    fromMid,
    lagMinutes: 0,
    fleetActive: true,
    maxRetries: 1,
    fetchBatch: async () => {
      calls += 1;
      if (calls === 1) {
        return { items: firstItems, maxMid: firstMax, durationMs: 120 };
      }
      throw new TrucksControlApiError(
        "RequestMensagemCB",
        "7",
        "Limite de consultas excedido"
      );
    },
  });

  assert.equal(calls, 2);
  assert.equal(result.retries, 1);
  assert.equal(result.anomalyDetected, true);
  assert.ok(result.anomalyReasons.includes("suspicious_mid_jump"));
  assert.ok(result.retryFailure);
  assert.equal(result.retryFailure?.code, "7");
  // 1º lote NÃO descartado
  assert.equal(result.merged.items.length, sparseCount);
  assert.equal(result.merged.maxMid, firstMax);
  assert.equal(result.anomalyPersisted, true);
});

test("fetchMensagemCbWithAnomalyRetry: 1º fetch falha → propaga erro (sem lote)", async () => {
  await assert.rejects(
    () =>
      fetchMensagemCbWithAnomalyRetry({
        fromMid: 1,
        lagMinutes: 20,
        fleetActive: true,
        fetchBatch: async () => {
          throw new TrucksControlApiError("RequestMensagemCB", "7", "cooldown");
        },
      }),
    (err: unknown) =>
      err instanceof TrucksControlApiError && err.code === "7"
  );
});

test("seedMensagemCbCursor: valida mid, atualiza ultimo_mid e limpa cooldown", async () => {
  await sql(
    `INSERT INTO tc_sync_state (
       endpoint, ultimo_mid, cooldown_until, next_allowed_at,
       last_status, last_error_code, last_error_message, meta_json, updated_at
     ) VALUES (
       'RequestMensagemCB', 1,
       NOW() + INTERVAL '5 minutes', NOW() + INTERVAL '5 minutes',
       'cooldown_7', '7', 'Limite excedido', '{}'::jsonb, NOW()
     )
     ON CONFLICT (endpoint) DO UPDATE SET
       ultimo_mid = 1,
       cooldown_until = NOW() + INTERVAL '5 minutes',
       next_allowed_at = NOW() + INTERVAL '5 minutes',
       last_status = 'cooldown_7',
       last_error_code = '7',
       last_error_message = 'Limite excedido',
       meta_json = '{}'::jsonb,
       updated_at = NOW()`
  );

  await assert.rejects(
    () => seedMensagemCbCursor(1),
    /ultimoMid inválido/
  );
  await assert.rejects(
    () => seedMensagemCbCursor(SYNTHETIC_MID_BASE),
    /ultimoMid inválido/
  );
  await assert.rejects(
    () => seedMensagemCbCursor("not-a-number"),
    /ultimoMid inválido/
  );

  const seedMid = 191686788002;
  const seeded = await seedMensagemCbCursor(String(seedMid), {
    clearCooldown: true,
    reason: "unit_test_seed",
  });
  assert.equal(seeded.previousUltimoMid, "1");
  assert.equal(seeded.newUltimoMid, String(seedMid));

  const [row] = await sql<{
    ultimo_mid: string;
    last_status: string;
    last_error_code: string | null;
    cooldown_until: string | null;
    next_allowed_at: string | null;
    meta_json: { cursorSeed?: { toMid?: number; reason?: string; fromMid?: number } };
  }>(
    `SELECT ultimo_mid::text, last_status, last_error_code,
            cooldown_until::text, next_allowed_at::text, meta_json
     FROM tc_sync_state WHERE endpoint = 'RequestMensagemCB'`
  );
  assert.equal(row?.ultimo_mid, String(seedMid));
  assert.equal(row?.last_status, "idle");
  assert.equal(row?.last_error_code, null);
  assert.equal(row?.cooldown_until, null);
  assert.equal(row?.next_allowed_at, null);
  assert.equal(row?.meta_json?.cursorSeed?.toMid, seedMid);
  assert.equal(row?.meta_json?.cursorSeed?.fromMid, 1);
  assert.equal(row?.meta_json?.cursorSeed?.reason, "unit_test_seed");
});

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

test("resolveMensagemCbCursor: cold-start ignora m_id sintético do XLS", async () => {
  await sql(
    `INSERT INTO tc_vehicles (vei_id, placa, status_espelhamento)
     VALUES (900777, 'CUR1A01', 'ativo')
     ON CONFLICT (vei_id) DO UPDATE SET placa = EXCLUDED.placa`
  );
  await sql(
    `INSERT INTO tc_messages (
       m_id, vei_id, dt, tp_msg, evt54, evt59, m_log, evt_json, source
     ) VALUES
       (190670111001, 900777, '2026-12-10T10:00:00-03:00', 3, FALSE, FALSE, FALSE, '{}'::jsonb, 'cb'),
       ($1::bigint, 900777, '2026-11-05T08:00:00-03:00', 3, FALSE, FALSE, FALSE, '{}'::jsonb, 'xls_import')
     ON CONFLICT (m_id) DO NOTHING`,
    [String(SYNTHETIC_MID_BASE + 42)]
  );

  assert.equal(await resolveMensagemCbCursor("190670999999"), 190670999999);
  assert.equal(await resolveMensagemCbCursor("1"), 190670111001);
  assert.equal(await resolveMensagemCbCursor(null), 190670111001);
});

test("BIGINT 12 dígitos (190670994830): inserção em tc_messages e atualização de tc_sync_state.ultimo_mid", async () => {
  const bigMid = 190670994830;
  const inserted = await upsertMessagesBatch([
    {
      mId: bigMid,
      veiId: 900001,
      dtIso: "2026-12-01T11:45:00-03:00",
      dtIncIso: "2026-12-01T11:45:05-03:00",
      tpMsg: 2,
      ori: 1,
      lat: -23.55,
      lon: -46.63,
      mun: "SAO PAULO",
      uf: "SP",
      rod: "BR-116",
      rua: "RODOVIA",
      vel: 72,
      evt4: 1,
      odm: 3123456789,
      rpm: 1500,
      bat: 24.4,
      motId: 5000000123,
      motNome: "M*** B***",
      tfrId: 1533260,
      dMac: null,
      evt54: false,
      evt59: false,
      mLog: false,
      evtJson: {},
    },
  ]);
  assert.equal(inserted, 1);

  await recordEndpointSuccess("RequestMensagemCB", 45_000, 1250, 7603, bigMid);

  const [stateRow] = await sql<{ ultimo_mid: string; last_record_count: string; last_status: string }>(
    `SELECT ultimo_mid::text, last_record_count::text, last_status
     FROM tc_sync_state WHERE endpoint = 'RequestMensagemCB'`
  );
  assert.equal(stateRow?.ultimo_mid, "190670994830");
  assert.equal(Number(stateRow?.ultimo_mid), 190670994830);
  assert.equal(Number(stateRow?.last_record_count), 7603);
  assert.equal(stateRow?.last_status, "ok");

  // Updating another endpoint without ultimoMid must default cleanly to 1
  await recordEndpointSuccess("RequestDataHoraServidor", 60_000, 420, 1);
  const [timeState] = await sql<{ ultimo_mid: string }>(
    `SELECT ultimo_mid::text FROM tc_sync_state WHERE endpoint = 'RequestDataHoraServidor'`
  );
  assert.equal(timeState?.ultimo_mid, "1");

  const [msgRow] = await sql<{ m_id: string; odm: string; mot_id: string }>(
    `SELECT m_id::text, odm::text, mot_id::text FROM tc_messages WHERE m_id = $1::bigint`,
    [String(bigMid)]
  );
  assert.equal(msgRow?.m_id, "190670994830");
  assert.equal(msgRow?.odm, "3123456789");
  assert.equal(msgRow?.mot_id, "5000000123");
});

test("extractXmlFromBuffer: ZIP .NET SharpZipLib (ZIP64 0xFFFFFFFF sem locator), Data Descriptor, ZIP64 EOCD e STORED", () => {
  const xmlText =
    `<?xml version="1.0" encoding="ISO-8859-1"?><ResponseVeiculo><Veiculo><veiID>86196</veiID><placa>PHX1A01</placa><mot>JOÃO</mot></Veiculo></ResponseVeiculo>`;
  const xmlBytes = Buffer.from(xmlText, "latin1");
  const comp = deflateRawSync(xmlBytes);
  const name = Buffer.from("ResponseVeiculo.xml", "utf8");

  // 1. SharpZipLib / DotNetZip streaming ZIP64 entry (0xFFFFFFFF + extra 0x0001) WITHOUT ZIP64 EOCD locator
  //    (fflate.unzipSync allocates 4.29 GB here -> RangeError: Array buffer allocation failed in serverless)
  {
    const z64 = Buffer.alloc(20);
    z64.writeUInt16LE(0x0001, 0);
    z64.writeUInt16LE(16, 2);
    z64.writeBigUInt64LE(BigInt(xmlBytes.length), 4);
    z64.writeBigUInt64LE(BigInt(comp.length), 12);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(45, 4);
    lfh.writeUInt16LE(0x0008, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(0xffffffff, 18);
    lfh.writeUInt32LE(0xffffffff, 22);
    lfh.writeUInt16LE(name.length, 26);
    lfh.writeUInt16LE(z64.length, 28);

    const dd = Buffer.alloc(24);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeBigUInt64LE(BigInt(comp.length), 8);
    dd.writeBigUInt64LE(BigInt(xmlBytes.length), 16);

    const cdOffset = lfh.length + name.length + z64.length + comp.length + dd.length;
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(45, 4);
    cdh.writeUInt16LE(45, 6);
    cdh.writeUInt16LE(0x0008, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(0xffffffff, 20);
    cdh.writeUInt32LE(0xffffffff, 24);
    cdh.writeUInt16LE(name.length, 28);
    cdh.writeUInt16LE(z64.length, 30);
    cdh.writeUInt32LE(0, 42);

    const cdSize = cdh.length + name.length + z64.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    const zipBuf = Buffer.concat([lfh, name, z64, comp, dd, cdh, name, z64, eocd]);
    const res = extractXmlFromBuffer(zipBuf);
    assert.equal(res.format, "zip");
    assert.equal(res.xml, xmlText);
  }

  // 2. ZIP with Data Descriptor (bit 3, local sizes=0) and real sizes in Central Directory
  {
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0008, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(0, 18);
    lfh.writeUInt32LE(0, 22);
    lfh.writeUInt16LE(name.length, 26);

    const dd = Buffer.alloc(16);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(comp.length, 8);
    dd.writeUInt32LE(xmlBytes.length, 12);

    const cdOffset = lfh.length + name.length + comp.length + dd.length;
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0008, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(xmlBytes.length, 24);
    cdh.writeUInt16LE(name.length, 28);
    cdh.writeUInt32LE(0, 42);

    const cdSize = cdh.length + name.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    const zipBuf = Buffer.concat([lfh, name, comp, dd, cdh, name, eocd]);
    const res = extractXmlFromBuffer(zipBuf);
    assert.equal(res.format, "zip");
    assert.equal(res.xml, xmlText);
  }

  // 3. Sentinel uncompressedSize = 0xFFFFFFFF WITHOUT ZIP64 extra field (must never allocate 4 GB)
  {
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(0xffffffff, 22);
    lfh.writeUInt16LE(name.length, 26);

    const cdOffset = lfh.length + name.length + comp.length;
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(0xffffffff, 24);
    cdh.writeUInt16LE(name.length, 28);
    cdh.writeUInt32LE(0, 42);

    const cdSize = cdh.length + name.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    const zipBuf = Buffer.concat([lfh, name, comp, cdh, name, eocd]);
    const res = extractXmlFromBuffer(zipBuf);
    assert.equal(res.format, "zip");
    assert.equal(res.xml, xmlText);
  }

  // 4. Full ZIP64 EOCD Record + ZIP64 EOCD Locator + STORED entry + UTF-8 BOM
  {
    const utf8BomXml = `\uFEFF<?xml version="1.0" encoding="UTF-8"?><ResponseVeiculo><Veiculo><veiID>1</veiID></Veiculo></ResponseVeiculo>`;
    const rawEntry = Buffer.from(utf8BomXml, "utf8");
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(45, 4);
    lfh.writeUInt16LE(0, 8); // STORED
    lfh.writeUInt32LE(rawEntry.length, 18);
    lfh.writeUInt32LE(rawEntry.length, 22);
    lfh.writeUInt16LE(name.length, 26);

    const cdOffset = lfh.length + name.length + rawEntry.length;
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(45, 4);
    cdh.writeUInt16LE(45, 6);
    cdh.writeUInt16LE(0, 10); // STORED
    cdh.writeUInt32LE(rawEntry.length, 20);
    cdh.writeUInt32LE(rawEntry.length, 24);
    cdh.writeUInt16LE(name.length, 28);
    cdh.writeUInt32LE(0, 42);

    const cdSize = cdh.length + name.length;
    const z64EocdOffset = cdOffset + cdSize;
    const z64Eocd = Buffer.alloc(56);
    z64Eocd.writeUInt32LE(0x06064b50, 0);
    z64Eocd.writeBigUInt64LE(44n, 4);
    z64Eocd.writeUInt16LE(45, 12);
    z64Eocd.writeUInt16LE(45, 14);
    z64Eocd.writeBigUInt64LE(1n, 24);
    z64Eocd.writeBigUInt64LE(1n, 32);
    z64Eocd.writeBigUInt64LE(BigInt(cdSize), 40);
    z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);

    const z64Locator = Buffer.alloc(20);
    z64Locator.writeUInt32LE(0x07064b50, 0);
    z64Locator.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
    z64Locator.writeUInt32LE(1, 16);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);

    const zipBuf = Buffer.concat([lfh, name, rawEntry, cdh, name, z64Eocd, z64Locator, eocd]);
    const res = extractXmlFromBuffer(zipBuf);
    assert.equal(res.format, "zip");
    assert.equal(res.xml.startsWith("<?xml"), true);
    assert.ok(res.xml.includes("<veiID>1</veiID>"));
  }

  // 5. Streaming ZIP without EOCD (Local File Header fallback with Data Descriptor)
  {
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0008, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt16LE(name.length, 26);

    const zipBuf = Buffer.concat([lfh, name, comp]);
    const res = extractXmlFromBuffer(zipBuf);
    assert.equal(res.format, "zip");
    assert.equal(res.xml, xmlText);
  }
});

test("Segurança 1: baldes fixos, último salto XFF e rate global sem trava total", async () => {
  assert.equal(LOGIN_CLIENT_BUCKET_COUNT, 64);

  // Only the LAST X-Forwarded-For hop is trusted (infra-appended), not the first
  const spoofed = new Request("https://example.test/api/auth/login", {
    headers: { "x-forwarded-for": "203.0.113.10, 10.0.0.1" },
  });
  assert.equal(getTrustedProxyHop(spoofed), "10.0.0.1");
  assert.match(getLoginClientScopeKey(spoofed), /^bucket:\d+$/);
  const bucketNum = Number(getLoginClientScopeKey(spoofed).slice("bucket:".length));
  assert.ok(bucketNum >= 0 && bucketNum < LOGIN_CLIENT_BUCKET_COUNT);

  // Many distinct first-hops with same last hop collapse to the same fixed bucket
  const sameEdgeA = new Request("https://example.test/api/auth/login", {
    headers: { "x-forwarded-for": "198.51.100.1, 10.0.0.1" },
  });
  const sameEdgeB = new Request("https://example.test/api/auth/login", {
    headers: { "x-forwarded-for": "198.51.100.2, 10.0.0.1" },
  });
  assert.equal(getLoginClientScopeKey(sameEdgeA), getLoginClientScopeKey(sameEdgeB));

  const bucketA = "bucket:1";
  const bucketB = "bucket:2";
  await clearClientLoginFailures(bucketA);
  await clearClientLoginFailures(bucketB);
  await clearClientLoginFailures(GLOBAL_LOGIN_FAIL_SCOPE);
  await clearClientLoginFailures(GLOBAL_LOGIN_RATE_SCOPE);

  const initial = await peekClientLoginLockout(bucketA);
  assert.equal(initial.allowed, true);

  for (let i = 1; i < MAX_LOGIN_FAILURES; i++) {
    const res = await runAtomicLoginAttempt(bucketA, false);
    assert.equal(res.status, "rejected");
    if (res.status === "rejected") {
      assert.equal(res.failedCount, i);
      assert.equal(res.locked, false);
      assert.ok(res.delayMs >= 350);
    }
  }

  const tripped = await runAtomicLoginAttempt(bucketA, false);
  assert.ok(tripped.status === "rejected" || tripped.status === "throttled");
  if (tripped.status === "rejected") {
    assert.equal(tripped.failedCount, MAX_LOGIN_FAILURES);
    assert.equal(tripped.locked, true);
  }

  const blocked = await peekClientLoginLockout(bucketA);
  assert.equal(blocked.allowed, false);

  // Other buckets remain usable (no panel-wide hard lock); success does not touch sessions
  const other = await peekClientLoginLockout(bucketB);
  assert.equal(other.allowed, true);
  const otherOk = await runAtomicLoginAttempt(bucketB, true);
  assert.equal(otherOk.status, "allowed");

  await clearClientLoginFailures(bucketA);
  assert.equal((await peekClientLoginLockout(bucketA)).allowed, true);

  // Table cannot explode: only fixed bucket:* + 2 global scopes are created by the gate
  const scopes = await sql<{ scope_key: string }>(
    `SELECT scope_key FROM tc_auth_lockout WHERE scope_key LIKE 'client:%'`
  );
  assert.equal(scopes.length, 0);
});

test("Segurança 2 e 3: token sem hash da senha no payload, rotação de senha e revogação fail-closed", async () => {
  const prevPassword = process.env.PANEL_ACCESS_PASSWORD;
  const passwordA = `unit-test-panel-${crypto.randomBytes(16).toString("hex")}`;
  const passwordB = `unit-test-panel-${crypto.randomBytes(16).toString("hex")}`;
  try {
    process.env.PANEL_ACCESS_PASSWORD = passwordA;
    const { token, jti } = createSessionToken();

    // Payload MUST contain strictly jti, iat, exp — zero password hash/fingerprint
    const [encodedPayload] = token.split(".");
    assert.ok(encodedPayload);
    const decodedPayload = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8")
    ) as Record<string, unknown>;
    assert.deepEqual(Object.keys(decodedPayload).sort(), ["exp", "iat", "jti"]);
    assert.equal("pw" in decodedPayload, false);

    // Valid token verifies against DB
    const verified = await verifySessionToken(token);
    assert.ok(verified);
    assert.equal(verified.jti, jti);

    // Fail-closed: if revocation DB lookup throws, session MUST be rejected
    const failClosed = await verifySessionToken(token, async () => {
      throw new Error("Simulated PostgreSQL outage");
    });
    assert.equal(failClosed, null);

    // Revoking persists in tc_revoked_sessions and immediately invalidates the token
    await revokeSessionToken(token);
    const afterRevoke = await verifySessionToken(token);
    assert.equal(afterRevoke, null);

    // Changing PANEL_ACCESS_PASSWORD invalidates existing tokens via derived HMAC key
    const fresh = createSessionToken();
    assert.ok(parseAndVerifySignature(fresh.token));
    process.env.PANEL_ACCESS_PASSWORD = passwordB;
    assert.equal(parseAndVerifySignature(fresh.token), null);
  } finally {
    if (prevPassword === undefined) {
      delete process.env.PANEL_ACCESS_PASSWORD;
    } else {
      process.env.PANEL_ACCESS_PASSWORD = prevPassword;
    }
  }
});

test("Segurança 4: limite máximo de 31 dias e teto de 50.000 linhas com truncated", () => {
  const validRange = validateQueryDateRange(
    "2026-11-01T00:00:00-03:00",
    "2026-12-01T23:59:59-03:00"
  );
  assert.equal(validRange.ok, true);

  const tooWide = validateQueryDateRange(
    "2026-10-01T00:00:00-03:00",
    "2026-12-01T00:00:00-03:00"
  );
  assert.equal(tooWide.ok, false);
  if (!tooWide.ok) {
    assert.ok(tooWide.error.includes(`${MAX_QUERY_RANGE_DAYS} dias`));
  }

  const inverted = validateQueryDateRange(
    "2026-12-02T00:00:00-03:00",
    "2026-12-01T00:00:00-03:00"
  );
  assert.equal(inverted.ok, false);

  assert.equal(MAX_IDLE_SPEED_MESSAGES, 50_000);
  const withinCap = applyRowLimit([1, 2, 3], 3);
  assert.equal(withinCap.truncated, false);
  assert.deepEqual(withinCap.items, [1, 2, 3]);

  const overCap = applyRowLimit([1, 2, 3, 4], 3);
  assert.equal(overCap.truncated, true);
  assert.deepEqual(overCap.items, [1, 2, 3]);
});

test("Histórico: filtros, limite 31 dias, paginação e CSV sem truncar silenciosamente", () => {
  assert.equal(MAX_HISTORY_RANGE_DAYS, 31);
  assert.equal(HISTORY_MAX_EXPORT_ROWS, 100_000);
  assert.equal(getMessageRetentionDays(), 180);

  const prevRetention = process.env.MESSAGE_RETENTION_DAYS;
  try {
    process.env.MESSAGE_RETENTION_DAYS = "90";
    assert.equal(getMessageRetentionDays(), 90);
    process.env.MESSAGE_RETENTION_DAYS = "10";
    assert.equal(getMessageRetentionDays(), 30); // floor
    process.env.MESSAGE_RETENTION_DAYS = "9999";
    assert.equal(getMessageRetentionDays(), 730); // cap
  } finally {
    if (prevRetention === undefined) delete process.env.MESSAGE_RETENTION_DAYS;
    else process.env.MESSAGE_RETENTION_DAYS = prevRetention;
  }

  const missingFilter = parseHistoryFilters(
    new URLSearchParams({
      start: "2026-12-01T00:00:00-03:00",
      end: "2026-12-01T23:59:59-03:00",
    })
  );
  assert.equal(missingFilter.ok, false);

  const tooWide = parseHistoryFilters(
    new URLSearchParams({
      start: "2026-10-01T00:00:00-03:00",
      end: "2026-12-01T00:00:00-03:00",
      plates: "PHX1A01",
    })
  );
  assert.equal(tooWide.ok, false);

  const ok = parseHistoryFilters(
    new URLSearchParams({
      start: "2026-12-01T00:00:00-03:00",
      end: "2026-12-07T12:00:00-03:00",
      plates: "PHX1A01 + XYZ9K88\nPHX2B14",
      driver: "CARLOS",
    })
  );
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.filters.plates, ["PHX1A01", "PHX2B14"]);
    assert.equal(ok.filters.driverName, "CARLOS");
  }

  const page = parsePageParams(new URLSearchParams({ limit: "999", cursor: "2026-12-01T10:00:00.000Z|190670994830" }));
  assert.equal(page.limit, 500);
  assert.equal(page.cursorMid, "190670994830");

  const dbRow: HistoryDbRow = {
    m_id: "190670994830",
    vei_id: "86196",
    placa: "PHX1A01",
    dt: "2026-12-01T11:00:00-03:00",
    dt_inc: "2026-12-01T11:00:05-03:00",
    tp_msg: 3,
    ori: 1,
    lat: "-23,5",
    lon: "-46,6",
    mun: "SAO PAULO",
    uf: "SP",
    rod: "BR-116",
    rua: null,
    vel: null,
    evt4: null,
    odm: "10010",
    rpm: null,
    bat: "24.2",
    mot_id: "123",
    mot_nome: "CARLOS EDUARDO",
    tfr_id: "1533260",
    d_mac: "INICIO DE VIAGEM\n KM:385815",
    evt54: false,
    evt59: false,
    m_log: false,
    evt_json: { evt12: true },
    macro_nm: "INICIO DE VIAGEM",
    group_nm: "PHENIX 2025 2.0",
  };
  // lat/lon in DB are doubles; simulate numeric strings
  dbRow.lat = -23.5;
  dbRow.lon = -46.6;
  const mapped = mapHistoryRow(dbRow);
  assert.equal(mapped.macroName, "INICIO DE VIAGEM");
  assert.equal(mapped.kmDigitado, "385815");
  assert.ok(mapped.mapUrl && mapped.mapUrl.includes("openstreetmap.org"));

  const header = historyCsvHeader();
  assert.ok(header.includes("Placa"));
  assert.ok(header.includes("dMac"));
  const csvLine = historyRowToCsv(mapped, (n) => n);
  assert.ok(csvLine.includes("PHX1A01"));
  assert.ok(csvLine.includes("385815"));
});

test("Histórico: consulta paginada no banco por placa sem truncar a página silenciosamente", async () => {
  const { countHistoryMessages, fetchHistoryPage } = await import("../src/lib/history.ts");
  const filters = {
    startDate: new Date("2026-12-01T00:00:00-03:00"),
    endDate: new Date("2026-12-01T23:59:59-03:00"),
    plates: ["PHX9A01"],
    driverName: null,
    motId: null,
  };
  const count = await countHistoryMessages(filters);
  assert.equal(count.ok, true);
  if (!count.ok) return;
  assert.ok(count.total > 0);

  const page1 = await fetchHistoryPage(filters, 50, null, null);
  assert.equal(page1.ok, true);
  if (!page1.ok) return;
  assert.ok(page1.rows.length > 0);
  assert.ok(page1.rows.length <= 50);
  if (count.total > 50) {
    assert.equal(page1.pageTruncated, true);
    assert.ok(page1.nextCursor);
  }
});

test("POST /api/sync cron Bearer auth (timing-safe) e CSRF reverse-proxy-safe", () => {
  const prevCron = process.env.TC_CRON_SECRET;
  const prevImport = process.env.TC_IMPORT_SECRET;
  const cronSecret = `unit-test-cron-${crypto.randomBytes(16).toString("hex")}`;
  const importSecret = `unit-test-import-${crypto.randomBytes(16).toString("hex")}`;
  try {
    process.env.TC_CRON_SECRET = cronSecret;
    process.env.TC_IMPORT_SECRET = importSecret;

    // Server-to-server cron request WITHOUT browser CSRF headers must pass Bearer check
    const cronReq = new Request("https://frota-truckscontrol.apps.grok.bot/api/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${cronSecret}` },
    });
    assert.equal(verifyCronBearer(cronReq), true);
    assert.equal(hasAuthorizationBearer(cronReq), true);

    // Same scheduler secret used for import must also authenticate sync
    const importReq = new Request("https://frota-truckscontrol.apps.grok.bot/api/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${importSecret}` },
    });
    assert.equal(verifyCronBearer(importReq), true);

    const wrongCronReq = new Request("https://frota-truckscontrol.apps.grok.bot/api/sync", {
      method: "POST",
      headers: { Authorization: "Bearer unit-test-cron-wrong" },
    });
    assert.equal(verifyCronBearer(wrongCronReq), false);
    assert.equal(hasAuthorizationBearer(wrongCronReq), true);

    const noAuthReq = new Request("https://frota-truckscontrol.apps.grok.bot/api/sync", {
      method: "POST",
    });
    assert.equal(verifyCronBearer(noAuthReq), false);
    assert.equal(hasAuthorizationBearer(noAuthReq), false);

    // Browser CSRF guard accepts X-Phenix-Request: 1 without comparing Origin to internal Host
    const browserOk = new Request("http://127.0.0.1:3000/api/sync", {
      method: "POST",
      headers: {
        "X-Phenix-Request": "1",
        Origin: "https://frota-truckscontrol.apps.grok.bot",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    assert.equal(verifyCsrfHeaders(browserOk).ok, true);
    assert.equal(hasAuthorizationBearer(browserOk), false);

    const browserCrossSite = new Request("http://127.0.0.1:3000/api/sync", {
      method: "POST",
      headers: {
        "X-Phenix-Request": "1",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    assert.equal(verifyCsrfHeaders(browserCrossSite).ok, false);
  } finally {
    if (prevCron === undefined) {
      delete process.env.TC_CRON_SECRET;
    } else {
      process.env.TC_CRON_SECRET = prevCron;
    }
    if (prevImport === undefined) {
      delete process.env.TC_IMPORT_SECRET;
    } else {
      process.env.TC_IMPORT_SECRET = prevImport;
    }
  }
});

test("sync auth branch: Bearer inválido → 401; sem Bearer → CSRF 403", () => {
  const prevCron = process.env.TC_CRON_SECRET;
  const prevImport = process.env.TC_IMPORT_SECRET;
  const cronSecret = `unit-test-cron-${crypto.randomBytes(16).toString("hex")}`;
  try {
    process.env.TC_CRON_SECRET = cronSecret;
    delete process.env.TC_IMPORT_SECRET;

    // Mirrors POST /api/sync: present-but-wrong Bearer must not fall through to CSRF
    const invalidBearer = new Request("https://frota-truckscontrol.apps.grok.bot/api/sync", {
      method: "POST",
      headers: { Authorization: "Bearer unit-test-cron-wrong" },
    });
    assert.equal(verifyCronBearer(invalidBearer), false);
    assert.equal(hasAuthorizationBearer(invalidBearer), true);
    // route returns 401 here (hasAuthorizationBearer) — CSRF is not consulted

    const noBearer = new Request("https://frota-truckscontrol.apps.grok.bot/api/sync", {
      method: "POST",
    });
    assert.equal(verifyCronBearer(noBearer), false);
    assert.equal(hasAuthorizationBearer(noBearer), false);
    assert.equal(verifyCsrfHeaders(noBearer).ok, false); // → 403 no painel path
  } finally {
    if (prevCron === undefined) {
      delete process.env.TC_CRON_SECRET;
    } else {
      process.env.TC_CRON_SECRET = prevCron;
    }
    if (prevImport === undefined) {
      delete process.env.TC_IMPORT_SECRET;
    } else {
      process.env.TC_IMPORT_SECRET = prevImport;
    }
  }
});
