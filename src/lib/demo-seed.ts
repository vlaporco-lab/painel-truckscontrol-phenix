import { sql } from "./db";
import { PHENIX_17_MACROS, PHENIX_MAIN_GROUP_ID } from "./phenix-macros";
import { formatIsoBrt } from "./date-brt";

const DEMO_ACCESSORIES = [
  { acvId: 2, descricao: "Kit Básico / Rastreador" },
  { acvId: 4, descricao: "Sensor da Porta do Motorista" },
  { acvId: 5, descricao: "Sensor da Porta do Carona" },
  { acvId: 66, descricao: "Teclado TV5 (Texto Livre)" },
  { acvId: 48, descricao: "Terminal Satélite IDP" },
  { acvId: 51, descricao: "Bloqueador Eletrônico" },
  { acvId: 109, descricao: "Sensor de Painel de Embutir" },
  { acvId: 97, descricao: "Aplicativo Fleet Drive" },
  { acvId: 65, descricao: "Sensor de Painel Adesivado" },
  { acvId: 73, descricao: "BPC - Block Power Codificado" },
  { acvId: 46, descricao: "Setas Instaladas" },
  { acvId: 6, descricao: "Sensor de Desengate 1" },
  { acvId: 1, descricao: "Botão de Pânico Adicional" },
  { acvId: 33, descricao: "FMS - Original" },
  { acvId: 12, descricao: "Sensor de Desengate 2" },
  { acvId: 17, descricao: "Teclado Alfa-Numérico (Texto Livre)" },
  { acvId: 9, descricao: "Sensor de Temperatura 1" },
  { acvId: 96, descricao: "Connect Bus" },
];

const DEMO_MACRO_GROUPS = [
  { tgrId: 387, nm: "PADRAO Trucks Control CV TG v1.0", dGrupo: "Padrão Central -> Veículo", tp: "1" },
  { tgrId: 76242, nm: "PHENIX 2025 2.0", dGrupo: "AQUARIUN", tp: "2" },
  { tgrId: 73166, nm: "PHENIX 2025 DOIS ENGATES", dGrupo: "JORNADA AQUARIUN", tp: "2" },
  { tgrId: 76240, nm: "PHENIX 2025 S/ENGATE 2.0", dGrupo: "AQUARIUN", tp: "2" },
  { tgrId: 76094, nm: "PHENIX 2026 TERCEIRO", dGrupo: "JORNADA AQUARIUN", tp: "2" },
  { tgrId: 73181, nm: "PHENIX 2025 BAU BLOQUEADO", dGrupo: "AQUARIUN", tp: "2" },
  { tgrId: 76237, nm: "PHENIX 2026 KM 110 - 2.0", dGrupo: "AQUARIUN", tp: "2" },
];

interface DemoTruckSpec {
  veiId: number;
  placa: string;
  eqp: string;
  motId: number;
  motNome: string;
  tgrId: number;
  fms: boolean;
  valEspelhamento: string;
  baseOdm: number;
  corridor: {
    mun: string;
    uf: string;
    rua: string;
    lat: number;
    lon: number;
    destino: string;
  };
  profile: "moving" | "idle_high" | "idle_now" | "off_rest" | "off_meal" | "no_signal";
}

