import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDriverLoginDedupeKey,
  buildMacroDedupeKey,
  cellToBrtIso,
  excelSerialToBrtIso,
  isSyntheticMid,
  normalizeXlsMacroRows,
  parseLocationParts,
  parseSenhaIdentificadaCondutor,
  syntheticMidFromDedupeKey,
  SYNTHETIC_MID_BASE,
  type XlsMacroRawRow,
} from "../src/lib/xls-macro-import.ts";
import { resolveTfrIdFromMacroName } from "../src/lib/phenix-macros.ts";
import { normalizeSinglePlate } from "../src/lib/plate-utils.ts";
import {
  getContinuousCollectionSkipFromIso,
  markImportFileDone,
  upsertImportedMacrosBatch,
} from "../src/lib/import-service.ts";
import { sql } from "../src/lib/db.ts";
import { timingSafeEqualsSecret, verifyImportBearer, consumeImportRateLimit } from "../src/lib/auth.ts";
import {
  IMPORT_RATE_LIMIT_AUTH_PER_MINUTE,
  IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE,
} from "../src/lib/xls-macro-import.ts";
import {
  computeImportBackoffMs,
  isRetryableImportStatus,
  parseRetryAfterSec,
} from "../src/lib/import-cli-retry.ts";
import * as XLSX from "xlsx";
import { readPortalXlsMacroRows } from "../src/lib/xls-sheet-reader.ts";

function macroRow(partial: Partial<XlsMacroRawRow> & { descricao: string; data: number }): XlsMacroRawRow {
  return {
    placa: "AQU0A38",
    sentido: "Veículo -> Central",
    data: partial.data,
    hora: partial.data,
    localizacao: "SP - BOTUCATU - Próx. Teste",
    descricao: partial.descricao,
    velocidade: null,
    hodometro: 501169,
    tipoMensagem: "Macro",
    log: "NÃO",
    latitude: "-22,9272",
    longitude: "-48,4666",
    ...partial,
  };
}

function excelSerialFor(y: number, m: number, d: number, h = 0, mi = 0, s = 0): number {
  const epoch = Date.UTC(1899, 11, 30);
  return (Date.UTC(y, m - 1, d, h, mi, s) - epoch) / 86_400_000;
}

test("excelSerialToBrtIso e cellToBrtIso preservam relógio civil com -03:00", () => {
  const iso = cellToBrtIso("03/11/2026 06:35:02");
  assert.equal(iso, "2026-11-03T06:35:02-03:00");

  const fromDate = cellToBrtIso(new Date(Date.UTC(2026, 10, 30, 16, 32, 38)));
  assert.equal(fromDate, "2026-11-30T16:32:38-03:00");

  const serial = excelSerialToBrtIso(excelSerialFor(2026, 11, 30, 16, 32, 38));
  assert.equal(serial, "2026-11-30T16:32:38-03:00");
});

test("parseLocationParts e placa composta (1ª placa)", () => {
  const loc = parseLocationParts("SP - BOTUCATU - Próx. Avenida X");
  assert.equal(loc.uf, "SP");
  assert.equal(loc.mun, "BOTUCATU");
  assert.ok(loc.rua?.includes("Avenida"));

  assert.equal(normalizeSinglePlate("AQU0A38 + XYZ9K88"), "AQU0A38");
});

test("resolveTfrIdFromMacroName cobre catálogo Phenix 17 e mensagens livres", () => {
  assert.equal(resolveTfrIdFromMacroName("INICIO DE VIAGEM DESTINO:BOT"), 1533260);
  assert.equal(resolveTfrIdFromMacroName("REINICIO DE VIAGEM DESTINO:AREIOPOLIS"), 1533267);
  assert.equal(resolveTfrIdFromMacroName("DESCARREGAMENTO ENTRAR"), 1533265);
  assert.equal(resolveTfrIdFromMacroName("FIM CARREGAMENTO KM:1"), 1533263);
  assert.equal(resolveTfrIdFromMacroName("MENSAGEM LIVRE: TUDO CERTO"), 1533259);
  assert.equal(resolveTfrIdFromMacroName("PARADA PARA ALIMENTACAO"), 1533270);
});

