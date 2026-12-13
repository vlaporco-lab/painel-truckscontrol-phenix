#!/usr/bin/env node
/**
 * CLI: importa macros históricas (.xls do portal TrucksControl) via POST /api/import/history.
 * Uso: ver docs/import-macros-historicas.md
 *
 * Nunca imprime conteúdo de células (PII). Só agregados.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { readPortalXlsMacroRows } from "../src/lib/xls-sheet-reader.ts";
import {
  IMPORT_BATCH_MAX_ROWS,
  chunkItems,
  normalizeXlsMacroRows,
  sha256BufferHex,
  summarizePeriodFromItems,
  type NormalizedImportMacro,
  type ParseXlsMacroStats,
} from "../src/lib/xls-macro-import.ts";
import {
  IMPORT_CLI_API_MAX_ATTEMPTS,
  IMPORT_CLI_BATCH_THROTTLE_MS,
  computeImportBackoffMs,
  isRetryableImportStatus,
  parseRetryAfterSec,
} from "../src/lib/import-cli-retry.ts";

const BATCH_THROTTLE_MS = IMPORT_CLI_BATCH_THROTTLE_MS;
const API_MAX_ATTEMPTS = IMPORT_CLI_API_MAX_ATTEMPTS;

const DEFAULT_IMPORT_ROOT = "planilhas";
const DEFAULT_IMPORT_BASE_URL = "https://frota-truckscontrol.apps.grok.bot";

interface CliArgs {
  root: string;
  baseUrl: string;
  secret: string;
  apply: boolean;
  force: boolean;
  month: string | null;
  skipFromIso: string | null;
  /** When true, never apply overlap cut (recovery / backfill). */
  noSkipFrom: boolean;
  batchSize: number;
}

interface FileReport {
  relativePath: string;
  sha256: string;
  byteSize: number;
  status: "dry_run" | "skipped_ledger" | "imported" | "error" | "no_macros" | "all_filtered";
  format: "portal" | "bitruck" | null;
  stats: ParseXlsMacroStats | null;
  inserted: number;
  skipped: number;
  missingPlates: string[];
  error?: string;
}

class ApiHttpError extends Error {
  readonly status: number;
  readonly retryAfterSec: number | null;
  readonly retryable: boolean;

  constructor(
    message: string,
    opts: { status: number; retryAfterSec?: number | null; retryable: boolean }
  ) {
    super(message);
    this.name = "ApiHttpError";
    this.status = opts.status;
    this.retryAfterSec = opts.retryAfterSec ?? null;
    this.retryable = opts.retryable;
  }
}

function printHelp(): void {
  console.log(`Uso:
  npm run import:macros -- [--root pasta] [--dry-run|--apply] [opções]

  Sem --root: usa a pasta "${DEFAULT_IMPORT_ROOT}/" na raiz do repo (aceita subpastas).
  No Windows: preferir importar-planilhas.bat / importar-planilhas.ps1 (duplo clique).

Opções:
  --root PATH          Pasta raiz (varredura recursiva de .xls/.xlsx). Padrão: ${DEFAULT_IMPORT_ROOT}
  --base-url URL       Padrão: ${DEFAULT_IMPORT_BASE_URL} (ou TC_IMPORT_BASE_URL)
  --secret ENV|VALOR   Secret Bearer (preferir env TC_IMPORT_SECRET)
  --dry-run            Só relatório (padrão)
  --apply              Envia lotes ao app
  --force              Reprocessa arquivo já no ledger
  --month YYYY-MM      Filtra pelo nome do arquivo/pasta (ex.: 2026-11 ou 11.2026)
  --skip-from ISO      Sobrescreve o corte de overlap (senão o app informa)
  --no-skip-from       Não aplica corte de overlap (recuperação / backfill)
  --batch-size N       Padrão ${IMPORT_BATCH_MAX_ROWS}
  --help               Esta ajuda
`);
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {
    root: "",
    baseUrl: process.env.TC_IMPORT_BASE_URL?.trim() || DEFAULT_IMPORT_BASE_URL,
    secret: process.env.TC_IMPORT_SECRET?.trim() || process.env.TC_CRON_SECRET?.trim() || "",
    apply: false,
    force: false,
    month: null,
    skipFromIso: null,
    noSkipFrom: false,
    batchSize: IMPORT_BATCH_MAX_ROWS,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = argv[i + 1];
    if (a === "--help" || a === "-h") {
      printHelp();
      process.exit(0);
    }
    if (a === "--root" && next) {
      out.root = next;
      i++;
      continue;
    }
    if (a === "--base-url" && next) {
      out.baseUrl = next.replace(/\/$/, "");
      i++;
      continue;
    }
    if (a === "--secret" && next) {
      out.secret = next;
      i++;
      continue;
    }
    if (a === "--dry-run") {
      out.apply = false;
      continue;
    }
    if (a === "--apply") {
      out.apply = true;
      continue;
    }
    if (a === "--force") {
      out.force = true;
      continue;
    }
    if (a === "--month" && next) {
      out.month = next;
      i++;
      continue;
    }
    if (a === "--skip-from" && next) {
      out.skipFromIso = next;
      i++;
      continue;
    }
    if (a === "--no-skip-from") {
      out.noSkipFrom = true;
      out.skipFromIso = null;
      continue;
    }
    if (a === "--batch-size" && next) {
      out.batchSize = Math.max(1, Math.min(IMPORT_BATCH_MAX_ROWS, Number(next) || IMPORT_BATCH_MAX_ROWS));
      i++;
      continue;
    }
  }
  if (!out.root) out.root = DEFAULT_IMPORT_ROOT;
  return out;
}

