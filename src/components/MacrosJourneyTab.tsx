"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ClipboardList,
  Clock,
  MapPin,
  RefreshCw,
  Search,
  Truck,
  UserCheck,
} from "lucide-react";
import {
  datetimeLocalBrtToIso,
  formatBrtDisplay,
  formatDurationMinutesPtBr,
  formatNumBr,
  getBrtPresetRange,
  type BrtPresetKey,
} from "@/lib/date-brt";
import { ALL_JOURNEY_FUNCTIONS } from "@/lib/phenix-macros";
import type {
  DataMode,
  JourneyFunction,
  MacrosJourneyResponse,
} from "@/lib/types";

interface MacrosJourneyTabProps {
  initialPlateFilter: string | null;
  refreshTick?: number;
  onAutoRefreshChange?: (refreshing: boolean) => void;
  onConsumeInitialPlate: () => void;
  onModeDetected: (mode: DataMode) => void;
  onUpdated: (iso: string) => void;
}

const FUNC_BADGE_MAP: Record<JourneyFunction | "Sem macro no período", string> = {
  "Início de Direção": "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200",
  "Início de Jornada": "bg-blue-50 text-blue-700 ring-1 ring-blue-200",
  "Início de Descanso": "bg-amber-50 text-amber-800 ring-1 ring-amber-200",
  "Início de Refeição": "bg-orange-50 text-orange-800 ring-1 ring-orange-200",
  "Início de Interjornada": "bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200",
  "Início de Descanso Semanal": "bg-purple-50 text-purple-700 ring-1 ring-purple-200",
  "[Sem Função]": "bg-slate-100 text-slate-600 ring-1 ring-slate-200",
  "Sem macro no período": "bg-slate-100 text-slate-500 ring-1 ring-slate-200",
};