// 100% fictional/sanitized fleet inspired by Round 3 Phenix operational corridors (zero real PII)
const DEMO_ACTIVE_TRUCKS: DemoTruckSpec[] = [
  {
    veiId: 86101,
    placa: "PHX1A01",
    eqp: "55",
    motId: 340101,
    motNome: "A*** V*** P***",
    tgrId: 76242,
    fms: true,
    valEspelhamento: "30/11/2027",
    baseOdm: 191400,
    corridor: { mun: "SÃO MANUEL", uf: "SP", rua: "Rodovia Marechal Rondon (SP-300)", lat: -22.7329, lon: -48.6172, destino: "BAURU" },
    profile: "idle_now",
  },
  {
    veiId: 86102,
    placa: "PHX2B14",
    eqp: "55",
    motId: 340102,
    motNome: "K*** A*** N***",
    tgrId: 76242,
    fms: true,
    valEspelhamento: "30/11/2027",
    baseOdm: 208120,
    corridor: { mun: "TAUBATÉ", uf: "SP", rua: "Rodovia Presidente Dutra (BR-116)", lat: -23.0522, lon: -45.6235, destino: "TTE" },
    profile: "moving",
  },
  {
    veiId: 86103,
    placa: "PHX3C22",
    eqp: "35",
    motId: 340103,
    motNome: "E*** I*** D*** O***",
    tgrId: 76242,
    fms: false,
    valEspelhamento: "30/11/2027",
    baseOdm: 319420,
    corridor: { mun: "BOTUCATU", uf: "SP", rua: "Rodovia Castello Branco (SP-280)", lat: -22.8858, lon: -48.4450, destino: "CAIO" },
    profile: "moving",
  },
  {
    veiId: 86104,
    placa: "PHX4D35",
    eqp: "55",
    motId: 340104,
    motNome: "M*** R*** S***",
    tgrId: 76242,
    fms: true,
    valEspelhamento: "30/11/2027",
    baseOdm: 145800,
    corridor: { mun: "CAMPINAS", uf: "SP", rua: "Rodovia Anhanguera (SP-330)", lat: -22.9056, lon: -47.0608, destino: "CPS" },
    profile: "idle_high",
  },
  {
    veiId: 86105,
    placa: "PHX5E48",
    eqp: "55",
    motId: 340105,
    motNome: "R*** F*** C***",
    tgrId: 73166,
    fms: true,
    valEspelhamento: "18/12/2026",
    baseOdm: 412300,
    corridor: { mun: "CURITIBA", uf: "PR", rua: "Contorno Leste (BR-116)", lat: -25.4950, lon: -49.2180, destino: "CWB" },
    profile: "moving",
  },
  {
    veiId: 86106,
    placa: "PHX6F59",
    eqp: "35",
    motId: 340106,
    motNome: "J*** L*** M***",
    tgrId: 76242,
    fms: false,
    valEspelhamento: "30/11/2027",
    baseOdm: 274900,
    corridor: { mun: "SOROCABA", uf: "SP", rua: "Rodovia Raposo Tavares (SP-270)", lat: -23.5015, lon: -47.4526, destino: "SOD" },
    profile: "idle_now",
  },
  {
    veiId: 86107,
    placa: "PHX7G63",
    eqp: "54",
    motId: 340107,
    motNome: "D*** S*** T***",
    tgrId: 76242,
    fms: false,
    valEspelhamento: "30/11/2027",
    baseOdm: 188210,
    corridor: { mun: "GUARULHOS", uf: "SP", rua: "Rodovia Fernão Dias (BR-381)", lat: -23.4543, lon: -46.5337, destino: "GRU" },
    profile: "off_rest",
  },
  {
    veiId: 86108,
    placa: "PHX8H71",
    eqp: "55",
    motId: 340108,
    motNome: "L*** G*** B***",
    tgrId: 76242,
    fms: true,
    valEspelhamento: "30/11/2027",
    baseOdm: 96450,
    corridor: { mun: "BAURU", uf: "SP", rua: "Rodovia Comandante João Ribeiro de Barros", lat: -22.3145, lon: -49.0587, destino: "BAU" },
    profile: "moving",
  },
  {
    veiId: 86109,
    placa: "PHX9I82",
    eqp: "35",
    motId: 340109,
    motNome: "F*** H*** A***",
    tgrId: 76240,
    fms: false,
    valEspelhamento: "20/12/2026",
    baseOdm: 356700,
    corridor: { mun: "JUNDIAÍ", uf: "SP", rua: "Rodovia dos Bandeirantes (SP-348)", lat: -23.1857, lon: -46.8978, destino: "JDI" },
    profile: "idle_high",
  },
  {
    veiId: 86110,
    placa: "PHT1J10",
    eqp: "55",
    motId: 340110,
    motNome: "C*** P*** N***",
    tgrId: 76242,
    fms: false,
    valEspelhamento: "30/11/2027",
    baseOdm: 229800,
    corridor: { mun: "POUSO ALEGRE", uf: "MG", rua: "Rodovia Fernão Dias (BR-381)", lat: -22.2300, lon: -45.9364, destino: "BHE" },
    profile: "moving",
  },
  {
    veiId: 86111,
    placa: "PHT2K21",
    eqp: "35",
    motId: 340111,
    motNome: "W*** O*** R***",
    tgrId: 76242,
    fms: false,
    valEspelhamento: "30/11/2027",
    baseOdm: 301150,
    corridor: { mun: "RIBEIRÃO PRETO", uf: "SP", rua: "Anel Viário Sul (SP-322)", lat: -21.1704, lon: -47.8103, destino: "RAO" },
    profile: "off_meal",
  },
  {
    veiId: 86112,
    placa: "PHT3L32",
    eqp: "55",
    motId: 340112,
    motNome: "T*** C*** D***",
    tgrId: 76242,
    fms: true,
    valEspelhamento: "30/11/2027",
    baseOdm: 175600,
    corridor: { mun: "SÃO JOSÉ DOS CAMPOS", uf: "SP", rua: "Via Dutra Km 148", lat: -23.2237, lon: -45.9009, destino: "SJC" },
    profile: "idle_now",
  },
  {
    veiId: 86113,
    placa: "PHT4M43",
    eqp: "35",
    motId: 340113,
    motNome: "G*** E*** V***",
    tgrId: 76094,
    fms: false,
    valEspelhamento: "30/11/2027",
    baseOdm: 263900,
    corridor: { mun: "PONTA GROSSA", uf: "PR", rua: "Rodovia do Café (BR-376)", lat: -25.0916, lon: -50.1668, destino: "PGZ" },
    profile: "moving",
  },
  {
    veiId: 86114,
    placa: "PHT5N54",
    eqp: "54",
    motId: 340114,
    motNome: "P*** R*** L***",
    tgrId: 76242,
    fms: false,
    valEspelhamento: "30/11/2027",
    baseOdm: 441200,
    corridor: { mun: "LIMEIRA", uf: "SP", rua: "Rodovia Washington Luís (SP-310)", lat: -22.5647, lon: -47.4017, destino: "LIM" },
    profile: "off_rest",
  },
  {
    veiId: 86115,
    placa: "PHT6P65",
    eqp: "55",
    motId: 340115,
    motNome: "V*** M*** F***",
    tgrId: 76237,
    fms: true,
    valEspelhamento: "30/11/2027",
    baseOdm: 128400,
    corridor: { mun: "EXTREMA", uf: "MG", rua: "Rodovia Fernão Dias Km 942", lat: -22.8547, lon: -46.3183, destino: "EXT" },
    profile: "idle_high",
  },
  {
    veiId: 86116,
    placa: "PHT7Q76",
    eqp: "35",
    motId: 340116,
    motNome: "S*** D*** G***",
    tgrId: 76242,
    fms: false,
    valEspelhamento: "30/11/2027",
    baseOdm: 389000,
    corridor: { mun: "BOTUCATU", uf: "SP", rua: "Pátio Operacional Phenix", lat: -22.9111, lon: -48.4599, destino: "BTC" },
    profile: "no_signal",
  },
  {
    veiId: 86117,
    placa: "PHT8R87",
    eqp: "55",
    motId: 340117,
    motNome: "N*** B*** K***",
    tgrId: 76242,
    fms: false,
    valEspelhamento: "30/11/2027",
    baseOdm: 215000,
    corridor: { mun: "ITAPETININGA", uf: "SP", rua: "Rodovia Raposo Tavares Km 165", lat: -23.5917, lon: -48.0531, destino: "ITP" },
    profile: "moving",
  },
  {
    veiId: 86118,
    placa: "PHT9S98",
    eqp: "55",
    motId: 340118,
    motNome: "H*** T*** C***",
    tgrId: 73181,
    fms: true,
    valEspelhamento: "30/11/2027",
    baseOdm: 162300,
    corridor: { mun: "UBERLÂNDIA", uf: "MG", rua: "Anel Viário Ayrton Senna (BR-050)", lat: -18.9186, lon: -48.2772, destino: "UDI" },
    profile: "off_meal",
  },
];

