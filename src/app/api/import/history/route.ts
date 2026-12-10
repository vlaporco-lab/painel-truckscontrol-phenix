import {
  consumeImportRateLimit,
  jsonNoStore,
  verifyImportBearer,
} from "@/lib/auth";
import {
  getContinuousCollectionSkipFromIso,
  getImportFileStatus,
  markImportFileDone,
  upsertImportedMacrosBatch,
  type ImportFileMeta,
} from "@/lib/import-service";
import {
  IMPORT_BATCH_MAX_ROWS,
  IMPORT_MAX_BODY_BYTES,
  IMPORT_RATE_LIMIT_AUTH_PER_MINUTE,
  IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE,
  type NormalizedImportMacro,
} from "@/lib/xls-macro-import";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function rateLimitResponse(retryAfterSec: number) {
  return jsonNoStore(
    { error: "Rate limit. Tente novamente em breve.", retryAfterSec },
    { status: 429, headers: { "Retry-After": String(retryAfterSec) } }
  );
}

/** Unauth: limite baixo. Auth com Bearer de import: limite alto (CLI histórico). */
function enforceImportRateLimit(authenticated: boolean) {
  if (authenticated) {
    return consumeImportRateLimit(IMPORT_RATE_LIMIT_AUTH_PER_MINUTE, "import-auth");
  }
  return consumeImportRateLimit(IMPORT_RATE_LIMIT_UNAUTH_PER_MINUTE, "import-unauth");
}

function readFileMeta(raw: unknown): ImportFileMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const sha256 = typeof o.sha256 === "string" ? o.sha256.trim().toLowerCase() : "";
  const relativePath = typeof o.relativePath === "string" ? o.relativePath.trim() : "";
  const byteSize = typeof o.byteSize === "number" ? o.byteSize : Number(o.byteSize);
  if (!/^[a-f0-9]{64}$/.test(sha256) || !relativePath || !Number.isFinite(byteSize) || byteSize < 0) {
    return null;
  }
  return {
    sha256,
    relativePath: relativePath.slice(0, 1000),
    byteSize: Math.trunc(byteSize),
    placa: typeof o.placa === "string" ? o.placa : null,
    rowsTotal: typeof o.rowsTotal === "number" ? Math.trunc(o.rowsTotal) : 0,
    rowsMacros: typeof o.rowsMacros === "number" ? Math.trunc(o.rowsMacros) : 0,
    periodStartIso: typeof o.periodStartIso === "string" ? o.periodStartIso : null,
    periodEndIso: typeof o.periodEndIso === "string" ? o.periodEndIso : null,
  };
}

function readRows(raw: unknown): NormalizedImportMacro[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length > IMPORT_BATCH_MAX_ROWS) return null;
  const out: NormalizedImportMacro[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const o = item as Record<string, unknown>;
    const kindRaw = typeof o.kind === "string" ? o.kind : "macro";
    const kind = kindRaw === "driver_login" ? "driver_login" : "macro";
    const dedupeKey = typeof o.dedupeKey === "string" ? o.dedupeKey : "";
    const mId = typeof o.mId === "string" ? o.mId : String(o.mId ?? "");
    const placa = typeof o.placa === "string" ? o.placa : "";
    const dtIso = typeof o.dtIso === "string" ? o.dtIso : "";
    const dMac = typeof o.dMac === "string" ? o.dMac : "";
    const motNome =
      typeof o.motNome === "string" && o.motNome.trim() ? o.motNome.trim().slice(0, 200) : null;
    if (!/^[a-f0-9]{64}$/.test(dedupeKey) || !/^\d+$/.test(mId) || !placa || !dtIso || !dMac) {
      return null;
    }
    if (kind === "driver_login" && !motNome) return null;
    out.push({
      kind,
      dedupeKey,
      mId,
      placa: placa.slice(0, 12),
      dtIso,
      dMac: dMac.slice(0, 4000),
      tfrId:
        kind === "macro" && typeof o.tfrId === "number" && Number.isSafeInteger(o.tfrId)
          ? o.tfrId
          : null,
      sentido: typeof o.sentido === "string" ? o.sentido.slice(0, 80) : null,
      lat: typeof o.lat === "number" && Number.isFinite(o.lat) ? o.lat : null,
      lon: typeof o.lon === "number" && Number.isFinite(o.lon) ? o.lon : null,
      mun: typeof o.mun === "string" ? o.mun.slice(0, 120) : null,
      uf: typeof o.uf === "string" ? o.uf.slice(0, 2) : null,
      rua: typeof o.rua === "string" ? o.rua.slice(0, 200) : null,
      odm: typeof o.odm === "number" && Number.isSafeInteger(o.odm) ? o.odm : null,
      mLog: Boolean(o.mLog),
      motNome: kind === "driver_login" ? motNome : null,
    });
  }
  return out;
}

