import { gunzipSync } from "node:zlib";
import { unzipSync } from "fflate";
import { XMLParser } from "fast-xml-parser";
import { resolveJourneyFunction } from "./phenix-macros";
import type { JourneyFunction } from "./types";

export const TRUCKSCONTROL_ENDPOINT = "https://webservice.newrastreamentoonline.com.br";

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  trimValues: true,
});

export interface TrucksControlCredentials {
  login: string;
  senha: string;
}

export function getTrucksControlCredentials(): TrucksControlCredentials | null {
  const login = process.env.TC_LOGIN?.trim() ?? "";
  const senha = process.env.TC_SENHA?.trim() ?? "";
  if (!login || !senha) return null;
  return { login, senha };
}

export function isLiveTrucksControlConfigured(): boolean {
  return getTrucksControlCredentials() !== null;
}

export class TrucksControlApiError extends Error {
  readonly code: string;
  readonly endpoint: string;

  constructor(endpoint: string, code: string, message: string) {
    super(message);
    this.name = "TrucksControlApiError";
    this.endpoint = endpoint;
    this.code = code;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function decodeXmlBytes(bytes: Uint8Array): string {
  const asciiHead = Buffer.from(bytes.subarray(0, Math.min(200, bytes.length))).toString("latin1");
  const isLatin1 = /encoding=["']iso-8859-1["']/i.test(asciiHead);
  return Buffer.from(bytes)
    .toString(isLatin1 ? "latin1" : "utf8")
    .replace(/^\uFEFF/, "");
}

/**
 * Extracts XML string strictly by magic bytes (never trusts Content-Type: text/html):
 * - ZIP: PK\x03\x04
 * - GZIP: \x1f\x8b
 * - Plain XML otherwise
 */
export function extractXmlFromBuffer(buf: Buffer): { xml: string; format: "zip" | "gzip" | "plain_xml" } {
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const entries = unzipSync(new Uint8Array(buf));
    const names = Object.keys(entries);
    if (names.length === 0) {
      throw new Error("Resposta ZIP vazia do WebService TrucksControl.");
    }
    const xmlEntryName = names.find((n) => n.toLowerCase().endsWith(".xml")) ?? names[0];
    return {
      xml: decodeXmlBytes(entries[xmlEntryName]),
      format: "zip",
    };
  }

  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    const unzipped = gunzipSync(buf);
    return {
      xml: decodeXmlBytes(unzipped),
      format: "gzip",
    };
  }

  return {
    xml: decodeXmlBytes(buf),
    format: "plain_xml",
  };
}

export function parseBrFloat(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s) return null;
  const num = Number(s.replace(",", "."));
  return Number.isFinite(num) ? num : null;
}

export function parseTcInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s) return null;
  const num = Number.parseInt(s, 10);
  return Number.isFinite(num) ? num : null;
}

export function parseTcBool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    return lower === "true" || lower === "1" || lower === "sim";
  }
  return false;
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function strOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s.length > 0 ? s : null;
}

/**
 * Strictly READ-ONLY allowlist of TrucksControl XML request root tags.
 * All write, dispatch, command, or mirroring-acceptance endpoints are
 * structurally excluded by this union type and impossible to invoke.
 */
type ReadOnlyRequestTag =
  | "RequestDataHoraServidor"
  | "RequestVeiculo"
  | "RequestEspelhamentoPendenteVeiculo"
  | "RequestAcessorio"
  | "RequestAcessorioVeiculo"
  | "RequestGrupoMacro"
  | "RequestItemMacro"
  | "RequestGrupoMacroEmbarcado"
  | "RequestMensagemCB";