test("readPortalXlsMacroRows: formato Bittruck (Macro Mensagem) e portal clássico", () => {
  const serial = excelSerialFor(2026, 12, 1, 7, 51, 55);

  const bitWb = XLSX.utils.book_new();
  const bitSheet = XLSX.utils.aoa_to_sheet([
    [
      "Motorista",
      "CPF",
      "Placa",
      "Data Hora Inicial",
      "Localização Inicial",
      "Odometro Inicial",
      "Macro Mensagem",
      "Função",
    ],
    ["JOAO TESTE", "123", "FDC3983", serial, "SP - BOTUCATU - Próx. Rua A", 310882, "REINICIO DE VIAGEM", "Direção"],
    ["JOAO TESTE", "123", "FDC3983", serial + 0.01, "SP - BOTUCATU - Próx. Rua B", 310887, "", "Descanso"],
  ]);
  XLSX.utils.book_append_sheet(bitWb, bitSheet, "Sheet");
  const bitBuf = XLSX.write(bitWb, { type: "buffer", bookType: "xls" }) as Buffer;
  const bit = readPortalXlsMacroRows(Buffer.from(bitBuf));
  assert.equal(bit.format, "bitruck");
  assert.equal(bit.rows.length, 1);
  assert.equal(String(bit.rows[0]!.tipoMensagem), "Macro");
  assert.equal(String(bit.rows[0]!.descricao), "REINICIO DE VIAGEM");
  const bitNorm = normalizeXlsMacroRows(bit.rows);
  assert.equal(bitNorm.stats.rowsAcceptedMacros, 1);
  assert.equal(bitNorm.items[0]!.placa, "FDC3983");

  const portalWb = XLSX.utils.book_new();
  const portalSheet = XLSX.utils.aoa_to_sheet([
    ["Placa", "Sentido", "Data", "Hora", "Localização", "Descrição", "Tipo Mensagem", "Log ?"],
    [
      "UEB2J61",
      "Veículo -> Central",
      serial,
      serial,
      "SP - SJC - Rua X",
      "INICIO DE VIAGEM",
      "Macro",
      "NÃO",
    ],
  ]);
  XLSX.utils.book_append_sheet(portalWb, portalSheet, "Sheet");
  const portalBuf = XLSX.write(portalWb, { type: "buffer", bookType: "xls" }) as Buffer;
  const portal = readPortalXlsMacroRows(Buffer.from(portalBuf));
  assert.equal(portal.format, "portal");
  assert.equal(portal.rows.length, 1);
  assert.equal(String(portal.rows[0]!.tipoMensagem), "Macro");
});

test("m_id sintético estável na faixa reservada e dedupe composto", () => {
  const key = buildMacroDedupeKey({
    placa: "AQU0A38",
    dtIso: "2026-11-03T06:35:02-03:00",
    dMac: "INICIO DE VIAGEM",
    sentido: "Veículo -> Central",
  });
  const mid = syntheticMidFromDedupeKey(key);
  assert.equal(syntheticMidFromDedupeKey(key), mid);
  assert.ok(isSyntheticMid(mid));
  assert.ok(BigInt(mid) >= BigInt(SYNTHETIC_MID_BASE));
  assert.equal(isSyntheticMid("190660822430"), false);
});

