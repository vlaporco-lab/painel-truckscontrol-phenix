"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Download,
  FileJson,
  Flame,
  Gauge,
  RefreshCw,
  Route,
  Shield,
  Sparkles,
  Timer,
} from "lucide-react";
import {
  datetimeLocalBrtToIso,
  formatBrtDisplay,
  formatDurationSecondsPtBr,
  formatNumBr,
  getBrtPresetRange,
  type BrtPresetKey,
} from "@/lib/date-brt";
import {
  buildIdleSpeedCsvPtBr,
  buildIdleSpeedMarkdownForClaude,
  triggerBrowserDownload,
} from "@/lib/export-utils";
import { maskDriverName } from "@/lib/plate-utils";
import type {
  DataMode,
  FleetMetadataRow,
  IdleSpeedResponse,
} from "@/lib/types";

interface IdleSpeedTabProps {
  auxMap: Map<string, FleetMetadataRow>;
  refreshTick?: number;
  onAutoRefreshChange?: (refreshing: boolean) => void;
  onModeDetected: (mode: DataMode) => void;
  onUpdated: (iso: string) => void;
}

type SortKey =
  | "placa"
  | "idleSeconds"
  | "evt54Count"
  | "movingSeconds"
  | "avgMovingSpeedKmh"
  | "maxSpeedKmh"
  | "deltaOdmKm";