/** GET: metadata for CLI (skip window + optional file status). Never logs secrets/payloads. */
export async function GET(request: Request) {
  const authenticated = verifyImportBearer(request);
  const rate = enforceImportRateLimit(authenticated);
  if (!rate.ok) {
    return rateLimitResponse(rate.retryAfterSec);
  }
  if (!authenticated) {
    return jsonNoStore({ error: "Não autorizado." }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const sha = (searchParams.get("sha256") ?? "").trim().toLowerCase();
    const skipFromIso = await getContinuousCollectionSkipFromIso();
    const fileStatus = /^[a-f0-9]{64}$/.test(sha) ? await getImportFileStatus(sha) : null;
    return jsonNoStore({
      ok: true,
      skipFromIso,
      file: fileStatus,
      batchMaxRows: IMPORT_BATCH_MAX_ROWS,
    });
  } catch {
    return jsonNoStore({ error: "Erro interno ao consultar estado de importação." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const authenticated = verifyImportBearer(request);
  const rate = enforceImportRateLimit(authenticated);
  if (!rate.ok) {
    return rateLimitResponse(rate.retryAfterSec);
  }
  if (!authenticated) {
    return jsonNoStore({ error: "Não autorizado." }, { status: 401 });
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > IMPORT_MAX_BODY_BYTES) {
    return jsonNoStore({ error: "Payload grande demais." }, { status: 413 });
  }

  let body: Record<string, unknown>;
  try {
    const text = await request.text();
    if (text.length > IMPORT_MAX_BODY_BYTES) {
      return jsonNoStore({ error: "Payload grande demais." }, { status: 413 });
    }
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return jsonNoStore({ error: "JSON inválido." }, { status: 400 });
  }

  const action = typeof body.action === "string" ? body.action : "";

  try {
    if (action === "status") {
      const skipFromIso = await getContinuousCollectionSkipFromIso();
      const file = readFileMeta(body.file);
      const fileStatus = file ? await getImportFileStatus(file.sha256) : null;
      return jsonNoStore({ ok: true, skipFromIso, file: fileStatus, batchMaxRows: IMPORT_BATCH_MAX_ROWS });
    }

    if (action === "upsert") {
      const rows = readRows(body.rows);
      if (!rows) {
        return jsonNoStore(
          { error: `Informe rows[] com no máximo ${IMPORT_BATCH_MAX_ROWS} macros normalizadas.` },
          { status: 400 }
        );
      }
      const result = await upsertImportedMacrosBatch(rows);
      return jsonNoStore({
        ok: true,
        inserted: result.inserted,
        skipped: result.skipped,
        missingPlates: result.missingPlates,
      });
    }

    if (action === "commit_file") {
      const file = readFileMeta(body.file);
      if (!file) {
        return jsonNoStore({ error: "Meta de arquivo inválida (sha256/path/byteSize)." }, { status: 400 });
      }
      const rowsInserted =
        typeof body.rowsInserted === "number" && Number.isFinite(body.rowsInserted)
          ? Math.max(0, Math.trunc(body.rowsInserted))
          : 0;
      const rowsSkipped =
        typeof body.rowsSkipped === "number" && Number.isFinite(body.rowsSkipped)
          ? Math.max(0, Math.trunc(body.rowsSkipped))
          : 0;
      await markImportFileDone(file, {
        rowsInserted,
        rowsSkipped,
        status: "done",
        errorSummary: null,
        meta: {
          plates: Array.isArray(body.plates)
            ? body.plates.filter((p): p is string => typeof p === "string").slice(0, 20)
            : [],
        },
      });
      return jsonNoStore({ ok: true, fileSha256: file.sha256 });
    }

    return jsonNoStore(
      { error: "Ação inválida. Use status | upsert | commit_file." },
      { status: 400 }
    );
  } catch {
    // Never echo payload or SQL details.
    return jsonNoStore({ error: "Erro interno na importação." }, { status: 500 });
  }
}