test("normalizeXlsMacroRows: Macro + Evento senha/condutor, overlap e dedupe", () => {
  const serial = excelSerialFor(2026, 11, 3, 6, 35, 2);
  const rows: XlsMacroRawRow[] = [
    macroRow({ data: serial, descricao: "INICIO DE VIAGEM", placa: "AQU0A38 + ABC1D23" }),
    macroRow({ data: serial, descricao: "INICIO DE VIAGEM", placa: "AQU0A38" }), // dup interna
    macroRow({
      data: serial + 1,
      descricao: "FIM DE VIAGEM",
      tipoMensagem: "Status",
    }),
    macroRow({
      data: excelSerialFor(2026, 11, 30, 16, 0, 0),
      descricao: "FIM DE TRAJETO",
    }),
    macroRow({
      data: excelSerialFor(2026, 11, 3, 6, 30, 0),
      descricao: "Senha identificada, condutor CARLOS MANUEL FERNANDES LUIS",
      tipoMensagem: "Evento",
    }),
    macroRow({
      data: excelSerialFor(2026, 11, 3, 6, 31, 0),
      descricao: "Ignição ligada",
      tipoMensagem: "Evento",
    }),
    macroRow({
      data: excelSerialFor(2026, 11, 3, 6, 30, 0),
      descricao: "Senha identificada, condutor CARLOS MANUEL FERNANDES LUIS",
      tipoMensagem: "Evento",
    }), // dup login
  ];

  const { items, stats } = normalizeXlsMacroRows(rows, {
    skipFromIso: "2026-11-30T14:50:00-03:00",
  });

  assert.equal(stats.rowsMacro, 3);
  assert.equal(stats.rowsDriverLogin, 2);
  assert.equal(stats.internalDuplicates, 2); // 1 macro + 1 login
  assert.equal(stats.rowsSkippedOverlap, 1);
  assert.equal(stats.rowsAcceptedMacros, 1);
  assert.equal(stats.rowsAcceptedDriverLogins, 1);
  assert.equal(items.length, 2);
  const login = items.find((i) => i.kind === "driver_login");
  const macro = items.find((i) => i.kind === "macro");
  assert.equal(macro?.placa, "AQU0A38");
  assert.equal(macro?.tfrId, 1533260);
  assert.equal(macro?.uf, "SP");
  assert.equal(login?.motNome, "CARLOS MANUEL FERNANDES LUIS");
  assert.equal(login?.tfrId, null);
});

test("verifyImportBearer timing-safe e rate limit básico", () => {
  process.env.TC_IMPORT_SECRET = "import-test-secret-xyz";
  const okReq = new Request("http://localhost/api/import/history", {
    headers: { authorization: "Bearer import-test-secret-xyz" },
  });
  const badReq = new Request("http://localhost/api/import/history", {
    headers: { authorization: "Bearer wrong-secret" },
  });
  assert.equal(verifyImportBearer(okReq), true);
  assert.equal(verifyImportBearer(badReq), false);
  assert.equal(timingSafeEqualsSecret("a", "a"), true);

  // Rate limit should eventually trip (bucket isolado)
  let blocked = false;
  for (let i = 0; i < 50; i++) {
    const r = consumeImportRateLimit(5, "test-basic");
    if (!r.ok) {
      blocked = true;
      break;
    }
  }
  assert.equal(blocked, true);
  delete process.env.TC_IMPORT_SECRET;
});

test("rate limit: unauth baixo vs auth alto em buckets separados", () => {
  const unauthBucket = `test-unauth-${Date.now()}`;
  const authBucket = `test-auth-${Date.now()}`;

  let unauthBlockedAt = 0;
  for (let i = 1; i <= IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE + 5; i++) {
    const r = consumeImportRateLimit(IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE, unauthBucket);
    if (!r.ok) {
      unauthBlockedAt = i;
      assert.ok(r.retryAfterSec >= 1);
      break;
    }
  }
  assert.equal(unauthBlockedAt, IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE + 1);

  // Auth bucket must remain independent and allow far more than unauth
  let authOk = 0;
  for (let i = 0; i < IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE + 40; i++) {
    const r = consumeImportRateLimit(IMPORT_RATE_LIMIT_AUTH_PER_MINUTE, authBucket);
    if (r.ok) authOk += 1;
  }
  assert.equal(authOk, IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE + 40);
  assert.ok(IMPORT_RATE_LIMIT_AUTH_PER_MINUTE > IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE * 10);
});