const DEMO_PENDING_TRUCKS = [
  { veiId: 382204, placa: "RHJ9I41", valEspelhamento: "30/11/2027" },
  { veiId: 382205, placa: "PND1A12", valEspelhamento: "30/11/2027" },
  { veiId: 382206, placa: "PND2B23", valEspelhamento: "30/11/2027" },
  { veiId: 382207, placa: "PND3C34", valEspelhamento: "30/11/2027" },
  { veiId: 382208, placa: "PND4D45", valEspelhamento: "15/12/2026" },
  { veiId: 382209, placa: "PND5E56", valEspelhamento: "30/11/2027" },
];

const globalDemo = globalThis as unknown as { __tcDemoSeeded?: boolean };

export async function ensureDemoDataSeeded(): Promise<void> {
  if (globalDemo.__tcDemoSeeded) {
    const check = await sql<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM tc_vehicles");
    if (Number(check[0]?.cnt ?? "0") > 0) return;
  }

  const existing = await sql<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM tc_vehicles");
  if (Number(existing[0]?.cnt ?? "0") > 0) {
    globalDemo.__tcDemoSeeded = true;
    return;
  }

  // 1. Accessories catalog
  for (const acc of DEMO_ACCESSORIES) {
    await sql(
      `INSERT INTO tc_accessories_catalog (acv_id, descricao)
       VALUES ($1, $2)
       ON CONFLICT (acv_id) DO UPDATE SET descricao = EXCLUDED.descricao`,
      [acc.acvId, acc.descricao]
    );
  }

  // 2. Macro groups
  for (const g of DEMO_MACRO_GROUPS) {
    await sql(
      `INSERT INTO tc_macro_groups (tgr_id, nm, d_grupo, tp, emb, tec)
       VALUES ($1, $2, $3, $4, '1', '1')
       ON CONFLICT (tgr_id) DO UPDATE SET nm = EXCLUDED.nm, d_grupo = EXCLUDED.d_grupo`,
      [g.tgrId, g.nm, g.dGrupo, g.tp]
    );
  }

  // 3. Official 17 Phenix 2025 2.0 macro items
  for (const item of PHENIX_17_MACROS) {
    await sql(
      `INSERT INTO tc_macro_items (tfr_id, tgr_id, cod, nm, funcao_jornada, tp, dir, exc)
       VALUES ($1, $2, $3, $4, $5, '2', '0', FALSE)
       ON CONFLICT (tfr_id) DO UPDATE SET nm = EXCLUDED.nm, funcao_jornada = EXCLUDED.funcao_jornada`,
      [item.tfrId, item.tgrId, item.cod, item.nm, item.funcaoJornada]
    );
  }

  // 4. Active & Pending Vehicles
  for (let idx = 0; idx < DEMO_ACTIVE_TRUCKS.length; idx++) {
    const t = DEMO_ACTIVE_TRUCKS[idx];
    const accIds = [2, 4, 5, 66, 48];
    if (idx % 2 === 0) accIds.push(51, 97, 109);
    if (idx % 3 === 0) accIds.push(6, 46, 73);
    if (t.fms) accIds.push(33);
    if (idx === 0) accIds.push(9, 96);

    await sql(
      `INSERT INTO tc_vehicles (
         vei_id, placa, eqp, vs, t_mac, t_cmd, mot_atual, val_espelhamento,
         v_manut, ativo_vc_tgr_id, ativo_cv_tgr_id, fms_ativo, acessorios_json,
         status_espelhamento, prop_nome
       )
       VALUES ($1, $2, $3, '7.4', TRUE, FALSE, $4, $5, 0, $6, 387, $7, $8::jsonb, 'ativo', 'PHENIX COM. LOC. LOG. SERVICOS & TRANSP. LTDA')
       ON CONFLICT (vei_id) DO NOTHING`,
      [
        t.veiId,
        t.placa,
        t.eqp,
        t.motNome,
        t.valEspelhamento,
        t.tgrId,
        t.fms,
        JSON.stringify(accIds),
      ]
    );
  }

  for (const p of DEMO_PENDING_TRUCKS) {
    await sql(
      `INSERT INTO tc_vehicles (
         vei_id, placa, t_mac, t_cmd, val_espelhamento, v_manut,
         status_espelhamento, prop_nome
       )
       VALUES ($1, $2, FALSE, FALSE, $3, 0, 'pendente', 'PHENIX COM. LOC. LOG. SERVICOS & TRANSP. LTDA')
       ON CONFLICT (vei_id) DO NOTHING`,
      [p.veiId, p.placa, p.valEspelhamento]
    );
  }

  // 5. Realistic messages covering last 36 hours (including today & yesterday)
  const nowMs = Date.now();
  let mIdSeq = 190665000000;

  for (let tIdx = 0; tIdx < DEMO_ACTIVE_TRUCKS.length; tIdx++) {
    const t = DEMO_ACTIVE_TRUCKS[tIdx];
    const startOffsetMin = t.profile === "no_signal" ? 260 : 4;
    let odm = t.baseOdm;

    // Driver login event (evt59) ~5h ago
    const loginTime = new Date(nowMs - (300 + tIdx * 4) * 60_000);
    mIdSeq += 17;
    await sql(
      `INSERT INTO tc_messages (
         m_id, vei_id, dt, dt_inc, tp_msg, ori, lat, lon, mun, uf, rua,
         vel, evt4, odm, rpm, bat, mot_id, mot_nome, evt54, evt59, m_log, evt_json
       ) VALUES ($1,$2,$3,$3,1,5,$4,$5,$6,$7,$8,0,1,$9,$10,27.8,$11,$12,FALSE,TRUE,FALSE,'{"evt59":true}'::jsonb)
       ON CONFLICT (m_id) DO NOTHING`,
      [
        mIdSeq,
        t.veiId,
        formatIsoBrt(loginTime),
        t.corridor.lat,
        t.corridor.lon,
        t.corridor.mun,
        t.corridor.uf,
        t.corridor.rua,
        odm,
        t.fms ? 650 : null,
        t.motId,
        t.motNome,
      ]
    );

    // Macro 1: INICIO DE VIAGEM (4h45m ago)
    const startTripTime = new Date(nowMs - (285 + tIdx * 3) * 60_000);
    mIdSeq += 23;
    await sql(
      `INSERT INTO tc_messages (
         m_id, vei_id, dt, dt_inc, tp_msg, ori, lat, lon, mun, uf, rua,
         vel, evt4, odm, mot_id, mot_nome, tfr_id, d_mac, evt54, evt59, m_log
       ) VALUES ($1,$2,$3,$3,3,5,$4,$5,$6,$7,$8,NULL,NULL,$9,$10,$11,1533260,$12,FALSE,FALSE,FALSE)
       ON CONFLICT (m_id) DO NOTHING`,
      [
        mIdSeq,
        t.veiId,
        formatIsoBrt(startTripTime),
        t.corridor.lat,
        t.corridor.lon,
        t.corridor.mun,
        t.corridor.uf,
        t.corridor.rua,
        odm,
        t.motId,
        t.motNome,
        `INICIO DE VIAGEM\n ENVIAR SEMPRE QUE FOR COMECAR UMA ROTA\n DESTINO:${t.corridor.destino}\n KM:${odm}\n TRAJETO:RODOVIARIO`,
      ]
    );

    // Generate 28 telemetry points spaced every ~8 minutes for each truck (today)
    const totalPoints = 28;
    for (let step = totalPoints; step >= 0; step--) {
      const minutesAgo = startOffsetMin + step * 8;
      const pointTime = new Date(nowMs - minutesAgo * 60_000);
      let vel = 0;
      let evt4 = 1;
      let evt54 = false;

      if (t.profile === "moving") {
        if (step >= 20 && step <= 23) {
          vel = 0;
          evt4 = 1;
        } else {
          vel = 68 + ((tIdx * 7 + step * 5) % 21);
          evt4 = 1;
          odm += Math.round((vel * 8) / 60);
        }
      } else if (t.profile === "idle_high") {
        if (step <= 14) {
          vel = 0;
          evt4 = 1;
          if (step === 6 || step === 2) evt54 = true;
        } else {
          vel = 62 + ((tIdx * 3 + step * 4) % 18);
          evt4 = 1;
          odm += Math.round((vel * 8) / 60);
        }
      } else if (t.profile === "idle_now") {
        if (step <= 8) {
          vel = 0;
          evt4 = 1;
          if (step === 3) evt54 = true;
        } else {
          vel = 72 + ((step * 3) % 14);
          evt4 = 1;
          odm += Math.round((vel * 8) / 60);
        }
      } else if (t.profile === "off_rest" || t.profile === "off_meal") {
        if (step <= 10) {
          vel = 0;
          evt4 = 0;
        } else if (step <= 14) {
          vel = 0;
          evt4 = 1;
        } else {
          vel = 65 + ((step * 4) % 17);
          evt4 = 1;
          odm += Math.round((vel * 8) / 60);
        }
      } else {
        // no_signal: parked earlier, no recent messages
        vel = 0;
        evt4 = 0;
      }

      const latJitter = ((totalPoints - step) * 0.004 * (tIdx % 2 === 0 ? 1 : -1));
      const lonJitter = ((totalPoints - step) * 0.003 * (tIdx % 3 === 0 ? 1 : -1));
      const rpm = t.fms ? (evt4 === 0 ? 0 : vel > 0 ? 1320 + (vel % 18) * 15 : 640) : null;
      const bat = evt4 === 1 ? 28.1 : 23.6;

      mIdSeq += 11;
      await sql(
        `INSERT INTO tc_messages (
           m_id, vei_id, dt, dt_inc, tp_msg, ori, lat, lon, mun, uf, rua,
           vel, evt4, odm, rpm, bat, evt54, evt59, m_log, evt_json
         ) VALUES ($1,$2,$3,$3,$4,5,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,FALSE,FALSE,$16::jsonb)
         ON CONFLICT (m_id) DO NOTHING`,
        [
          mIdSeq,
          t.veiId,
          formatIsoBrt(pointTime),
          evt54 ? 1 : 2,
          Number((t.corridor.lat + latJitter).toFixed(4)),
          Number((t.corridor.lon + lonJitter).toFixed(4)),
          t.corridor.mun,
          t.corridor.uf,
          t.corridor.rua,
          vel,
          evt4,
          odm,
          rpm,
          bat,
          evt54,
          JSON.stringify(evt54 ? { evt54: true } : {}),
        ]
      );
    }

    // Recent journey macro reflecting current state
    const lastMacroMinAgo = t.profile === "no_signal" ? 270 : 18 + (tIdx % 5) * 9;
    const lastMacroTime = new Date(nowMs - lastMacroMinAgo * 60_000);
    let macroTfrId = 1533267; // REINICIO DE VIAGEM
    let macroDMac = `REINICIO DE VIAGEM\n DESTINO:${t.corridor.destino}\n KM:${odm}\n TRAJETO:PRINCIPAL`;

    if (t.profile === "idle_now") {
      macroTfrId = 1533263; // CARREGAMENTO (Início de Jornada)
      macroDMac = `CARREGAMENTO\n LOCAL:DOCA 0${(tIdx % 4) + 1}\n KM:${odm}\n HORA:11:30`;
    } else if (t.profile === "idle_high") {
      macroTfrId = 1533265; // DESCARREGAMENTO (Início de Jornada)
      macroDMac = `DESCARREGAMENTO\n DESTINO:${t.corridor.destino}\n KM:${odm}\n LOCAL:PATIO CLIENTE`;
    } else if (t.profile === "off_rest") {
      macroTfrId = 1533269; // PARADA DE DIRECAO CONTINUA 30 MINUTOS (Início de Descanso)
      macroDMac = `PARADA DE DIRECAO CONTINUA 30 MIN\n QUANDO COMPLETAR 05:30 ENVIAR MACRO DE\n PARADA\n LOCAL:POSTO GRAAL\n HORA:10:45`;
    } else if (t.profile === "off_meal") {
      macroTfrId = 1533270; // PARADA PARA ALIMENTACAO (Início de Refeição)
      macroDMac = `PARADA PARA ALIMENTACAO\n LOCAL:RESTAURANTE RODOVIA\n KM:${odm}\n HORA:12:00`;
    } else if (t.profile === "no_signal") {
      macroTfrId = 1533272; // PERNOITE (Início de Interjornada)
      macroDMac = `PERNOITE\n LOCAL:BASE BOTUCATU\n KM:${odm}`;
    }

    mIdSeq += 19;
    await sql(
      `INSERT INTO tc_messages (
         m_id, vei_id, dt, dt_inc, tp_msg, ori, lat, lon, mun, uf, rua,
         vel, evt4, odm, mot_id, mot_nome, tfr_id, d_mac, evt54, evt59, m_log
       ) VALUES ($1,$2,$3,$3,3,5,$4,$5,$6,$7,$8,NULL,NULL,$9,$10,$11,$12,$13,FALSE,FALSE,FALSE)
       ON CONFLICT (m_id) DO NOTHING`,
      [
        mIdSeq,
        t.veiId,
        formatIsoBrt(lastMacroTime),
        t.corridor.lat,
        t.corridor.lon,
        t.corridor.mun,
        t.corridor.uf,
        t.corridor.rua,
        odm,
        t.motId,
        t.motNome,
        macroTfrId,
        macroDMac,
      ]
    );

    // Also seed yesterday slice for each truck so "Ontem" and "Últimos 7 dias" presets show rich history
    const yBase = nowMs - 24 * 60 * 60_000;
    let yOdm = Math.max(1000, t.baseOdm - 280);
    for (let yStep = 6; yStep >= 0; yStep--) {
      const yTime = new Date(yBase - yStep * 10 * 60_000);
      const isIdle = yStep <= 2;
      const yVel = isIdle ? 0 : 74 + (tIdx % 12);
      if (!isIdle) yOdm += 12;
      mIdSeq += 7;
      await sql(
        `INSERT INTO tc_messages (
           m_id, vei_id, dt, dt_inc, tp_msg, ori, lat, lon, mun, uf, rua,
           vel, evt4, odm, rpm, bat, evt54, evt59, m_log
         ) VALUES ($1,$2,$3,$3,2,5,$4,$5,$6,$7,$8,$9,1,$10,$11,28.0,$12,FALSE,FALSE)
         ON CONFLICT (m_id) DO NOTHING`,
        [
          mIdSeq,
          t.veiId,
          formatIsoBrt(yTime),
          t.corridor.lat,
          t.corridor.lon,
          t.corridor.mun,
          t.corridor.uf,
          t.corridor.rua,
          yVel,
          yOdm,
          t.fms ? (isIdle ? 650 : 1380) : null,
          isIdle && yStep === 1 && tIdx % 3 === 0,
        ]
      );
    }
  }

  // 6. Sync state entries for Health tab visibility
  const nowIso = formatIsoBrt(new Date(nowMs));
  const endpointsMeta = [
    { ep: "RequestMensagemCB", mid: mIdSeq, count: 684, dur: 412, status: "demo_ok" },
    { ep: "RequestVeiculo", mid: 1, count: DEMO_ACTIVE_TRUCKS.length, dur: 215, status: "demo_ok" },
    { ep: "RequestEspelhamentoPendenteVeiculo", mid: 1, count: DEMO_PENDING_TRUCKS.length, dur: 198, status: "demo_ok" },
    { ep: "RequestAcessorioVeiculo", mid: 1, count: 146, dur: 204, status: "demo_ok" },
    { ep: "RequestGrupoMacroEmbarcado", mid: 1, count: DEMO_ACTIVE_TRUCKS.length, dur: 185, status: "demo_ok" },
    { ep: "RequestGrupoMacro", mid: 1, count: DEMO_MACRO_GROUPS.length, dur: 162, status: "demo_ok" },
    { ep: "RequestItemMacro", mid: 1, count: PHENIX_17_MACROS.length, dur: 245, status: "demo_ok" },
    { ep: "RequestDataHoraServidor", mid: 1, count: 1, dur: 110, status: "demo_ok" },
  ];

  for (const e of endpointsMeta) {
    await sql(
      `INSERT INTO tc_sync_state (
         endpoint, ultimo_mid, last_sync_at, last_status, last_duration_ms, last_record_count,
         meta_json, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW())
       ON CONFLICT (endpoint) DO NOTHING`,
      [
        e.ep,
        e.mid,
        nowIso,
        e.status,
        e.dur,
        e.count,
        JSON.stringify({ mainGroupId: PHENIX_MAIN_GROUP_ID }),
      ]
    );
  }

  globalDemo.__tcDemoSeeded = true;
}