async function postReadOnlyXml(
  tag: ReadOnlyRequestTag,
  extraBodyXml = "",
  timeoutMs = 25000
): Promise<{ parsed: Record<string, unknown>; durationMs: number; format: string }> {
  const creds = getTrucksControlCredentials();
  if (!creds) {
    throw new TrucksControlApiError(tag, "NO_CREDS", "Credenciais TC_LOGIN/TC_SENHA ausentes.");
  }

  const requestXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<${tag}>` +
    `<login>${escapeXml(creds.login)}</login>` +
    `<senha>${escapeXml(creds.senha)}</senha>` +
    extraBodyXml +
    `</${tag}>`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const res = await fetch(TRUCKSCONTROL_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        Accept: "*/*",
      },
      body: requestXml,
      signal: controller.signal,
      cache: "no-store",
    });

    const durationMs = Date.now() - startedAt;
    if (!res.ok) {
      throw new TrucksControlApiError(tag, `HTTP_${res.status}`, `HTTP ${res.status} do WebService.`);
    }

    const rawBuf = Buffer.from(await res.arrayBuffer());
    const { xml, format } = extractXmlFromBuffer(rawBuf);
    const parsed = xmlParser.parse(xml) as Record<string, unknown>;

    const errNode = parsed.ErrorRequest as Record<string, unknown> | undefined;
    if (errNode) {
      const code = String(errNode.codigo ?? errNode.Codigo ?? "UNKNOWN").trim();
      const erro = String(
        errNode.erro ?? errNode.Erro ?? "Erro retornado pelo WebService TrucksControl."
      ).trim();
      throw new TrucksControlApiError(tag, code, erro);
    }

    return { parsed, durationMs, format };
  } finally {
    clearTimeout(timer);
  }
}

function getRecordsFromResponse(
  parsed: Record<string, unknown>,
  responseRoot: string,
  itemTagCandidates: string[]
): Record<string, unknown>[] {
  let root = parsed[responseRoot] as Record<string, unknown> | undefined;
  if (!root || typeof root !== "object") {
    const targetLower = responseRoot.toLowerCase();
    for (const [k, v] of Object.entries(parsed)) {
      if (k.toLowerCase() === targetLower && v && typeof v === "object") {
        root = v as Record<string, unknown>;
        break;
      }
    }
  }
  if (!root || typeof root !== "object") return [];

  for (const tag of itemTagCandidates) {
    if (root[tag] !== undefined) {
      return asArray(root[tag] as Record<string, unknown> | Record<string, unknown>[]);
    }
  }

  const candidateLowers = new Set(itemTagCandidates.map((t) => t.toLowerCase()));
  for (const [k, v] of Object.entries(root)) {
    if (candidateLowers.has(k.toLowerCase()) && v && typeof v === "object") {
      return asArray(v as Record<string, unknown> | Record<string, unknown>[]);
    }
  }

  // Fallback: pick first array/object child that isn't an XML attribute
  for (const [k, v] of Object.entries(root)) {
    if (k.startsWith("@_") || v === null || v === undefined || typeof v !== "object") continue;
    return asArray(v as Record<string, unknown> | Record<string, unknown>[]);
  }
  return [];
}

export interface ParsedTcVehicle {
  veiId: number;
  placa: string;
  chassi: string | null;
  eqp: string | null;
  vs: string | null;
  tMac: boolean;
  tCmd: boolean;
  motAtual: string | null;
  valEspelhamento: string | null;
  vManut: number;
}

export interface ParsedPendingVehicle {
  veiId: number;
  placa: string;
  propNome: string | null;
  valEspelhamento: string | null;
}

export interface ParsedAccessoryCatalog {
  acvId: number;
  descricao: string;
}

export interface ParsedAccessoryLink {
  veiId: number;
  acvId: number;
}

export interface ParsedMacroGroup {
  tgrId: number;
  nm: string;
  dGrupo: string | null;
  tp: string | null;
  emb: string | null;
  tec: string | null;
}

export interface ParsedMacroItem {
  tfrId: number;
  tgrId: number;
  cod: number | null;
  nm: string;
  funcaoJornada: JourneyFunction;
  tp: string | null;
  dir: string | null;
  exc: boolean;
}

export interface ParsedEmbeddedMacroGroup {
  veiId: number;
  ativoVcTgrId: number | null;
  ativoCvTgrId: number | null;
}

export interface ParsedTcMessage {
  mId: number;
  veiId: number;
  dtIso: string;
  dtIncIso: string | null;
  tpMsg: number;
  ori: number | null;
  lat: number | null;
  lon: number | null;
  mun: string | null;
  uf: string | null;
  rod: string | null;
  rua: string | null;
  vel: number | null;
  evt4: number | null;
  odm: number | null;
  rpm: number | null;
  bat: number | null;
  motId: number | null;
  motNome: string | null;
  tfrId: number | null;
  dMac: string | null;
  evt54: boolean;
  evt59: boolean;
  mLog: boolean;
  evtJson: Record<string, boolean | number | string>;
}

export function parseServerTimeFromParsed(parsed: Record<string, unknown>): string | null {
  const root = parsed.ResponseDataHoraServidor as Record<string, unknown> | undefined;
  if (!root || typeof root !== "object") return null;
  const direct = strOrNull(root.dataHora);
  if (direct) return direct;
  const nested = root.DataHoraServidor as Record<string, unknown> | undefined;
  return strOrNull(nested?.dataHora);
}

export async function fetchServerTime(): Promise<{ dataHora: string | null; durationMs: number }> {
  const { parsed, durationMs } = await postReadOnlyXml("RequestDataHoraServidor");
  const dataHora = parseServerTimeFromParsed(parsed);
  return { dataHora, durationMs };
}

export async function fetchActiveVehicles(): Promise<{ items: ParsedTcVehicle[]; durationMs: number }> {
  const { parsed, durationMs } = await postReadOnlyXml("RequestVeiculo");
  const raw = getRecordsFromResponse(parsed, "ResponseVeiculo", ["Veiculo"]);
  const items: ParsedTcVehicle[] = [];
  for (const r of raw) {
    const veiId = parseTcInt(r.veiID);
    const placa = strOrNull(r.placa);
    if (!veiId || !placa) continue;
    items.push({
      veiId,
      placa: placa.toUpperCase().replace(/[^A-Z0-9]/g, ""),
      chassi: strOrNull(r.chassi),
      eqp: strOrNull(r.eqp),
      vs: strOrNull(r.vs),
      tMac: parseTcBool(r.tMac),
      tCmd: parseTcBool(r.tCmd),
      motAtual: strOrNull(r.mot),
      valEspelhamento: strOrNull(r.valEspelhamento),
      vManut: parseTcInt(r.vManut) ?? 0,
    });
  }
  return { items, durationMs };
}

export async function fetchPendingMirroringVehicles(): Promise<{
  items: ParsedPendingVehicle[];
  durationMs: number;
}> {
  const { parsed, durationMs } = await postReadOnlyXml("RequestEspelhamentoPendenteVeiculo");
  const raw = getRecordsFromResponse(parsed, "ResponseEspelhamentoPendenteVeiculo", [
    "EspelhamentoPendenteVeiculo",
    "Veiculo",
  ]);
  const items: ParsedPendingVehicle[] = [];
  for (const r of raw) {
    const veiId = parseTcInt(r.veiID);
    const placa = strOrNull(r.placa);
    if (!veiId || !placa) continue;
    items.push({
      veiId,
      placa: placa.toUpperCase().replace(/[^A-Z0-9]/g, ""),
      propNome: strOrNull(r.prop),
      valEspelhamento: strOrNull(r.validade ?? r.valEspelhamento),
    });
  }
  return { items, durationMs };
}

export async function fetchAccessoryCatalog(): Promise<{
  items: ParsedAccessoryCatalog[];
  durationMs: number;
}> {
  const { parsed, durationMs } = await postReadOnlyXml("RequestAcessorio");
  const raw = getRecordsFromResponse(parsed, "ResponseAcessorio", ["Acessorio"]);
  const items: ParsedAccessoryCatalog[] = [];
  for (const r of raw) {
    const acvId = parseTcInt(r.acvID);
    const descricao = strOrNull(r.descricao);
    if (acvId === null || !descricao) continue;
    items.push({ acvId, descricao });
  }
  return { items, durationMs };
}

export async function fetchVehicleAccessories(): Promise<{
  items: ParsedAccessoryLink[];
  durationMs: number;
}> {
  const { parsed, durationMs } = await postReadOnlyXml(
    "RequestAcessorioVeiculo",
    "<todosItens>1</todosItens>"
  );
  const raw = getRecordsFromResponse(parsed, "ResponseAcessorioVeiculo", ["AcessorioVeiculo"]);
  const items: ParsedAccessoryLink[] = [];
  for (const r of raw) {
    const veiId = parseTcInt(r.veiID);
    const acvId = parseTcInt(r.acvID);
    if (!veiId || acvId === null) continue;
    items.push({ veiId, acvId });
  }
  return { items, durationMs };
}

export async function fetchMacroGroups(): Promise<{
  items: ParsedMacroGroup[];
  durationMs: number;
}> {
  const { parsed, durationMs } = await postReadOnlyXml("RequestGrupoMacro");
  const raw = getRecordsFromResponse(parsed, "ResponseGrupoMacro", ["GrupoMacro"]);
  const items: ParsedMacroGroup[] = [];
  for (const r of raw) {
    const tgrId = parseTcInt(r.tgrID);
    const nm = strOrNull(r.nm);
    if (!tgrId || !nm) continue;
    items.push({
      tgrId,
      nm,
      dGrupo: strOrNull(r.dGrupo),
      tp: strOrNull(r.tp),
      emb: strOrNull(r.emb),
      tec: strOrNull(r.tec),
    });
  }
  return { items, durationMs };
}

export async function fetchMacroItems(): Promise<{
  items: ParsedMacroItem[];
  durationMs: number;
}> {
  const { parsed, durationMs } = await postReadOnlyXml(
    "RequestItemMacro",
    "<todosItens>1</todosItens>"
  );
  const raw = getRecordsFromResponse(parsed, "ResponseItemMacro", ["ItemMacro"]);
  const items: ParsedMacroItem[] = [];
  for (const r of raw) {
    const tfrId = parseTcInt(r.tfrID);
    const tgrId = parseTcInt(r.tgrID);
    const nm = strOrNull(r.nm);
    if (!tfrId || !tgrId || !nm) continue;
    items.push({
      tfrId,
      tgrId,
      cod: parseTcInt(r.cod),
      nm,
      funcaoJornada: resolveJourneyFunction(tfrId, nm),
      tp: strOrNull(r.tp),
      dir: strOrNull(r.dir),
      exc: parseTcBool(r.exc),
    });
  }
  return { items, durationMs };
}

export async function fetchEmbeddedMacroGroups(): Promise<{
  items: ParsedEmbeddedMacroGroup[];
  durationMs: number;
}> {
  const { parsed, durationMs } = await postReadOnlyXml("RequestGrupoMacroEmbarcado");
  const raw = getRecordsFromResponse(parsed, "ResponseGrupoMacroEmbarcado", [
    "GrupoMacroEmbarcado",
  ]);
  const items: ParsedEmbeddedMacroGroup[] = [];
  for (const r of raw) {
    const veiId = parseTcInt(r.veiID);
    if (!veiId) continue;
    const ativoVc = parseTcInt(r.ativoVC);
    const ativoCv = parseTcInt(r.ativoCV);
    items.push({
      veiId,
      ativoVcTgrId: ativoVc && ativoVc > 0 ? ativoVc : null,
      ativoCvTgrId: ativoCv && ativoCv > 0 ? ativoCv : null,
    });
  }
  return { items, durationMs };
}

function normalizeTcTimestamp(value: unknown): string | null {
  const s = strOrNull(value);
  if (!s) return null;
  // Already carries Z or ±HH:MM offset
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) return s;
  // Bare ISO-like BRT timestamp without offset -> attach -03:00
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
    return `${s.replace(" ", "T")}-03:00`;
  }
  return s;
}

export function parseRawMessageRecord(r: Record<string, unknown>): ParsedTcMessage | null {
  const mId = parseTcInt(r.mId);
  const veiId = parseTcInt(r.veiID);
  const dtIso = normalizeTcTimestamp(r.dt);
  if (!mId || !veiId || !dtIso) return null;

  const tpMsg = parseTcInt(r.tpMsg) ?? 2;
  const rawVel = parseTcInt(r.vel);
  const rawEvt4 = parseTcInt(r.evt4);

  // Round 3 invariant: in macros (tpMsg=3), vel=-1 and evt4=-1 are sentinels -> store NULL
  const vel = tpMsg === 3 || rawVel === null || rawVel < 0 ? null : rawVel;
  const evt4 = tpMsg === 3 || rawEvt4 === null || rawEvt4 < 0 ? null : rawEvt4;

  const evtJson: Record<string, boolean | number | string> = {};
  for (const [k, v] of Object.entries(r)) {
    if (!/^evt\d+$/i.test(k) || k === "evt4") continue;
    if (parseTcBool(v)) {
      evtJson[k] = true;
    }
  }

  return {
    mId,
    veiId,
    dtIso,
    dtIncIso: normalizeTcTimestamp(r.dtInc ?? r.dtinc),
    tpMsg,
    ori: parseTcInt(r.ori),
    lat: parseBrFloat(r.lat),
    lon: parseBrFloat(r.lon),
    mun: strOrNull(r.mun),
    uf: strOrNull(r.uf),
    rod: strOrNull(r.rod),
    rua: strOrNull(r.rua),
    vel,
    evt4,
    odm: parseTcInt(r.odm),
    rpm: parseTcInt(r.rpm),
    bat: parseBrFloat(r.bat),
    motId: parseTcInt(r.motID),
    motNome: strOrNull(r.mot),
    tfrId: parseTcInt(r.tfrID),
    dMac: strOrNull(r.dMac),
    evt54: parseTcBool(r.evt54),
    evt59: parseTcBool(r.evt59),
    mLog: parseTcBool(r.mLog),
    evtJson,
  };
}

export async function fetchMessagesCB(fromMid: number): Promise<{
  items: ParsedTcMessage[];
  maxMid: number;
  durationMs: number;
}> {
  const safeMid = Math.max(1, Math.floor(fromMid));
  const { parsed, durationMs } = await postReadOnlyXml(
    "RequestMensagemCB",
    `<mId>${safeMid}</mId>`,
    35000
  );
  const raw = getRecordsFromResponse(parsed, "ResponseMensagemCB", ["MensagemCB"]);
  const items: ParsedTcMessage[] = [];
  let maxMid = safeMid;

  for (const r of raw) {
    const parsedMsg = parseRawMessageRecord(r);
    if (!parsedMsg) continue;
    items.push(parsedMsg);
    if (parsedMsg.mId > maxMid) maxMid = parsedMsg.mId;
  }
  return { items, maxMid, durationMs };
}