test("CLI retry helpers: Retry-After, backoff e status retryable", () => {
  assert.equal(isRetryableImportStatus(429), true);
  assert.equal(isRetryableImportStatus(502), true);
  assert.equal(isRetryableImportStatus(503), true);
  assert.equal(isRetryableImportStatus(504), true);
  assert.equal(isRetryableImportStatus(400), false);
  assert.equal(isRetryableImportStatus(401), false);
  assert.equal(isRetryableImportStatus(500), false);

  assert.equal(parseRetryAfterSec("12", {}), 12);
  assert.equal(parseRetryAfterSec(null, { retryAfterSec: 7 }), 7);
  const now = Date.UTC(2026, 11, 8, 22, 0, 0);
  assert.equal(parseRetryAfterSec(new Date(now + 5_000).toUTCString(), {}, now), 5);
  assert.equal(parseRetryAfterSec(null, {}), null);

  assert.equal(computeImportBackoffMs(1, 3, { jitterMs: 0 }), 3000);
  assert.equal(computeImportBackoffMs(1, null, { jitterMs: 0, baseMs: 1000 }), 1000);
  assert.equal(computeImportBackoffMs(4, null, { jitterMs: 0, baseMs: 1000 }), 8000);
  assert.equal(
    computeImportBackoffMs(20, null, { jitterMs: 0, baseMs: 1000, maxMs: 30_000 }),
    30_000
  );
});