export function IdleSpeedTab({
  auxMap,
  refreshTick = 0,
  onAutoRefreshChange,
  onModeDetected,
  onUpdated,
}: IdleSpeedTabProps) {
  const initialRange = useRef(getBrtPresetRange("today"));
  const [preset, setPreset] = useState<BrtPresetKey | "custom">("today");
  const [startLocal, setStartLocal] = useState(initialRange.current.startLocal);
  const [endLocal, setEndLocal] = useState(initialRange.current.endLocal);
  const [maskLgpd, setMaskLgpd] = useState(true);
  const [plateSearch, setPlateSearch] = useState("");
  const [onlyWithIdle, setOnlyWithIdle] = useState(false);

  const [data, setData] = useState<IdleSpeedResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedClaude, setCopiedClaude] = useState(false);

  const [sortKey, setSortKey] = useState<SortKey>("idleSeconds");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  const inFlightRef = useRef(false);
  const lastHandledTickRef = useRef(refreshTick);
  const presetRef = useRef(preset);
  const startLocalRef = useRef(startLocal);
  const endLocalRef = useRef(endLocal);
  presetRef.current = preset;
  startLocalRef.current = startLocal;
  endLocalRef.current = endLocal;

  const fetchIdleSpeed = useCallback(
    async (startOverride?: string, endOverride?: string, opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent);
      if (silent && inFlightRef.current) return;

      const startIso = datetimeLocalBrtToIso(startOverride ?? startLocalRef.current);
      const endIso = datetimeLocalBrtToIso(endOverride ?? endLocalRef.current);
      if (!startIso || !endIso) {
        if (!silent) {
          setError("Informe datas válidas em horário de Brasília (BRT).");
        }
        return;
      }

      inFlightRef.current = true;
      if (silent) {
        onAutoRefreshChange?.(true);
      } else {
        setError(null);
        setLoading(true);
      }
      try {
        const qs = new URLSearchParams({ start: startIso, end: endIso });
        const res = await fetch(`/api/idle-speed?${qs.toString()}`, { cache: "no-store" });
        if (res.status === 401) {
          window.location.reload();
          return;
        }
        const json = (await res.json()) as IdleSpeedResponse & { error?: string };
        if (!res.ok) {
          if (!silent) {
            setError(json.error || "Não foi possível calcular motor ligado parado.");
          }
          return;
        }
        setData(json);
        onModeDetected(json.mode);
        onUpdated(json.generatedAtIso);
      } catch {
        if (!silent) {
          setError("Erro de comunicação ao consultar motor ligado parado.");
        }
      } finally {
        inFlightRef.current = false;
        if (silent) {
          onAutoRefreshChange?.(false);
        } else {
          setLoading(false);
        }
      }
    },
    [onAutoRefreshChange, onModeDetected, onUpdated]
  );

  useEffect(() => {
    void fetchIdleSpeed(initialRange.current.startLocal, initialRange.current.endLocal);
  }, [fetchIdleSpeed]);

  useEffect(() => {
    if (refreshTick !== lastHandledTickRef.current) {
      lastHandledTickRef.current = refreshTick;
      const activePreset = presetRef.current;
      if (activePreset === "today" || activePreset === "last6h" || activePreset === "last7d") {
        const fresh = getBrtPresetRange(activePreset);
        if (typeof document === "undefined" || document.activeElement?.tagName !== "INPUT") {
          setStartLocal(fresh.startLocal);
          setEndLocal(fresh.endLocal);
        }
        void fetchIdleSpeed(fresh.startLocal, fresh.endLocal, { silent: true });
      } else {
        void fetchIdleSpeed(startLocalRef.current, endLocalRef.current, { silent: true });
      }
    }
  }, [refreshTick, fetchIdleSpeed]);

  const applyPreset = (key: BrtPresetKey) => {
    const r = getBrtPresetRange(key);
    setPreset(key);
    setStartLocal(r.startLocal);
    setEndLocal(r.endLocal);
    void fetchIdleSpeed(r.startLocal, r.endLocal);
  };

  const filteredRows = useMemo(() => {
    const rows = data?.rows ?? [];
    const q = plateSearch.trim().toLowerCase();
    const list = rows.filter((r) => {
      if (onlyWithIdle && r.idleSeconds <= 0) return false;
      if (q) {
        const aux = auxMap.get(r.placa);
        const hay = [
          r.placa,
          ...r.drivers,
          aux?.filial ?? "",
          aux?.operacao ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      const cmp =
        sortKey === "placa"
          ? a.placa.localeCompare(b.placa)
          : (a[sortKey] as number) - (b[sortKey] as number);
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [data, plateSearch, onlyWithIdle, auxMap, sortKey, sortDir]);

  const maxIdleSec = useMemo(
    () => Math.max(60, ...filteredRows.map((r) => r.idleSeconds)),
    [filteredRows]
  );

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir(key === "placa" ? "asc" : "desc");
    }
  };

  const renderSortIcon = (key: SortKey) => {
    if (sortKey !== key) return <ArrowUpDown className="h-3 w-3 text-slate-400" />;
    return sortDir === "asc" ? (
      <ArrowUp className="h-3 w-3 text-slate-900" />
    ) : (
      <ArrowDown className="h-3 w-3 text-slate-900" />
    );
  };

  const handleExportCsv = () => {
    if (!data) return;
    const csv = buildIdleSpeedCsvPtBr(filteredRows, auxMap, maskLgpd);
    triggerBrowserDownload(csv, "motor-ligado-parado-phenix-truckscontrol.csv", "text/csv;charset=utf-8");
  };

  const handleExportJson = () => {
    if (!data) return;
    const payload = {
      ...data,
      maskLgpd,
      rows: filteredRows.map((r) => ({
        ...r,
        drivers: maskLgpd ? r.drivers.map((d) => maskDriverName(d)) : r.drivers,
      })),
    };
    triggerBrowserDownload(
      JSON.stringify(payload, null, 2),
      "motor-ligado-parado-phenix-truckscontrol.json",
      "application/json;charset=utf-8"
    );
  };

  const handleCopyClaude = async () => {
    if (!data) return;
    const md = buildIdleSpeedMarkdownForClaude(filteredRows, data.kpis, auxMap, {
      startIso: data.startIso,
      endIso: data.endIso,
      mode: data.mode,
      maskLgpd,
      maxGapMinutes: data.maxGapMinutes,
    });
    try {
      await navigator.clipboard.writeText(md);
      setCopiedClaude(true);
      setTimeout(() => setCopiedClaude(false), 2500);
    } catch {
      triggerBrowserDownload(md, "resumo-motor-parado-claude.md", "text/markdown;charset=utf-8");
    }
  };

  const kpis = data?.kpis;
  const hasAux = auxMap.size > 0;

  return (
    <div className="space-y-4">
      {/* Seletor de Período BRT + Exports */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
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
              <span className="ml-1 text-[11px] text-slate-400">
                Janela em BRT (UTC-3) • Teto de gap: 15 min • Exclui macros (vel=-1)
              </span>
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
              <button
                type="button"
                onClick={() => void fetchIdleSpeed()}
                disabled={loading}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                Consultar
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700">
              <input
                type="checkbox"
                checked={maskLgpd}
                onChange={(e) => setMaskLgpd(e.target.checked)}
                className="rounded border-slate-300"
              />
              <Shield className="h-3.5 w-3.5 text-emerald-600" />
              Mascarar motoristas (LGPD)
            </label>

            <button
              type="button"
              onClick={handleExportCsv}
              disabled={!data}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              CSV Excel (;)
            </button>

            <button
              type="button"
              onClick={handleExportJson}
              disabled={!data}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
            >
              <FileJson className="h-3.5 w-3.5" />
              JSON
            </button>

            <button
              type="button"
              onClick={handleCopyClaude}
              disabled={!data}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-blue-700 disabled:opacity-50"
            >
              {copiedClaude ? <Check className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
              {copiedClaude ? "Copiado para Claude!" : "Copiar Resumo Markdown para Claude"}
            </button>
          </div>
        </div>
      </section>

      {/* KPIs Consolidados */}
      {data?.truncated && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
          O período selecionado excedeu o limite de{" "}
          <strong>{(data.messageLimit ?? 50_000).toLocaleString("pt-BR")} mensagens</strong> por consulta.
          Os indicadores exibidos são parciais — reduza a janela de datas para cobertura completa.
        </div>
      )}

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <SummaryCard
          label="Total Motor Ligado Parado"
          value={kpis ? `${formatNumBr(kpis.totalIdleHours, 2)} h` : "—"}
          sub={kpis ? `${kpis.vehiclesWithIdle} de ${kpis.totalVehicles} veículos` : "—"}
          icon={<Flame className="h-4 w-4 text-amber-600" />}
        />
        <SummaryCard
          label="Média / Caminhão"
          value={kpis ? `${formatNumBr(kpis.avgIdleHoursPerVehicle, 2)} h` : "—"}
          sub="No recorte selecionado"
          icon={<Timer className="h-4 w-4 text-slate-600" />}
        />
        <SummaryCard
          label="Alertas evt54"
          value={kpis ? String(kpis.totalEvt54) : "—"}
          sub="Tempo parado excedido"
          icon={<AlertTriangle className="h-4 w-4 text-rose-600" />}
        />
        <SummaryCard
          label="Velocidade Máxima"
          value={kpis ? `${kpis.maxSpeedKmh} km/h` : "—"}
          sub="Excluindo macros (vel=-1)"
          icon={<Gauge className="h-4 w-4 text-blue-600" />}
        />
        <SummaryCard
          label="Km Estimado (Δodm)"
          value={kpis ? `${formatNumBr(kpis.totalDeltaOdmKm, 0)} km` : "—"}
          sub={kpis ? `${formatNumBr(kpis.totalMovingHours, 1)} h em mov.` : "—"}
          icon={<Route className="h-4 w-4 text-emerald-600" />}
        />
      </section>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
          {error}
        </div>
      )}

      {/* Tabela Analítica por Placa */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Motor Ligado Parado &amp; Velocidade por Placa ({filteredRows.length})
            </h2>
            {data && (
              <p className="text-[11px] text-slate-500">
                Período: {formatBrtDisplay(data.startIso)} até {formatBrtDisplay(data.endIso)}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={plateSearch}
              onChange={(e) => setPlateSearch(e.target.value)}
              placeholder="Filtrar placa ou motorista..."
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-slate-900 focus:outline-none"
            />
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={onlyWithIdle}
                onChange={(e) => setOnlyWithIdle(e.target.checked)}
                className="rounded border-slate-300"
              />
              Somente com parado &gt; 0
            </label>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[960px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <th className="px-3.5 py-2.5">
                  <button
                    type="button"
                    onClick={() => toggleSort("placa")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Placa {renderSortIcon("placa")}
                  </button>
                </th>
                {hasAux && <th className="px-3 py-2.5">Filial / Operação</th>}
                <th className="px-3 py-2.5">Motorista(s) no Período</th>
                <th className="px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => toggleSort("idleSeconds")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Motor Ligado Parado {renderSortIcon("idleSeconds")}
                  </button>
                </th>
                <th className="px-3 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort("evt54Count")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Alertas evt54 {renderSortIcon("evt54Count")}
                  </button>
                </th>
                <th className="px-3 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort("movingSeconds")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Em Movimento {renderSortIcon("movingSeconds")}
                  </button>
                </th>
                <th className="px-3 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort("avgMovingSpeedKmh")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Vel. Média {renderSortIcon("avgMovingSpeedKmh")}
                  </button>
                </th>
                <th className="px-3 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort("maxSpeedKmh")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Vel. Máx. {renderSortIcon("maxSpeedKmh")}
                  </button>
                </th>
                <th className="px-3 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort("deltaOdmKm")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Δ Odômetro {renderSortIcon("deltaOdmKm")}
                  </button>
                </th>
                <th className="px-3 py-2.5 text-right">Posições</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && !data ? (
                <tr>
                  <td colSpan={hasAux ? 10 : 9} className="px-4 py-10 text-center text-slate-400">
                    Integrando intervalos de motor ligado parado...
                  </td>
                </tr>
              ) : filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={hasAux ? 10 : 9} className="px-4 py-10 text-center text-slate-400">
                    Nenhum registro encontrado para o período selecionado.
                  </td>
                </tr>
              ) : (
                filteredRows.map((r) => {
                  const aux = auxMap.get(r.placa);
                  const pct = Math.min(100, Math.round((r.idleSeconds / maxIdleSec) * 100));
                  const driversText =
                    r.drivers.length > 0
                      ? r.drivers.map((d) => (maskLgpd ? maskDriverName(d) : d)).join(", ")
                      : "—";

                  return (
                    <tr key={r.veiId} className="hover:bg-slate-50/80">
                      <td className="px-3.5 py-2.5 font-mono font-bold text-slate-900">{r.placa}</td>
                      {hasAux && (
                        <td className="px-3 py-2.5 text-slate-600">
                          {aux ? `${aux.filial || "—"} • ${aux.operacao || "—"}` : "—"}
                        </td>
                      )}
                      <td className="px-3 py-2.5 text-slate-700">{driversText}</td>
                      <td className="min-w-[180px] px-3 py-2.5">
                        <div className="flex items-center justify-between gap-2 tabular-nums">
                          <span className="font-bold text-slate-900">
                            {formatNumBr(r.idleHours, 2)} h
                          </span>
                          <span className="text-[11px] text-slate-500">
                            ({formatDurationSecondsPtBr(r.idleSeconds)})
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                          <div
                            className={`h-full rounded-full ${
                              r.idleHours >= 1.5 ? "bg-amber-500" : "bg-blue-500"
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums">
                        {r.evt54Count > 0 ? (
                          <span className="inline-flex rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-bold text-rose-700 ring-1 ring-rose-200">
                            {r.evt54Count}
                          </span>
                        ) : (
                          <span className="text-slate-400">0</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-slate-700">
                        {formatDurationSecondsPtBr(r.movingSeconds)}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-slate-700">
                        {r.avgMovingSpeedKmh > 0 ? `${formatNumBr(r.avgMovingSpeedKmh, 1)} km/h` : "—"}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums font-semibold text-slate-800">
                        {r.maxSpeedKmh > 0 ? `${r.maxSpeedKmh} km/h` : "—"}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-slate-700">
                        {formatNumBr(r.deltaOdmKm, 1)} km
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-slate-500">
                        {r.validPositionsCount}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function SummaryCard({
  label,
  value,
  sub,
  icon,
}: {
  label: string;
  value: string;
  sub: string;
  icon: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-xs">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          {label}
        </span>
        {icon}
      </div>
      <div className="mt-2 text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
        {value}
      </div>
      <div className="mt-0.5 text-[11px] text-slate-500">{sub}</div>
    </div>
  );
}