function monthMatches(relPath: string, month: string | null): boolean {
  if (!month) return true;
  const m = month.trim();
  // Accept 2026-11, 11.2026, 11/2026, 11-2026
  const iso = /^(\d{4})-(\d{2})$/.exec(m);
  const br = /^(\d{2})[./-](\d{4})$/.exec(m);
  let yyyy = "";
  let mm = "";
  if (iso) {
    yyyy = iso[1]!;
    mm = iso[2]!;
  } else if (br) {
    mm = br[1]!;
    yyyy = br[2]!;
  } else {
    return relPath.toLowerCase().includes(m.toLowerCase());
  }
  const variants = [`${mm}.${yyyy}`, `${yyyy}-${mm}`, `${mm}/${yyyy}`, `${mm}-${yyyy}`, `${yyyy}${mm}`];
  const lower = relPath.toLowerCase();
  return variants.some((v) => lower.includes(v.toLowerCase()));
}

async function walkXlsFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!ent.isFile()) continue;
      const lower = ent.name.toLowerCase();
      if (lower.endsWith(".xls") || lower.endsWith(".xlsx")) out.push(full);
    }
  }
  await walk(root);
  return out.sort();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apiJsonOnce(
  baseUrl: string,
  secret: string,
  method: "GET" | "POST",
  body?: unknown,
  query?: string
): Promise<Record<string, unknown>> {
  const url = `${baseUrl}/api/import/history${query ? `?${query}` : ""}`;
  const res = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  let jsonOk = true;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    jsonOk = false;
    parsed = { error: "resposta_nao_json", status: res.status };
  }

  const retryAfterSec = parseRetryAfterSec(res.headers.get("retry-after"), parsed);

  if (!jsonOk) {
    throw new ApiHttpError(`resposta_nao_json (HTTP ${res.status})`, {
      status: res.status || 502,
      retryAfterSec,
      retryable: true,
    });
  }

  if (!res.ok) {
    const err = typeof parsed.error === "string" ? parsed.error : `HTTP ${res.status}`;
    throw new ApiHttpError(err, {
      status: res.status,
      retryAfterSec,
      retryable: isRetryableImportStatus(res.status),
    });
  }
  return parsed;
}

