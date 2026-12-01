import { gunzipSync, inflateRawSync } from "node:zlib";
import { XMLParser } from "fast-xml-parser";
import { resolveJourneyFunction } from "./phenix-macros";
import type { JourneyFunction } from "./types";

const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MB safety cap (defends against ZIP bombs)
const ZIP_SIG_LFH = 0x04034b50;
const ZIP_SIG_CDH = 0x02014b50;
const ZIP_SIG_EOCD = 0x06054b50;
const ZIP_SIG_ZIP64_LOCATOR = 0x07064b50;
const ZIP_SIG_ZIP64_EOCD = 0x06064b50;
const UINT32_MAX = 0xffffffff;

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
  const nodeBuf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const asciiHead = nodeBuf.subarray(0, Math.min(200, nodeBuf.length)).toString("latin1");
  const isLatin1 = /encoding=["']iso-8859-1["']/i.test(asciiHead);
  return nodeBuf
    .toString(isLatin1 ? "latin1" : "utf8")
    .replace(/^\uFEFF/, "");
}

function readSafeUint64LE(buf: Buffer, offset: number): number {
  if (offset + 8 > buf.length) return -1;
  const low = buf.readUInt32LE(offset);
  const high = buf.readUInt32LE(offset + 4);
  const val = high * 4294967296 + low;
  return Number.isSafeInteger(val) ? val : -1;
}

/**
 * Parses ZIP64 Extra Field (0x0001) on a Central Directory entry whenever any
 * 32-bit size/offset field carries the 0xFFFFFFFF sentinel — regardless of whether
 * a ZIP64 EOCD Locator is present (e.g. .NET SharpZipLib / DotNetZip streaming ZIPs).
 */
function resolveZip64EntryFields(
  buf: Buffer,
  extraOffset: number,
  extraLen: number,
  compSize32: number,
  uncompSize32: number,
  localOffset32: number
): { compSize: number; localOffset: number } {
  const needUncomp = uncompSize32 === UINT32_MAX;
  const needComp = compSize32 === UINT32_MAX;
  const needOffset = localOffset32 === UINT32_MAX;

  let compSize = needComp ? -1 : compSize32;
  let localOffset = needOffset ? -1 : localOffset32;

  if (!needUncomp && !needComp && !needOffset) {
    return { compSize, localOffset };
  }

  const end = Math.min(buf.length, extraOffset + extraLen);
  let pos = extraOffset;
  while (pos + 4 <= end) {
    const headerId = buf.readUInt16LE(pos);
    const dataSize = buf.readUInt16LE(pos + 2);
    const dataStart = pos + 4;
    const dataEnd = Math.min(end, dataStart + dataSize);

    if (headerId === 0x0001) {
      let cursor = dataStart;
      // PKWARE APPNOTE 4.5.3 strict order: uncompressed size, compressed size, local header offset
      if (needUncomp) {
        cursor += 8; // Intentionally ignored for allocation; inflateRawSync grows dynamically
      }
      if (needComp && cursor + 8 <= dataEnd) {
        compSize = readSafeUint64LE(buf, cursor);
        cursor += 8;
      }
      if (needOffset && cursor + 8 <= dataEnd) {
        localOffset = readSafeUint64LE(buf, cursor);
      }
      break;
    }

    pos = dataStart + dataSize;
  }

  return { compSize, localOffset };
}

interface ParsedZipEntry {
  name: string;
  method: number;
  compSize: number;
  localOffset: number;
}

function findEocdOffset(buf: Buffer): number {
  const minPos = Math.max(0, buf.length - 65557);
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) !== ZIP_SIG_EOCD) continue;
    const commentLen = buf.readUInt16LE(pos + 20);
    if (pos + 22 + commentLen === buf.length) {
      return pos;
    }
  }
  // Relaxed fallback if trailing bytes exist after EOCD
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === ZIP_SIG_EOCD) return pos;
  }
  return -1;
}

