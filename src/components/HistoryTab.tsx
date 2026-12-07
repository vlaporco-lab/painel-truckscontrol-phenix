"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Download,
  ExternalLink,
  FileJson,
  History,
  MapPin,
  RefreshCw,
  Search,
  Shield,
  Truck,
  User,
} from "lucide-react";
import {
  datetimeLocalBrtToIso,
  formatBrtDisplay,
  formatDurationSecondsPtBr,
  formatNumBr,
  getBrtPresetRange,
  type BrtPresetKey,
} from "@/lib/date-brt";
import { maskDriverName } from "@/lib/plate-utils";
import type { DataMode, HistoryMessageRow, HistoryResponse } from "@/lib/types";

interface HistoryTabProps {
  refreshTick?: number;
  onAutoRefreshChange?: (refreshing: boolean) => void;
  onModeDetected: (mode: DataMode) => void;
  onUpdated: (iso: string) => void;
}

function tpMsgLabel(tp: number): string {
  if (tp === 2) return "Posição";
  if (tp === 3) return "Macro";
  if (tp === 1) return "Evento";
  return `tpMsg ${tp}`;
}

export function HistoryTab({
  refreshTick = 0,
  onAutoRefreshChange,
  onModeDetected,
  onUpdated,
}: HistoryTabProps) {
  const initialRange = useRef(getBrtPresetRange("today"));
  const [preset, setPreset] = useState<BrtPresetKey | "custom">("today");
  const [startLocal, setStartLocal] = useState(initialRange.current.startLocal);
  const [endLocal, setEndLocal] = useState(initialRange.current.endLocal);
  const [platesRaw, setPlatesRaw] = useState("");
  const [driverRaw, setDriverRaw] = useState("");
  const [motIdRaw, setMotIdRaw] = useState("");
  const [maskLgpd, setMaskLgpd] = useState(true);

  const [data, setData] = useState<HistoryResponse | null>(null);
  const [extraRows, setExtraRows] = useState<HistoryMessageRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState<"csv" | "json" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const inFlightRef = useRef(false);
  const lastHandledTickRef = useRef(refreshTick);
  const queryKeyRef = useRef("");

  const buildQuery = useCallback(
    (
      startOverride?: string,
      endOverride?: string,
      cursor?: string | null
    ): { ok: true; qs: URLSearchParams } | { ok: false; error: string } => {
      const startIso = datetimeLocalBrtToIso(startOverride ?? startLocal);
      const endIso = datetimeLocalBrtToIso(endOverride ?? endLocal);
      if (!startIso || !endIso) {
        return { ok: false, error: "Informe datas válidas em horário de Brasília (BRT)." };
      }
      if (!platesRaw.trim() && !driverRaw.trim() && !motIdRaw.trim()) {
        return {
          ok: false,
          error: "Informe ao menos uma placa (lista aceita) e/ou motorista (nome ou motId).",
        };
      }

      const qs = new URLSearchParams({
        start: startIso,
        end: endIso,
        maskLgpd: maskLgpd ? "1" : "0",
        limit: "200",
      });
      if (platesRaw.trim()) qs.set("plates", platesRaw.trim());
      if (driverRaw.trim()) qs.set("driver", driverRaw.trim());
      if (motIdRaw.trim()) qs.set("motId", motIdRaw.trim());
      if (cursor) {
        qs.set("cursor", cursor);
        qs.set("summary", "0");
      }
      return { ok: true, qs };
    },
    [startLocal, endLocal, platesRaw, driverRaw, motIdRaw, maskLgpd]
  );

  const loadHistory = useCallback(
    async (opts?: { silent?: boolean; start?: string; end?: string }) => {
      const silent = Boolean(opts?.silent);
      if (silent && inFlightRef.current) return;

      const built = buildQuery(opts?.start, opts?.end);
      if (!built.ok) {
        if (!silent) setError(built.error);
        return;
      }

      inFlightRef.current = true;
      if (silent) onAutoRefreshChange?.(true);
      else {
        setError(null);
        setLoading(true);
      }

      try {
        const res = await fetch(`/api/history?${built.qs.toString()}`, { cache: "no-store" });
        if (res.status === 401) {
          window.location.reload();
          return;
        }
        const json = (await res.json()) as HistoryResponse & { error?: string };
        if (!res.ok) {
          if (!silent) setError(json.error || "Não foi possível carregar o histórico.");
          return;
        }
        setData(json);
        setExtraRows([]);
        queryKeyRef.current = built.qs.toString();
        onModeDetected(json.mode);
        onUpdated(json.generatedAtIso);
      } catch {
        if (!silent) setError("Erro de rede ao consultar o histórico.");
      } finally {
        inFlightRef.current = false;
        if (silent) onAutoRefreshChange?.(false);
        else setLoading(false);
      }
    },
    [buildQuery, onAutoRefreshChange, onModeDetected, onUpdated]
  );

  useEffect(() => {
    // Não carrega automaticamente sem filtro de placa/motorista
  }, []);

  useEffect(() => {
    if (refreshTick !== lastHandledTickRef.current) {
      lastHandledTickRef.current = refreshTick;
      if (data) void loadHistory({ silent: true });
    }
  }, [refreshTick, loadHistory, data]);

  const applyPreset = (key: BrtPresetKey) => {
    const r = getBrtPresetRange(key);
    setPreset(key);
    setStartLocal(r.startLocal);
    setEndLocal(r.endLocal);
  };

  const allRows = useMemo(() => {
    if (!data) return [];
    return [...data.rows, ...extraRows];
  }, [data, extraRows]);

  const loadMore = async () => {
    if (!data?.nextCursor || loadingMore) return;
    const built = buildQuery();
    if (!built.ok) {
      setError(built.error);
      return;
    }
    built.qs.set("cursor", data.nextCursor);
    built.qs.set("summary", "0");
    setLoadingMore(true);
    setError(null);
    try {
      const res = await fetch(`/api/history?${built.qs.toString()}`, { cache: "no-store" });
      if (res.status === 401) {
        window.location.reload();
        return;
      }
      const json = (await res.json()) as HistoryResponse & { error?: string };
      if (!res.ok) {
        setError(json.error || "Não foi possível carregar mais páginas.");
        return;
      }
      setExtraRows((prev) => [...prev, ...json.rows]);
      setData((prev) =>
        prev
          ? {
              ...prev,
              nextCursor: json.nextCursor,
              hasMore: json.hasMore,
              generatedAtIso: json.generatedAtIso,
            }
          : json
      );
      onUpdated(json.generatedAtIso);
    } catch {
      setError("Erro de rede ao paginar o histórico.");
    } finally {
      setLoadingMore(false);
    }
  };

  const handleExport = async (format: "csv" | "json") => {
    const built = buildQuery();
    if (!built.ok) {
      setError(built.error);
      return;
    }
    built.qs.set("format", format);
    setExporting(format);
    setError(null);
    try {
      const res = await fetch(`/api/history/export?${built.qs.toString()}`, {
        cache: "no-store",
      });
      if (res.status === 401) {
        window.location.reload();
        return;
      }
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(json?.error || "Falha na exportação do histórico.");
        return;
      }
      const blob = await res.blob();
      const truncated = res.headers.get("X-History-Truncated") === "1";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download =
        format === "csv"
          ? "historico-truckscontrol-phenix.csv"
          : "historico-truckscontrol-phenix.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      if (truncated) {
        setError(
          "Exportação concluída com aviso: o período excedeu 100.000 mensagens e foi truncado. Reduza o intervalo ou filtre por placa."
        );
      }
    } catch {
      setError("Erro de rede ao exportar o histórico.");
    } finally {
      setExporting(null);
    }
  };

  const summary = data?.summary;

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <div className="mb-3 flex items-center gap-2">
          <History className="h-4 w-4 text-slate-700" />
          <h2 className="text-sm font-semibold text-slate-900">
            Histórico completo por placa e/ou motorista
          </h2>
          <span className="text-[11px] text-slate-400">
            Máx. 31 dias por consulta • paginação explícita • exportação server-side
          </span>
        </div>

        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { key: "today", label: "Hoje" },
                { key: "last6h", label: "Últimas 6h" },
                { key: "yesterday", label: "Ontem" },
                { key: "last7d", label: "Últimos 7 dias" },
              ] as const
            ).map((p) => (
              <button
                key={p.key}
                type="button"
                onClick={() => applyPreset(p.key)}
                className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  preset === p.key
                    ? "bg-slate-900 text-white"
                    : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="datetime-local"
              value={startLocal}
              onChange={(e) => {
                setPreset("custom");
                setStartLocal(e.target.value);
              }}
              aria-label="Início do período BRT"
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
            />
            <span className="text-xs text-slate-400">até</span>
            <input
              type="datetime-local"
              value={endLocal}
              onChange={(e) => {
                setPreset("custom");
                setEndLocal(e.target.value);
              }}
              aria-label="Fim do período BRT"
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
            />
          </div>

          <div className="grid gap-2 md:grid-cols-3">
            <label className="block text-xs text-slate-600">
              <span className="mb-1 inline-flex items-center gap-1 font-semibold">
                <Truck className="h-3.5 w-3.5" />
                Placa(s)
              </span>
              <textarea
                value={platesRaw}
                onChange={(e) => setPlatesRaw(e.target.value)}
                rows={2}
                placeholder="Uma ou várias (placa composta → 1ª placa)"
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-800"
              />
            </label>
            <label className="block text-xs text-slate-600">
              <span className="mb-1 inline-flex items-center gap-1 font-semibold">
                <User className="h-3.5 w-3.5" />
                Motorista (nome)
              </span>
              <input
                value={driverRaw}
                onChange={(e) => setDriverRaw(e.target.value)}
                placeholder="Parte do nome"
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
              />
            </label>
            <label className="block text-xs text-slate-600">
              <span className="mb-1 inline-flex items-center gap-1 font-semibold">
                <Search className="h-3.5 w-3.5" />
                motId
              </span>
              <input
                value={motIdRaw}
                onChange={(e) => setMotIdRaw(e.target.value)}
                placeholder="ID numérico"
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-800"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={maskLgpd}
                onChange={(e) => setMaskLgpd(e.target.checked)}
                className="rounded border-slate-300"
              />
              <Shield className="h-3.5 w-3.5 text-slate-500" />
              Mascarar motoristas (LGPD)
            </label>

            <button
              type="button"
              onClick={() => void loadHistory()}
              disabled={loading}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              {loading ? "Consultando..." : "Consultar histórico"}
            </button>

            <button
              type="button"
              onClick={() => void handleExport("csv")}
              disabled={!data || exporting !== null}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              {exporting === "csv" ? "Exportando..." : "CSV Excel (;)"}
            </button>

            <button
              type="button"
              onClick={() => void handleExport("json")}
              disabled={!data || exporting !== null}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <FileJson className="h-3.5 w-3.5" />
              {exporting === "json" ? "Exportando..." : "JSON"}
            </button>
          </div>
        </div>
      </section>

      {error && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
          {error}
        </div>
      )}

      {data?.truncatedTotal && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
          O resumo/exportação deste período pode estar parcial (teto de 100.000 mensagens). Use
          paginação na tela e reduza o intervalo se necessário.
        </div>
      )}

      {summary && data && (
        <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <SummaryCard
            label="Mensagens"
            value={formatNumBr(data.totalMatching, 0)}
            sub={`${allRows.length} carregadas na tela`}
          />
          <SummaryCard
            label="Em movimento"
            value={`${formatNumBr(summary.movingHours, 2)} h`}
            sub={formatDurationSecondsPtBr(summary.movingSeconds)}
          />
          <SummaryCard
            label="Motor ligado parado"
            value={`${formatNumBr(summary.idleHours, 2)} h`}
            sub={`${summary.evt54Count} alerta(s) evt54`}
          />
          <SummaryCard
            label="Δ Odômetro"
            value={`${formatNumBr(summary.deltaOdmKm, 1)} km`}
            sub={`Máx ${summary.maxSpeedKmh} km/h`}
          />
          <SummaryCard
            label="Macros / Trocas"
            value={`${summary.macrosCount} / ${summary.driverChangesCount}`}
            sub={`${summary.offlineCount} offline (mLog)`}
          />
          <SummaryCard
            label="Motoristas"
            value={String(summary.drivers.length)}
            sub={summary.drivers.slice(0, 2).join(" · ") || "—"}
          />
        </section>
      )}

      {data && (
        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
          <div className="border-b border-slate-200 px-4 py-3">
            <h3 className="text-sm font-semibold text-slate-900">
              Linha do tempo ({formatBrtDisplay(summary?.firstMessageIso)} →{" "}
              {formatBrtDisplay(summary?.lastMessageIso)})
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1100px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="px-3 py-2.5">Data/Hora</th>
                  <th className="px-3 py-2.5">Placa</th>
                  <th className="px-3 py-2.5">Tipo</th>
                  <th className="px-3 py-2.5">Local</th>
                  <th className="px-3 py-2.5 text-right">Vel</th>
                  <th className="px-3 py-2.5 text-right">Odm</th>
                  <th className="px-3 py-2.5">Motorista</th>
                  <th className="px-3 py-2.5">Macro / Eventos</th>
                  <th className="px-3 py-2.5">Mapa</th>
                </tr>
              </thead>
              <tbody>
                {allRows.map((row) => (
                  <tr key={row.mId} className="border-b border-slate-100 align-top hover:bg-slate-50/80">
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-700">
                      {formatBrtDisplay(row.dtIso)}
                      {row.mLog && (
                        <div className="text-[10px] font-sans text-amber-700">offline (mLog)</div>
                      )}
                    </td>
                    <td className="px-3 py-2 font-semibold text-slate-900">{row.placa}</td>
                    <td className="px-3 py-2 text-slate-700">{tpMsgLabel(row.tpMsg)}</td>
                    <td className="px-3 py-2 text-slate-600">
                      {[row.mun, row.uf].filter(Boolean).join("/") || "—"}
                      {(row.rod || row.rua) && (
                        <div className="text-[11px] text-slate-400">
                          {[row.rod, row.rua].filter(Boolean).join(" · ")}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                      {row.vel === null ? "—" : row.vel}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                      {row.odm === null ? "—" : formatNumBr(row.odm, 0)}
                    </td>
                    <td className="px-3 py-2 text-slate-700">
                      {maskLgpd ? maskDriverName(row.motNome) : row.motNome || "—"}
                      {row.motId ? (
                        <div className="font-mono text-[10px] text-slate-400">#{row.motId}</div>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 text-slate-700">
                      {row.macroName || "—"}
                      {row.kmDigitado && (
                        <div className="text-[11px] text-slate-500">KM dig.: {row.kmDigitado}</div>
                      )}
                      {(row.evt54 || row.evt59 || row.evt4 !== null) && (
                        <div className="mt-0.5 flex flex-wrap gap-1 text-[10px]">
                          {row.evt4 !== null && (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5">evt4={row.evt4}</span>
                          )}
                          {row.evt54 && (
                            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-800">
                              evt54
                            </span>
                          )}
                          {row.evt59 && (
                            <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-indigo-800">
                              troca mot.
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      {row.mapUrl ? (
                        <a
                          href={row.mapUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-blue-700 hover:underline"
                        >
                          <MapPin className="h-3.5 w-3.5" />
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
                {allRows.length === 0 && (
                  <tr>
                    <td colSpan={9} className="px-4 py-8 text-center text-slate-500">
                      Nenhuma mensagem no período/filtro informado.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {data.hasMore && (
            <div className="border-t border-slate-200 px-4 py-3 text-center">
              <button
                type="button"
                onClick={() => void loadMore()}
                disabled={loadingMore}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
              >
                {loadingMore ? "Carregando..." : `Carregar mais (restam ~${Math.max(0, data.totalMatching - allRows.length)})`}
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function SummaryCard({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub: string;
}) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-3.5 py-3 shadow-xs">
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-1 text-lg font-semibold tabular-nums text-slate-900">{value}</div>
      <div className="mt-0.5 truncate text-[11px] text-slate-500">{sub}</div>
    </div>
  );
}