async function apiJson(
  baseUrl: string,
  secret: string,
  method: "GET" | "POST",
  body?: unknown,
  query?: string,
  label = "api"
): Promise<Record<string, unknown>> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= API_MAX_ATTEMPTS; attempt++) {
    try {
      return await apiJsonOnce(baseUrl, secret, method, body, query);
    } catch (err) {
      lastErr = err;
      const retryable =
        err instanceof ApiHttpError
          ? err.retryable
          : err instanceof TypeError; // fetch network failures
      if (!retryable || attempt >= API_MAX_ATTEMPTS) break;

      const retryAfterSec = err instanceof ApiHttpError ? err.retryAfterSec : null;
      const waitMs = computeImportBackoffMs(attempt, retryAfterSec);
      const reason =
        err instanceof ApiHttpError
          ? `${err.message} (HTTP ${err.status})`
          : err instanceof Error
            ? err.message
            : "erro_desconhecido";
      console.warn(
        JSON.stringify({
          retry: true,
          label,
          attempt,
          maxAttempts: API_MAX_ATTEMPTS,
          waitMs,
          retryAfterSec,
          reason,
        })
      );
      await sleep(waitMs);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function processFile(
  absPath: string,
  root: string,
  args: CliArgs,
  skipFromIso: string | null
): Promise<FileReport> {
  const relativePath = path.relative(root, absPath);
  const buf = await fs.readFile(absPath);
  const sha256 = sha256BufferHex(buf);
  const byteSize = buf.byteLength;

  const base: FileReport = {
    relativePath,
    sha256,
    byteSize,
    status: "dry_run",
    format: null,
    stats: null,
    inserted: 0,
    skipped: 0,
    missingPlates: [],
  };

  try {
    if (args.apply && !args.force) {
      const st = await apiJson(
        args.baseUrl,
        args.secret,
        "GET",
        undefined,
        `sha256=${sha256}`,
        `ledger:${relativePath}`
      );
      const file = st.file as { status?: string } | null;
      if (file && file.status === "done") {
        return { ...base, status: "skipped_ledger" };
      }
    }

    const { rows, format } = readPortalXlsMacroRows(buf);
    const { items, stats } = normalizeXlsMacroRows(rows, { skipFromIso });
    const period = summarizePeriodFromItems(items);
    stats.periodStartIso = stats.periodStartIso ?? period.periodStartIso;
    stats.periodEndIso = stats.periodEndIso ?? period.periodEndIso;
    base.stats = stats;
    base.format = format;

    if (items.length === 0) {
      // Em --apply, "dry_run" era enganoso: o apply rodou, mas o corte/filtro zerou o lote.
      const emptyStatus =
        stats.rowsMacro === 0 && stats.rowsDriverLogin === 0
          ? "no_macros"
          : args.apply
            ? "all_filtered"
            : "dry_run";
      return {
        ...base,
        status: emptyStatus,
        skipped: stats.rowsSkippedOverlap + stats.internalDuplicates + stats.rowsSkippedInvalid,
      };
    }

    if (!args.apply) {
      return { ...base, status: "dry_run", skipped: stats.rowsSkippedOverlap + stats.internalDuplicates };
    }

    let inserted = 0;
    let skipped = stats.rowsSkippedOverlap + stats.internalDuplicates + stats.rowsSkippedInvalid;
    const missing = new Set<string>();
    const chunks = chunkItems(items, args.batchSize);

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      // Se um lote falhar, NÃO chama commit_file — arquivo não entra no ledger.
      const res = await apiJson(
        args.baseUrl,
        args.secret,
        "POST",
        {
          action: "upsert",
          rows: chunk satisfies NormalizedImportMacro[],
        },
        undefined,
        `upsert:${relativePath}:batch ${i + 1}/${chunks.length}`
      );
      inserted += Number(res.inserted ?? 0);
      skipped += Number(res.skipped ?? 0);
      const mp = Array.isArray(res.missingPlates) ? res.missingPlates : [];
      for (const p of mp) if (typeof p === "string") missing.add(p);
      if (i < chunks.length - 1 && BATCH_THROTTLE_MS > 0) {
        await sleep(BATCH_THROTTLE_MS);
      }
    }

    await apiJson(
      args.baseUrl,
      args.secret,
      "POST",
      {
        action: "commit_file",
        file: {
          sha256,
          relativePath,
          byteSize,
          placa: stats.plates[0] ?? null,
          rowsTotal: stats.rowsTotal,
          rowsMacros: stats.rowsMacro,
          periodStartIso: stats.periodStartIso,
          periodEndIso: stats.periodEndIso,
        },
        rowsInserted: inserted,
        rowsSkipped: skipped,
        plates: stats.plates,
      },
      undefined,
      `commit:${relativePath}`
    );

    return {
      ...base,
      status: "imported",
      inserted,
      skipped,
      missingPlates: Array.from(missing).sort(),
    };
  } catch (err) {
    return {
      ...base,
      status: "error",
      error: err instanceof Error ? err.message : "erro_desconhecido",
    };
  }
}

function buildRerunCommand(args: CliArgs, root: string): string {
  const parts = ["npm run import:macros --", `--root "${root}"`];
  if (args.month) parts.push(`--month ${args.month}`);
  parts.push("--apply");
  if (args.force) parts.push("--force");
  if (args.noSkipFrom) parts.push("--no-skip-from");
  else if (args.skipFromIso) parts.push(`--skip-from ${args.skipFromIso}`);
  if (args.batchSize !== IMPORT_BATCH_MAX_ROWS) parts.push(`--batch-size ${args.batchSize}`);
  return parts.join(" ");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.apply && (!args.baseUrl || !args.secret)) {
    console.error("Para --apply informe --base-url e --secret (ou TC_IMPORT_BASE_URL / TC_IMPORT_SECRET).");
    process.exit(2);
  }

  const root = path.resolve(args.root);
  const files = (await walkXlsFiles(root)).filter((f) =>
    monthMatches(path.relative(root, f), args.month)
  );

  console.log(
    JSON.stringify(
      {
        mode: args.apply ? "apply" : "dry-run",
        root,
        filesMatched: files.length,
        monthFilter: args.month,
        noSkipFrom: args.noSkipFrom,
        batchThrottleMs: args.apply ? BATCH_THROTTLE_MS : 0,
        apiMaxAttempts: API_MAX_ATTEMPTS,
      },
      null,
      2
    )
  );

  let skipFromIso: string | null = args.noSkipFrom ? null : args.skipFromIso;
  if (!args.noSkipFrom && (args.apply || args.baseUrl)) {
    if (args.baseUrl && args.secret) {
      try {
        const st = await apiJson(args.baseUrl, args.secret, "GET", undefined, undefined, "bootstrap");
        if (!skipFromIso && typeof st.skipFromIso === "string") skipFromIso = st.skipFromIso;
        console.log(JSON.stringify({ skipFromIso: skipFromIso ?? null }, null, 2));
      } catch (err) {
        if (args.apply) {
          console.error(
            "Falha ao consultar /api/import/history:",
            err instanceof Error ? err.message : err
          );
          process.exit(1);
        }
      }
    }
  } else if (args.noSkipFrom) {
    console.log(JSON.stringify({ skipFromIso: null, note: "no-skip-from" }, null, 2));
  }

  const reports: FileReport[] = [];
  for (const file of files) {
    const report = await processFile(file, root, args, skipFromIso);
    reports.push(report);
    console.log(
      JSON.stringify(
        {
          file: report.relativePath,
          sha256: report.sha256.slice(0, 12) + "…",
          status: report.status,
          format: report.format,
          bytes: report.byteSize,
          plates: report.stats?.plates ?? [],
          rowsTotal: report.stats?.rowsTotal ?? 0,
          rowsMacro: report.stats?.rowsMacro ?? 0,
          rowsDriverLogin: report.stats?.rowsDriverLogin ?? 0,
          rowsAccepted: report.stats?.rowsAccepted ?? 0,
          rowsAcceptedMacros: report.stats?.rowsAcceptedMacros ?? 0,
          rowsAcceptedDriverLogins: report.stats?.rowsAcceptedDriverLogins ?? 0,
          skippedOverlap: report.stats?.rowsSkippedOverlap ?? 0,
          internalDuplicates: report.stats?.internalDuplicates ?? 0,
          period: [report.stats?.periodStartIso ?? null, report.stats?.periodEndIso ?? null],
          inserted: report.inserted,
          missingPlates: report.missingPlates,
          error: report.error ?? null,
        },
        null,
        0
      )
    );
  }

  const failedFiles = reports.filter((r) => r.status === "error");
  const summary = {
    files: reports.length,
    dryRun: reports.filter((r) => r.status === "dry_run").length,
    imported: reports.filter((r) => r.status === "imported").length,
    skippedLedger: reports.filter((r) => r.status === "skipped_ledger").length,
    errors: failedFiles.length,
    plates: Array.from(new Set(reports.flatMap((r) => r.stats?.plates ?? []))).sort(),
    rowsAccepted: reports.reduce((a, r) => a + (r.stats?.rowsAccepted ?? 0), 0),
    macrosAccepted: reports.reduce((a, r) => a + (r.stats?.rowsAcceptedMacros ?? 0), 0),
    driverLoginsAccepted: reports.reduce(
      (a, r) => a + (r.stats?.rowsAcceptedDriverLogins ?? 0),
      0
    ),
    rowsInserted: reports.reduce((a, r) => a + r.inserted, 0),
    skippedOverlap: reports.reduce((a, r) => a + (r.stats?.rowsSkippedOverlap ?? 0), 0),
    internalDuplicates: reports.reduce((a, r) => a + (r.stats?.internalDuplicates ?? 0), 0),
    errorMessages: failedFiles.map((r) => ({ file: r.relativePath, error: r.error })),
    failedFiles: failedFiles.map((r) => r.relativePath),
  };

  console.log("--- RESUMO ---");
  console.log(JSON.stringify(summary, null, 2));

  if (failedFiles.length > 0) {
    console.log("--- ARQUIVOS QUE AINDA FALHARAM ---");
    for (const f of failedFiles) {
      console.log(`- ${f.relativePath}: ${f.error ?? "erro"}`);
    }
    console.log("--- REEXECUTAR (arquivos já no ledger são pulados; só os que falharam entram de novo) ---");
    console.log(buildRerunCommand(args, root));
    console.log(
      "Garanta TC_IMPORT_BASE_URL e TC_IMPORT_SECRET (ou TC_CRON_SECRET) na mesma janela do terminal."
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
