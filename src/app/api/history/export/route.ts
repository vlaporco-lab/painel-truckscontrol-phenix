import { verifyRequestSession } from "@/lib/auth";
import {
  HISTORY_MAX_EXPORT_ROWS,
  computeHistorySummary,
  countHistoryMessages,
  fetchHistoryPage,
  historyCsvHeader,
  historyRowToCsv,
  parseHistoryFilters,
} from "@/lib/history";
import { maskDriverName } from "@/lib/plate-utils";
import { ensureDataReady } from "@/lib/sync-service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function jsonError(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, private",
      Pragma: "no-cache",
    },
  });
}

export async function GET(request: Request) {
  const session = await verifyRequestSession(request);
  if (!session) {
    return jsonError("Autenticação necessária.", 401);
  }

  try {
    const { searchParams } = new URL(request.url);
    const parsed = parseHistoryFilters(searchParams);
    if (!parsed.ok) {
      return jsonError(parsed.error, 400);
    }

    const format = (searchParams.get("format") || "csv").toLowerCase();
    if (format !== "csv" && format !== "json") {
      return jsonError("Formato inválido. Use format=csv ou format=json.", 400);
    }

    const maskLgpd = searchParams.get("maskLgpd") !== "0";
    await ensureDataReady();

    const countRes = await countHistoryMessages(parsed.filters);
    if (!countRes.ok) {
      return jsonError(countRes.error, 400);
    }

    const truncated = countRes.total > HISTORY_MAX_EXPORT_ROWS;
    const exportCap = Math.min(countRes.total, HISTORY_MAX_EXPORT_ROWS);

    const encoder = new TextEncoder();
    const filename =
      format === "csv"
        ? "historico-truckscontrol-phenix.csv"
        : "historico-truckscontrol-phenix.json";

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const push = (chunk: string) => controller.enqueue(encoder.encode(chunk));
        try {
          if (format === "csv") {
            push("\uFEFF");
            push(`# totalMatching=${countRes.total};exported=${exportCap};truncated=${truncated}\r\n`);
            push(`${historyCsvHeader()}\r\n`);

            let cursorDt: string | null = null;
            let cursorMid: string | null = null;
            let exported = 0;

            while (exported < exportCap) {
              const pageLimit = Math.min(500, exportCap - exported);
              const page = await fetchHistoryPage(
                parsed.filters,
                pageLimit,
                cursorDt,
                cursorMid
              );
              if (!page.ok) {
                push(`# error=${page.error}\r\n`);
                break;
              }
              if (page.rows.length === 0) break;

              for (const row of page.rows) {
                const masked = maskLgpd
                  ? { ...row, motNome: maskDriverName(row.motNome) }
                  : row;
                push(
                  `${historyRowToCsv(masked, (name) =>
                    maskLgpd ? maskDriverName(name) : name
                  )}\r\n`
                );
                exported++;
                if (exported >= exportCap) break;
              }

              if (!page.nextCursor || page.rows.length < pageLimit) break;
              const sep = page.nextCursor.indexOf("|");
              cursorDt = page.nextCursor.slice(0, sep);
              cursorMid = page.nextCursor.slice(sep + 1);
            }
          } else {
            const summaryRes = await computeHistorySummary(parsed.filters);
            const summary =
              summaryRes.ok && maskLgpd
                ? {
                    ...summaryRes.summary,
                    drivers: summaryRes.summary.drivers.map((d) => maskDriverName(d) ?? d),
                    driverChanges: summaryRes.summary.driverChanges.map((c) => ({
                      ...c,
                      motNome: maskDriverName(c.motNome),
                    })),
                  }
                : summaryRes.ok
                  ? summaryRes.summary
                  : null;

            push('{"meta":');
            push(
              JSON.stringify({
                totalMatching: countRes.total,
                exportedCap: HISTORY_MAX_EXPORT_ROWS,
                truncated,
                maskLgpd,
              })
            );
            push(',"summary":');
            push(JSON.stringify(summary));
            push(',"rows":[');

            let cursorDt: string | null = null;
            let cursorMid: string | null = null;
            let exported = 0;
            let first = true;

            while (exported < exportCap) {
              const pageLimit = Math.min(500, exportCap - exported);
              const page = await fetchHistoryPage(
                parsed.filters,
                pageLimit,
                cursorDt,
                cursorMid
              );
              if (!page.ok) break;
              if (page.rows.length === 0) break;

              for (const row of page.rows) {
                const masked = maskLgpd
                  ? { ...row, motNome: maskDriverName(row.motNome) }
                  : row;
                if (!first) push(",");
                push(JSON.stringify(masked));
                first = false;
                exported++;
                if (exported >= exportCap) break;
              }

              if (!page.nextCursor || page.rows.length < pageLimit) break;
              const sep = page.nextCursor.indexOf("|");
              cursorDt = page.nextCursor.slice(0, sep);
              cursorMid = page.nextCursor.slice(sep + 1);
            }

            push("]}");
          }
        } catch {
          push(format === "csv" ? "\r\n# export_error=1\r\n" : "");
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type":
          format === "csv"
            ? "text/csv; charset=utf-8"
            : "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store, private",
        Pragma: "no-cache",
        "X-History-Total": String(countRes.total),
        "X-History-Truncated": truncated ? "1" : "0",
      },
    });
  } catch {
    return jsonError("Não foi possível exportar o histórico solicitado.", 500);
  }
}