export function MacrosJourneyTab({
  initialPlateFilter,
  refreshTick = 0,
  onAutoRefreshChange,
  onConsumeInitialPlate,
  onModeDetected,
  onUpdated,
}: MacrosJourneyTabProps) {
  const initialRange = useRef(getBrtPresetRange("today"));
  const [preset, setPreset] = useState<BrtPresetKey | "custom">("today");
  const [startLocal, setStartLocal] = useState(initialRange.current.startLocal);
  const [endLocal, setEndLocal] = useState(initialRange.current.endLocal);

  const [plateFilter, setPlateFilter] = useState("");
  const [driverFilter, setDriverFilter] = useState("");
  const [funcFilter, setFuncFilter] = useState<string>("all");
  const [viewMode, setViewMode] = useState<"feed" | "by_vehicle">("feed");

  const [data, setData] = useState<MacrosJourneyResponse | null>(null);
  const [baselineDistribution, setBaselineDistribution] = useState<
    MacrosJourneyResponse["stateDistribution"] | null
  >(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const inFlightRef = useRef(false);
  const lastHandledTickRef = useRef(refreshTick);
  const presetRef = useRef(preset);
  const startLocalRef = useRef(startLocal);
  const endLocalRef = useRef(endLocal);
  const plateFilterRef = useRef(plateFilter);
  const driverFilterRef = useRef(driverFilter);
  const funcFilterRef = useRef(funcFilter);
  const skipNextPlateDriverDebounceRef = useRef(false);
  const plateDriverReadyRef = useRef(false);
  const funcReadyRef = useRef(false);
  presetRef.current = preset;
  startLocalRef.current = startLocal;
  endLocalRef.current = endLocal;
  plateFilterRef.current = plateFilter;
  driverFilterRef.current = driverFilter;
  funcFilterRef.current = funcFilter;

  useEffect(() => {
    if (initialPlateFilter) {
      skipNextPlateDriverDebounceRef.current = true;
      setPlateFilter(initialPlateFilter);
      onConsumeInitialPlate();
    }
  }, [initialPlateFilter, onConsumeInitialPlate]);

  const fetchMacros = useCallback(
    async (startOverride?: string, endOverride?: string, opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent);
      if (silent && inFlightRef.current) return;

      const startIso = datetimeLocalBrtToIso(startOverride ?? startLocalRef.current);
      const endIso = datetimeLocalBrtToIso(endOverride ?? endLocalRef.current);
      if (!startIso || !endIso) {
        if (!silent) {
          setError("Informe datas válidas em BRT.");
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
        const plate = plateFilterRef.current.trim();
        const driver = driverFilterRef.current.trim();
        const funcao = funcFilterRef.current.trim() || "all";
        if (plate) qs.set("placa", plate);
        if (driver) qs.set("driver", driver);
        // "Sem macro no período" é estado derivado da visão por placa — não há evento SQL.
        if (funcao && funcao !== "all" && funcao !== "Sem macro no período") {
          qs.set("funcao", funcao);
        }
        const res = await fetch(`/api/macros?${qs.toString()}`, { cache: "no-store" });
        if (res.status === 401) {
          window.location.reload();
          return;
        }
        const json = (await res.json()) as MacrosJourneyResponse & { error?: string };
        if (!res.ok) {
          if (!silent) {
            setError(json.error || "Não foi possível carregar macros e jornada.");
          }
          return;
        }
        setData(json);
        // Baseline da distribuição: resposta sem filtro de função de jornada.
        if (funcao === "all" || funcao === "Sem macro no período") {
          setBaselineDistribution(json.stateDistribution);
        }
        onModeDetected(json.mode);
        onUpdated(json.generatedAtIso);
      } catch {
        if (!silent) {
          setError("Erro de comunicação ao consultar macros.");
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
    void fetchMacros(initialRange.current.startLocal, initialRange.current.endLocal);
  }, [fetchMacros]);

  // Placa/motorista: refetch no servidor com debounce (pula a 1ª montagem).
  useEffect(() => {
    if (!plateDriverReadyRef.current) {
      plateDriverReadyRef.current = true;
      return;
    }
    if (skipNextPlateDriverDebounceRef.current) {
      skipNextPlateDriverDebounceRef.current = false;
      void fetchMacros();
      return;
    }
    const timer = window.setTimeout(() => {
      void fetchMacros();
    }, 350);
    return () => window.clearTimeout(timer);
  }, [plateFilter, driverFilter, fetchMacros]);

  // Função de jornada: refetch imediato no servidor (pula a 1ª montagem).
  useEffect(() => {
    if (!funcReadyRef.current) {
      funcReadyRef.current = true;
      return;
    }
    void fetchMacros();
  }, [funcFilter, fetchMacros]);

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
        void fetchMacros(fresh.startLocal, fresh.endLocal, { silent: true });
      } else {
        void fetchMacros(startLocalRef.current, endLocalRef.current, { silent: true });
      }
    }
  }, [refreshTick, fetchMacros]);

  const applyPreset = (key: BrtPresetKey) => {
    const r = getBrtPresetRange(key);
    setPreset(key);
    setStartLocal(r.startLocal);
    setEndLocal(r.endLocal);
    void fetchMacros(r.startLocal, r.endLocal);
  };

  const distribution = baselineDistribution ?? data?.stateDistribution ?? [];
  const filteredFeed =
    funcFilter === "Sem macro no período" ? [] : (data?.feed ?? []);
  const filteredVehicles =
    funcFilter === "Sem macro no período"
      ? (data?.byVehicle ?? []).filter((v) => v.currentFunction === "Sem macro no período")
      : (data?.byVehicle ?? []);

  return (
    <div className="space-y-4">
      {/* Distribuição de Estados Atuais de Jornada */}
      <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-8">
        {distribution.map((item) => {
          const isSelected = funcFilter === item.funcao;
          return (
            <button
              key={item.funcao}
              type="button"
              onClick={() => setFuncFilter((prev) => (prev === item.funcao ? "all" : item.funcao))}
              className={`flex cursor-pointer flex-col justify-between rounded-xl border bg-white p-3 text-left shadow-xs transition hover:bg-slate-50 ${
                isSelected ? "border-slate-900 ring-2 ring-slate-900/15" : "border-slate-200"
              }`}
            >
              <span className="line-clamp-2 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                {item.funcao}
              </span>
              <span className="mt-1.5 text-xl font-bold text-slate-900 tabular-nums">
                {item.count}
              </span>
            </button>
          );
        })}
      </section>

      {/* Filtros & Janela BRT */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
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
              <input
                type="datetime-local"
                value={startLocal}
                onChange={(e) => {
                  setPreset("custom");
                  setStartLocal(e.target.value);
                }}
                className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800"
              />
              <span className="text-xs text-slate-400">até</span>
              <input
                type="datetime-local"
                value={endLocal}
                onChange={(e) => {
                  setPreset("custom");
                  setEndLocal(e.target.value);
                }}
                className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800"
              />
              <button
                type="button"
                onClick={() => void fetchMacros()}
                disabled={loading}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                Atualizar
              </button>
            </div>

            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5">
              <button
                type="button"
                onClick={() => setViewMode("feed")}
                className={`cursor-pointer rounded-md px-3 py-1 text-xs font-semibold ${
                  viewMode === "feed" ? "bg-white text-slate-900 shadow-xs" : "text-slate-600"
                }`}
              >
                Feed Cronológico ({filteredFeed.length})
              </button>
              <button
                type="button"
                onClick={() => setViewMode("by_vehicle")}
                className={`cursor-pointer rounded-md px-3 py-1 text-xs font-semibold ${
                  viewMode === "by_vehicle" ? "bg-white text-slate-900 shadow-xs" : "text-slate-600"
                }`}
              >
                Visão por Placa ({filteredVehicles.length})
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-[180px] flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={plateFilter}
                onChange={(e) => setPlateFilter(e.target.value)}
                placeholder="Filtrar por placa (ex.: PHX1A01)"
                className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pr-3 pl-8 text-xs text-slate-800 focus:border-slate-900 focus:outline-none"
              />
            </div>

            <div className="relative min-w-[180px] flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={driverFilter}
                onChange={(e) => setDriverFilter(e.target.value)}
                placeholder="Filtrar por motorista"
                className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pr-3 pl-8 text-xs text-slate-800 focus:border-slate-900 focus:outline-none"
              />
            </div>

            <select
              value={funcFilter}
              onChange={(e) => setFuncFilter(e.target.value)}
              aria-label="Filtrar por função de jornada"
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
            >
              <option value="all">Todas as funções de jornada</option>
              {ALL_JOURNEY_FUNCTIONS.map((fn) => (
                <option key={fn} value={fn}>
                  {fn}
                </option>
              ))}
              <option value="troca_motorista">Trocas de Motorista (evt59)</option>
            </select>
          </div>
        </div>
      </section>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
          {error}
        </div>
      )}

      {data?.truncated && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
          O período selecionado excedeu o limite de{" "}
          <strong>{(data.rowLimit ?? 1000).toLocaleString("pt-BR")} eventos</strong> por consulta.
          O feed e a visão por placa estão parciais — refine placa, motorista, função ou a janela de
          datas.
        </div>
      )}

      {/* Feed Cronológico ou Visão Analítica por Placa */}
      {viewMode === "feed" ? (
        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
          <div className="border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">
              Linha do Tempo de Macros &amp; Trocas de Motorista (evt59)
            </h2>
          </div>

          <div className="divide-y divide-slate-100">
            {loading && !data ? (
              <div className="px-4 py-10 text-center text-xs text-slate-400">
                Carregando feed de macros...
              </div>
            ) : filteredFeed.length === 0 ? (
              <div className="px-4 py-10 text-center text-xs text-slate-400">
                Nenhuma macro ou autenticação de motorista encontrada neste filtro.
              </div>
            ) : (
              filteredFeed.map((item) => {
                const isSwap = item.kind === "troca_motorista";
                return (
                  <div
                    key={item.mId}
                    className="flex flex-col gap-2 px-4 py-3 transition hover:bg-slate-50/70 md:flex-row md:items-start md:justify-between"
                  >
                    <div className="flex items-start gap-3">
                      <div
                        className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                          isSwap ? "bg-indigo-50 text-indigo-600" : "bg-slate-100 text-slate-700"
                        }`}
                      >
                        {isSwap ? (
                          <UserCheck className="h-4 w-4" />
                        ) : (
                          <ClipboardList className="h-4 w-4" />
                        )}
                      </div>

                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-bold text-slate-900">
                            {item.placa}
                          </span>
                          <span className="text-xs font-semibold text-slate-800">
                            {item.macroName}
                          </span>
                          {isSwap ? (
                            <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 ring-1 ring-indigo-200">
                              Login Motorista (evt59)
                            </span>
                          ) : (
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${FUNC_BADGE_MAP[item.funcaoJornada]}`}
                            >
                              {item.funcaoJornada}
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
                          <span>
                            Motorista:{" "}
                            <strong className="font-medium text-slate-700">
                              {item.motNome || "Não informado"}
                            </strong>
                          </span>
                          {item.mun && (
                            <span className="inline-flex items-center gap-1">
                              <MapPin className="h-3 w-3 text-slate-400" />
                              {item.mun}/{item.uf ?? ""}
                              {item.rua ? ` • ${item.rua}` : ""}
                            </span>
                          )}
                          {item.odm !== null && (
                            <span className="tabular-nums">
                              Odm: {formatNumBr(item.odm, 0)} km
                            </span>
                          )}
                        </div>

                        {/* Decodificação limpa do dMac */}
                        {item.dMac && (
                          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                            {item.dMac.destino && (
                              <span className="rounded bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-800">
                                Destino: {item.dMac.destino}
                              </span>
                            )}
                            {item.dMac.km && (
                              <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-700">
                                KM: {item.dMac.km}
                              </span>
                            )}
                            {item.dMac.local && (
                              <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700">
                                Local: {item.dMac.local}
                              </span>
                            )}
                            {item.dMac.hora && (
                              <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700">
                                Hora: {item.dMac.hora}
                              </span>
                            )}
                            {item.dMac.trajeto && (
                              <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700">
                                Trajeto: {item.dMac.trajeto}
                              </span>
                            )}
                            {item.dMac.observacao && (
                              <span className="rounded bg-amber-50 px-2 py-0.5 text-[11px] text-amber-900">
                                {item.dMac.observacao}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-slate-500 tabular-nums">
                      <Clock className="h-3.5 w-3.5 text-slate-400" />
                      {formatBrtDisplay(item.dtIso)}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      ) : (
        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
          <div className="border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">
              Visão Analítica de Jornada por Placa ({filteredVehicles.length})
            </h2>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="px-3.5 py-2.5">Placa</th>
                  <th className="px-3 py-2.5">Motorista</th>
                  <th className="px-3 py-2.5">Função de Jornada Atual</th>
                  <th className="px-3 py-2.5">Última Macro</th>
                  <th className="px-3 py-2.5 text-right">Tempo no Estado</th>
                  <th className="px-3 py-2.5 text-right">Macros</th>
                  <th className="px-3 py-2.5 text-right">Trocas evt59</th>
                  <th className="px-3 py-2.5 text-right">Horário (BRT)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredVehicles.map((v) => (
                  <tr key={v.veiId} className="hover:bg-slate-50/80">
                    <td className="px-3.5 py-2.5">
                      <button
                        type="button"
                        onClick={() => {
                          setPlateFilter(v.placa);
                          setViewMode("feed");
                        }}
                        className="inline-flex cursor-pointer items-center gap-1.5 font-mono font-bold text-blue-700 hover:underline"
                      >
                        <Truck className="h-3.5 w-3.5 text-slate-400" />
                        {v.placa}
                      </button>
                    </td>
                    <td className="px-3 py-2.5 text-slate-700">{v.motAtual || "—"}</td>
                    <td className="px-3 py-2.5">
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${FUNC_BADGE_MAP[v.currentFunction]}`}
                      >
                        {v.currentFunction}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-slate-700">{v.currentMacroName || "—"}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums font-medium text-slate-800">
                      {formatDurationMinutesPtBr(v.minutesInCurrentState)}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-slate-700">
                      {v.macrosCount}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-slate-700">
                      {v.driverChangesCount}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-slate-500">
                      {formatBrtDisplay(v.lastMacroAtIso)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