function decompressZipPayload(
  buf: Buffer,
  method: number,
  dataStart: number,
  compSize: number,
  fallbackEnd: number
): Buffer {
  if (dataStart < 0 || dataStart > buf.length) {
    throw new Error("Cabeçalho ZIP inválido retornado pelo WebService TrucksControl.");
  }

  const hasExactComp =
    (method === 0 ? compSize >= 0 : compSize > 0) &&
    compSize !== UINT32_MAX &&
    dataStart + compSize <= buf.length;
  const sliceEnd = hasExactComp ? dataStart + compSize : Math.min(buf.length, fallbackEnd);
  const payload = buf.subarray(dataStart, Math.max(dataStart, sliceEnd));

  if (method === 0) {
    if (payload.length > MAX_DECOMPRESSED_BYTES) {
      throw new Error("Entrada ZIP excede o limite de segurança de descompactação.");
    }
    return payload;
  }

  if (method === 8) {
    // Native C++ zlib inflateRaw dynamically sizes output and never trusts header uncompressedSize
    return inflateRawSync(payload, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  }

  throw new Error(`Método de compressão ZIP não suportado (${method}).`);
}

/**
 * Extracts the XML entry from a ZIP buffer using native `node:zlib` (`inflateRawSync`).
 * Handles standard ZIP, Data Descriptor (bit 3), ZIP64 EOCD, and .NET SharpZipLib/DotNetZip
 * ZIP64 entry headers (0xFFFFFFFF sentinel + 0x0001 extra field without ZIP64 EOCD locator)
 * without ever pre-allocating untrusted `uncompressedSize` headers.
 */
function extractFirstXmlFromZip(buf: Buffer): Buffer {
  const eocdPos = findEocdOffset(buf);

  if (eocdPos >= 0) {
    let entryCount = buf.readUInt16LE(eocdPos + 10);
    let cdOffset = buf.readUInt32LE(eocdPos + 16);

    // Check optional ZIP64 EOCD Locator immediately preceding EOCD
    if (eocdPos >= 20 && buf.readUInt32LE(eocdPos - 20) === ZIP_SIG_ZIP64_LOCATOR) {
      const z64EocdOffset = readSafeUint64LE(buf, eocdPos - 12);
      if (
        z64EocdOffset >= 0 &&
        z64EocdOffset + 56 <= buf.length &&
        buf.readUInt32LE(z64EocdOffset) === ZIP_SIG_ZIP64_EOCD
      ) {
        const z64Entries = readSafeUint64LE(buf, z64EocdOffset + 32);
        const z64CdOffset = readSafeUint64LE(buf, z64EocdOffset + 48);
        if (z64Entries >= 0) entryCount = z64Entries;
        if (z64CdOffset >= 0) cdOffset = z64CdOffset;
      }
    }

    if (cdOffset >= 0 && cdOffset < buf.length && entryCount > 0) {
      const entries: ParsedZipEntry[] = [];
      let pos = cdOffset;

      for (let i = 0; i < entryCount && pos + 46 <= buf.length; i++) {
        if (buf.readUInt32LE(pos) !== ZIP_SIG_CDH) break;
        const flags = buf.readUInt16LE(pos + 8);
        const method = buf.readUInt16LE(pos + 10);
        const compSize32 = buf.readUInt32LE(pos + 20);
        const uncompSize32 = buf.readUInt32LE(pos + 24);
        const nameLen = buf.readUInt16LE(pos + 28);
        const extraLen = buf.readUInt16LE(pos + 30);
        const commentLen = buf.readUInt16LE(pos + 32);
        const localOffset32 = buf.readUInt32LE(pos + 42);

        const nameStart = pos + 46;
        const extraStart = nameStart + nameLen;
        const nextPos = extraStart + extraLen + commentLen;
        if (nextPos > buf.length) break;

        const name = buf
          .subarray(nameStart, extraStart)
          .toString(flags & 0x0800 ? "utf8" : "latin1");
        const { compSize, localOffset } = resolveZip64EntryFields(
          buf,
          extraStart,
          extraLen,
          compSize32,
          uncompSize32,
          localOffset32
        );

        if (!name.endsWith("/") && localOffset >= 0 && localOffset + 30 <= buf.length) {
          entries.push({ name, method, compSize, localOffset });
        }
        pos = nextPos;
      }

      if (entries.length > 0) {
        const chosen =
          entries.find((e) => e.name.toLowerCase().endsWith(".xml")) ?? entries[0];
        if (buf.readUInt32LE(chosen.localOffset) !== ZIP_SIG_LFH) {
          throw new Error("Assinatura de cabeçalho local ZIP inválida.");
        }
        const lfhNameLen = buf.readUInt16LE(chosen.localOffset + 26);
        const lfhExtraLen = buf.readUInt16LE(chosen.localOffset + 28);
        const dataStart = chosen.localOffset + 30 + lfhNameLen + lfhExtraLen;
        return decompressZipPayload(
          buf,
          chosen.method,
          dataStart,
          chosen.compSize,
          cdOffset > dataStart ? cdOffset : buf.length
        );
      }
    }
  }

  // Fallback for streaming ZIP lacking EOCD: read directly from Local File Header at offset 0
  if (buf.length >= 30 && buf.readUInt32LE(0) === ZIP_SIG_LFH) {
    const flags = buf.readUInt16LE(6);
    const method = buf.readUInt16LE(8);
    const compSize32 = buf.readUInt32LE(18);
    const nameLen = buf.readUInt16LE(26);
    const extraLen = buf.readUInt16LE(28);
    const dataStart = 30 + nameLen + extraLen;
    const hasDataDescriptor = (flags & 0x0008) !== 0;
    const compSize = hasDataDescriptor || compSize32 === UINT32_MAX ? -1 : compSize32;
    return decompressZipPayload(buf, method, dataStart, compSize, buf.length);
  }

  throw new Error("Resposta ZIP vazia ou inválida do WebService TrucksControl.");
}

/**
 * Extracts XML string strictly by magic bytes (never trusts Content-Type: text/html):
 * - ZIP: PK\x03\x04
 * - GZIP: \x1f\x8b
 * - Plain XML otherwise
 */
export function extractXmlFromBuffer(buf: Buffer): { xml: string; format: "zip" | "gzip" | "plain_xml" } {
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const xmlBytes = extractFirstXmlFromZip(buf);
    return {
      xml: decodeXmlBytes(xmlBytes),
      format: "zip",
    };
  }

  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    const unzipped = gunzipSync(buf, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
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
  return Number.isSafeInteger(num) ? num : null;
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