test("upsert import + ledger + skipFrom contínuo (PGlite)", async () => {
  await sql(
    `INSERT INTO tc_vehicles (vei_id, placa, status_espelhamento)
     VALUES (86196001, 'IMP1A01', 'ativo')
     ON CONFLICT (vei_id) DO UPDATE SET placa = EXCLUDED.placa`
  );

  // Simulate CB message already collected
  await sql(
    `INSERT INTO tc_messages (
       m_id, vei_id, dt, tp_msg, evt54, evt59, m_log, evt_json, source
     ) VALUES (
       190660822431, 86196001, '2026-11-30T14:50:02-03:00', 3, FALSE, FALSE, FALSE, '{}'::jsonb, 'cb'
     )
     ON CONFLICT (m_id) DO NOTHING`
  );

  const skipFrom = await getContinuousCollectionSkipFromIso();
  assert.ok(skipFrom);

  const key = buildMacroDedupeKey({
    placa: "IMP1A01",
    dtIso: "2026-11-10T08:00:00-03:00",
    dMac: "INICIO DE VIAGEM",
    sentido: "Veículo -> Central",
  });
  const item = {
    kind: "macro" as const,
    dedupeKey: key,
    mId: syntheticMidFromDedupeKey(key),
    placa: "IMP1A01",
    dtIso: "2026-11-10T08:00:00-03:00",
    dMac: "INICIO DE VIAGEM",
    tfrId: 1533260,
    sentido: "Veículo -> Central",
    lat: -22.9,
    lon: -48.4,
    mun: "BOTUCATU",
    uf: "SP",
    rua: "Rua Teste",
    odm: 1000,
    mLog: false,
    motNome: null,
  };

  const first = await upsertImportedMacrosBatch([item]);
  assert.equal(first.inserted, 1);
  const second = await upsertImportedMacrosBatch([item]);
  assert.equal(second.inserted, 0);

  // Mesmo conteúdo já no CB (m_id real, dedupe_key NULL) NÃO pode duplicar via XLS.
  const cbTwinKey = buildMacroDedupeKey({
    placa: "IMP1A01",
    dtIso: "2026-11-30T14:50:02-03:00",
    dMac: "FIM DE VIAGEM",
    sentido: "Veículo -> Central",
  });
  await sql(
    `UPDATE tc_messages
     SET d_mac = 'FIM DE VIAGEM', tp_msg = 3
     WHERE m_id = 190660822431`
  );
  const cbTwin = {
    kind: "macro" as const,
    dedupeKey: cbTwinKey,
    mId: syntheticMidFromDedupeKey(cbTwinKey),
    placa: "IMP1A01",
    dtIso: "2026-11-30T14:50:02-03:00",
    dMac: "FIM DE VIAGEM",
    tfrId: 1533261,
    sentido: "Veículo -> Central",
    lat: -22.9,
    lon: -48.4,
    mun: "BOTUCATU",
    uf: "SP",
    rua: "Rua Teste",
    odm: 1001,
    mLog: false,
    motNome: null,
  };
  const againstCb = await upsertImportedMacrosBatch([cbTwin]);
  assert.equal(againstCb.inserted, 0);
  const twinCount = await sql<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM tc_messages
     WHERE vei_id = 86196001 AND dt = '2026-11-30T14:50:02-03:00'::timestamptz
       AND upper(trim(d_mac)) = 'FIM DE VIAGEM'`
  );
  assert.equal(twinCount[0]?.c, "1");


  const loginDedupe = buildDriverLoginDedupeKey({
    placa: "IMP1A01",
    dtIso: "2026-11-10T07:55:00-03:00",
    motNome: "JOAO TESTE",
    sentido: "Veículo -> Central",
  });
  const loginItem = {
    kind: "driver_login" as const,
    dedupeKey: loginDedupe,
    mId: syntheticMidFromDedupeKey(loginDedupe),
    placa: "IMP1A01",
    dtIso: "2026-11-10T07:55:00-03:00",
    dMac: "Senha identificada, condutor JOAO TESTE",
    tfrId: null,
    sentido: "Veículo -> Central",
    lat: -22.9,
    lon: -48.4,
    mun: "BOTUCATU",
    uf: "SP",
    rua: "Rua Teste",
    odm: 1000,
    mLog: false,
    motNome: "JOAO TESTE",
  };
  const loginIns = await upsertImportedMacrosBatch([loginItem]);
  assert.equal(loginIns.inserted, 1);
  const loginRow = await sql<{ evt59: boolean; mot_nome: string | null; tp_msg: string }>(
    `SELECT evt59, mot_nome, tp_msg::text FROM tc_messages WHERE dedupe_key = $1`,
    [loginDedupe]
  );
  assert.equal(loginRow[0]?.evt59, true);
  assert.equal(loginRow[0]?.mot_nome, "JOAO TESTE");
  assert.equal(Number(loginRow[0]?.tp_msg), 2);
  assert.equal(
    parseSenhaIdentificadaCondutor("Senha identificada, condutor CARLOS MANUEL"),
    "CARLOS MANUEL"
  );

  await markImportFileDone(
    {
      sha256: "a".repeat(64),
      relativePath: "11.2026 - teste - IMP1A01.xls",
      byteSize: 1234,
      placa: "IMP1A01",
      rowsTotal: 10,
      rowsMacros: 1,
      periodStartIso: "2026-11-10T08:00:00-03:00",
      periodEndIso: "2026-11-10T08:00:00-03:00",
    },
    { rowsInserted: 1, rowsSkipped: 0 }
  );

  const ledger = await sql<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM tc_import_files WHERE file_sha256 = $1`,
    ["a".repeat(64)]
  );
  assert.equal(ledger[0]?.c, "1");

  const stored = await sql<{ source: string; dedupe_key: string | null }>(
    `SELECT source, dedupe_key FROM tc_messages WHERE m_id = $1::bigint`,
    [item.mId]
  );
  assert.equal(stored[0]?.source, "xls_import");
  assert.equal(stored[0]?.dedupe_key, key);
});
