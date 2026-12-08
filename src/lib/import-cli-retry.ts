/** Helpers puros de retry/backoff para o CLI de importação histórica. */

export const IMPORT_CLI_API_MAX_ATTEMPTS = 8;
export const IMPORT_CLI_BACKOFF_BASE_MS = 1000;
export const IMPORT_CLI_BACKOFF_MAX_MS = 30_000;
export const IMPORT_CLI_BATCH_THROTTLE_MS = 250;

export function isRetryableImportStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

export function parseRetryAfterSec(
  header: string | null | undefined,
  body: { retryAfterSec?: unknown } | null | undefined,
  nowMs = Date.now()
): number | null {
  if (header) {
    const asInt = Number(header.trim());
    if (Number.isFinite(asInt) && asInt >= 0) return Math.ceil(asInt);
    const asDate = Date.parse(header);
    if (Number.isFinite(asDate)) {
      return Math.max(1, Math.ceil((asDate - nowMs) / 1000));
    }
  }
  const fromBody = body?.retryAfterSec;
  if (typeof fromBody === "number" && Number.isFinite(fromBody) && fromBody >= 0) {
    return Math.ceil(fromBody);
  }
  return null;
}

/**
 * Calcula espera em ms. Preferência: Retry-After; senão backoff exponencial.
 * `jitterMs` opcional para testes determinísticos (padrão: aleatório pequeno).
 */
export function computeImportBackoffMs(
  attemptIndex: number,
  retryAfterSec: number | null,
  opts?: { jitterMs?: number; baseMs?: number; maxMs?: number }
): number {
  const baseMs = opts?.baseMs ?? IMPORT_CLI_BACKOFF_BASE_MS;
  const maxMs = opts?.maxMs ?? IMPORT_CLI_BACKOFF_MAX_MS;
  const jitter =
    opts?.jitterMs ??
    (retryAfterSec != null && retryAfterSec > 0
      ? Math.floor(Math.random() * 250)
      : Math.floor(Math.random() * 400));

  if (retryAfterSec != null && retryAfterSec > 0) {
    return Math.min(maxMs, retryAfterSec * 1000 + jitter);
  }
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attemptIndex - 1));
  return Math.min(maxMs, exp + jitter);
}
