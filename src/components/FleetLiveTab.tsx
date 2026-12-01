"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BatteryCharging,
  ClipboardList,
  ExternalLink,
  Filter,
  Flame,
  Gauge,
  MapPin,
  PowerOff,
  Radio,
  RefreshCw,
  Search,
  Truck,
  WifiOff,
} from "lucide-react";
import { formatBrtTimeOnly, formatNumBr } from "@/lib/date-brt";
import { parsePastedPlates } from "@/lib/plate-utils";
import type {
  DataMode,
  FleetLiveResponse,
  FleetLiveVehicle,
  FleetMetadataRow,
  VehicleLiveStatus,
} from "@/lib/types";

interface FleetLiveTabProps {
  auxMap: Map<string, FleetMetadataRow>;
  refreshTick?: number;
  onAutoRefreshChange?: (refreshing: boolean) => void;
  onModeDetected: (mode: DataMode) => void;
  onUpdated: (iso: string) => void;
  onPlatesDiscovered: (plates: string[]) => void;
  onInspectMacros: (plate: string) => void;
}

type SortKey =
  | "placa"
  | "motAtual"
  | "lastUpdateIso"
  | "status"
  | "vel"
  | "odm"
  | "mun"
  | "bat";

const STATUS_BADGE: Record<VehicleLiveStatus, { label: string; cls: string }> = {
  em_movimento: {
    label: "Em Movimento",
    cls: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200",
  },
  motor_ligado_parado: {
    label: "Motor Ligado Parado",
    cls: "bg-amber-50 text-amber-800 ring-1 ring-amber-300",
  },
  desligado: {
    label: "Desligado",
    cls: "bg-slate-100 text-slate-700 ring-1 ring-slate-200",
  },
  sem_sinal: {
    label: "Sem Sinal (>2h)",
    cls: "bg-rose-50 text-rose-700 ring-1 ring-rose-200",
  },
};

export function FleetLiveTab({
  auxMap,
  refreshTick = 0,
  onAutoRefreshChange,
  onModeDetected,
  onUpdated,
  onPlatesDiscovered,
  onInspectMacros,
}: FleetLiveTabProps) {
  const [data, setData] = useState<FleetLiveResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncingNow, setSyncingNow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const lastHandledTickRef = useRef(refreshTick);

  // Filters
  const [search, setSearch] = useState("");
  const [pastedPlatesRaw, setPastedPlatesRaw] = useState("");
  const [showPasteBox, setShowPasteBox] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [filialFilter, setFilialFilter] = useState<string>("all");

  // Sorting
  const [sortKey, setSortKey] = useState<SortKey>("status");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  const loadFleet = useCallback(
    async (opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent);
      if (silent && inFlightRef.current) return;
      inFlightRef.current = true;
      if (silent) {
        onAutoRefreshChange?.(true);
      } else {
        setError(null);
        setLoading(true);
      }
      try {
        const res = await fetch("/api/fleet", { cache: "no-store" });
        if (res.status === 401) {
          window.location.reload();
          return;
        }
        const json = (await res.json()) as FleetLiveResponse & { error?: string };
        if (!res.ok) {
          if (!silent) {
            setError(json.error || "Não foi possível carregar a frota ao vivo.");
          }
          return;
        }
        setData(json);
        onModeDetected(json.mode);
        onUpdated(json.generatedAtIso);
        onPlatesDiscovered(json.vehicles.map((v) => v.placa));
      } catch {
        if (!silent) {
          setError("Erro de rede ao consultar a frota ao vivo.");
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
    [onAutoRefreshChange, onModeDetected, onUpdated, onPlatesDiscovered]
  );

  useEffect(() => {
    void loadFleet();
  }, [loadFleet]);

  useEffect(() => {
    if (refreshTick !== lastHandledTickRef.current) {
      lastHandledTickRef.current = refreshTick;
      void loadFleet({ silent: true });
    }
  }, [refreshTick, loadFleet]);

  const handleForceSync = useCallback(async () => {
    setSyncingNow(true);
    setError(null);
    try {
      const res = await fetch("/api/sync", {
        method: "POST",
        headers: { "X-Phenix-Request": "1" },
        cache: "no-store",
      });
      if (res.status === 401) {
        window.location.reload();
        return;
      }
      await loadFleet();
    } catch {
      setError("Erro de rede ao solicitar sincronização com a TrucksControl.");
    } finally {
      setSyncingNow(false);
    }
  }, [loadFleet]);

  const parsedPlateSet = useMemo(() => {
    if (!pastedPlatesRaw.trim()) return null;
    const list = parsePastedPlates(pastedPlatesRaw);
    return list.length > 0 ? new Set(list) : null;
  }, [pastedPlatesRaw]);

  const filialOptions = useMemo(() => {
    const set = new Set<string>();
    for (const row of auxMap.values()) {
      if (row.filial) set.add(row.filial);
    }
    return Array.from(set).sort();
  }, [auxMap]);

  const filteredVehicles = useMemo(() => {
    const vehicles = data?.vehicles ?? [];
    const q = search.trim().toLowerCase();

    const list = vehicles.filter((v) => {
      if (parsedPlateSet && !parsedPlateSet.has(v.placa)) return false;
      if (statusFilter !== "all" && v.status !== statusFilter) return false;
      if (groupFilter !== "all" && String(v.ativoVcTgrId ?? "") !== groupFilter) return false;
      if (filialFilter !== "all") {
        const aux = auxMap.get(v.placa);
        if (!aux || aux.filial !== filialFilter) return false;
      }
      if (q) {
        const aux = auxMap.get(v.placa);
        const haystack = [
          v.placa,
          v.motAtual ?? "",
          v.mun ?? "",
          v.uf ?? "",
          v.rua ?? "",
          v.lastMacroName ?? "",
          aux?.filial ?? "",
          aux?.operacao ?? "",
          aux?.modelo ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    const statusOrder: Record<VehicleLiveStatus, number> = {
      motor_ligado_parado: 0,
      em_movimento: 1,
      desligado: 2,
      sem_sinal: 3,
    };

    return [...list].sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case "placa":
          cmp = a.placa.localeCompare(b.placa);
          break;
        case "motAtual":
          cmp = (a.motAtual ?? "ZZZ").localeCompare(b.motAtual ?? "ZZZ");
          break;
        case "lastUpdateIso":
          cmp = (a.lastUpdateIso ?? "").localeCompare(b.lastUpdateIso ?? "");
          break;
        case "status":
          cmp = statusOrder[a.status] - statusOrder[b.status] || a.placa.localeCompare(b.placa);
          break;
        case "vel":
          cmp = (a.vel ?? -1) - (b.vel ?? -1);
          break;
        case "odm":
          cmp = (a.odm ?? -1) - (b.odm ?? -1);
          break;
        case "mun":
          cmp = (a.mun ?? "ZZZ").localeCompare(b.mun ?? "ZZZ");
          break;
        case "bat":
          cmp = (a.bat ?? -1) - (b.bat ?? -1);
          break;
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [data, search, parsedPlateSet, statusFilter, groupFilter, filialFilter, auxMap, sortKey, sortDir]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir(key === "vel" || key === "odm" || key === "lastUpdateIso" ? "desc" : "asc");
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

  const kpis = data?.kpis;
  const hasAux = auxMap.size > 0;

  return (
    <div className="space-y-4">
      {/* Alerta de Espelhamento Pendente / Validade < 30d */}
      {kpis && (kpis.pendingMirroring > 0 || kpis.expiringMirroring30d > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-2.5 text-xs text-amber-900">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
            <span>
              {kpis.pendingMirroring > 0 && (
                <>
                  <strong>{kpis.pendingMirroring} veículo(s)</strong> aguardando aceite de
                  espelhamento na TrucksControl.{" "}
                </>
              )}
              {kpis.expiringMirroring30d > 0 && (
                <>
                  <strong>{kpis.expiringMirroring30d} veículo(s)</strong> com validade de
                  espelhamento vencendo em menos de 30 dias.
                </>
              )}
            </span>
          </div>
          <span className="font-medium text-amber-800">
            Consulte detalhes na aba Saúde &amp; Catálogos
          </span>
        </div>
      )}

      {/* KPIs Executivos */}
      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <KpiCard
          label="Frota Ativa"
          value={kpis ? String(kpis.totalActive) : "—"}
          sub={kpis ? `${kpis.pendingMirroring} pendentes` : "Carregando"}
          icon={<Truck className="h-4 w-4 text-slate-700" />}
          accent="slate"
        />
        <KpiCard
          label="Comunicando (<2h)"
          value={kpis ? String(kpis.communicating2h) : "—"}
          sub={
            kpis && kpis.totalActive > 0
              ? `${Math.round((kpis.communicating2h / kpis.totalActive) * 100)}% online`
              : "—"
          }
          icon={<Radio className="h-4 w-4 text-blue-600" />}
          accent="blue"
        />
        <KpiCard
          label="Em Movimento"
          value={kpis ? String(kpis.moving) : "—"}
          sub="vel > 0 km/h"
          icon={<Gauge className="h-4 w-4 text-emerald-600" />}
          accent="emerald"
          onClick={() => setStatusFilter((s) => (s === "em_movimento" ? "all" : "em_movimento"))}
          active={statusFilter === "em_movimento"}
        />
        <KpiCard
          label="Motor Ligado Parado"
          value={kpis ? String(kpis.idleEngineOn) : "—"}
          sub="evt4=1 & vel=0 agora"
          icon={<Flame className="h-4 w-4 text-amber-600" />}
          accent="amber"
          onClick={() =>
            setStatusFilter((s) => (s === "motor_ligado_parado" ? "all" : "motor_ligado_parado"))
          }
          active={statusFilter === "motor_ligado_parado"}
        />
        <KpiCard
          label="Desligados"
          value={kpis ? String(kpis.ignitionOff) : "—"}
          sub="evt4=0 (<2h)"
          icon={<PowerOff className="h-4 w-4 text-slate-500" />}
          accent="slate"
          onClick={() => setStatusFilter((s) => (s === "desligado" ? "all" : "desligado"))}
          active={statusFilter === "desligado"}
        />
        <KpiCard
          label="Sem Sinal (>2h)"
          value={kpis ? String(kpis.noSignal) : "—"}
          sub={
            kpis && kpis.expiringMirroring30d > 0
              ? `${kpis.expiringMirroring30d} espelh. <30d`
              : "Sem posição recente"
          }
          icon={<WifiOff className="h-4 w-4 text-rose-600" />}
          accent="rose"
          onClick={() => setStatusFilter((s) => (s === "sem_sinal" ? "all" : "sem_sinal"))}
          active={statusFilter === "sem_sinal"}
        />
      </section>

      {/* Barra de Filtros */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-1 flex-wrap items-center gap-2.5">
            <div className="relative min-w-[240px] flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar placa, motorista, cidade, rodovia..."
                className="w-full rounded-lg border border-slate-300 bg-white py-2 pr-3 pl-9 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
              />
            </div>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filtrar por status"
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
            >
              <option value="all">Todos os status</option>
              <option value="motor_ligado_parado">Motor Ligado Parado</option>
              <option value="em_movimento">Em Movimento</option>
              <option value="desligado">Desligado</option>
              <option value="sem_sinal">Sem Sinal (&gt;2h)</option>
            </select>

            <select
              value={groupFilter}
              onChange={(e) => setGroupFilter(e.target.value)}
              aria-label="Filtrar por grupo de macro"
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
            >
              <option value="all">Todos os grupos de macro</option>
              {(data?.macroGroups ?? []).map((g) => (
                <option key={g.tgrId} value={String(g.tgrId)}>
                  {g.nm} ({g.count})
                </option>
              ))}
            </select>

            {filialOptions.length > 0 && (
              <select
                value={filialFilter}
                onChange={(e) => setFilialFilter(e.target.value)}
                aria-label="Filtrar por filial"
                className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-700 focus:border-slate-900 focus:outline-none"
              >
                <option value="all">Todas as filiais (CSV)</option>
                {filialOptions.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowPasteBox((v) => !v)}
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition ${
                parsedPlateSet
                  ? "border-blue-300 bg-blue-50 text-blue-800"
                  : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
              }`}
            >
              <Filter className="h-3.5 w-3.5" />
              {parsedPlateSet ? `Lista de placas (${parsedPlateSet.size})` : "Colar lista de placas"}
            </button>

            <button
              type="button"
              onClick={() => void loadFleet()}
              disabled={loading}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Atualizar
            </button>
          </div>
        </div>

        {showPasteBox && (
          <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-semibold text-slate-700">
                Colar placas (uma por linha, vírgula ou ponto e vírgula — em composições{" "}
                <code className="font-mono">PLACA1 + PLACA2</code> considera automaticamente a 1ª placa)
              </label>
              {pastedPlatesRaw && (
                <button
                  type="button"
                  onClick={() => setPastedPlatesRaw("")}
                  className="cursor-pointer text-xs font-medium text-rose-600 hover:underline"
                >
                  Limpar lista
                </button>
              )}
            </div>
            <textarea
              rows={3}
              value={pastedPlatesRaw}
              onChange={(e) => setPastedPlatesRaw(e.target.value)}
              placeholder={"PHX1A01 + ABC9Z99\nPHX2B14\nPHX4D35"}
              className="w-full rounded-lg border border-slate-300 bg-white p-2 font-mono text-xs text-slate-800 focus:border-slate-900 focus:outline-none"
            />
          </div>
        )}
      </section>

      {data?.syncWarning && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
            <span>{data.syncWarning}</span>
          </div>
          <button
            type="button"
            onClick={() => void handleForceSync()}
            disabled={syncingNow || loading}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-xs font-semibold text-amber-900 transition hover:bg-amber-100 disabled:opacity-60"
          >
            <RefreshCw className={`h-3 w-3 ${syncingNow ? "animate-spin" : ""}`} />
            {syncingNow ? "Sincronizando..." : "Tentar sincronizar"}
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
          {error}
        </div>
      )}

      {/* Tabela Interativa da Frota ao Vivo */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">
            Frota Ativa ao Vivo ({filteredVehicles.length} de {data?.vehicles.length ?? 0} veículos)
          </h2>
          <span className="text-xs text-slate-500">
            Clique nos cabeçalhos para ordenar • Coordenadas com link direto para mapa
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[1060px] border-collapse text-left text-xs">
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
                <th className="px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => toggleSort("motAtual")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Motorista {renderSortIcon("motAtual")}
                  </button>
                </th>
                <th className="px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => toggleSort("status")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Status Ignição {renderSortIcon("status")}
                  </button>
                </th>
                <th className="px-3 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort("vel")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Vel. {renderSortIcon("vel")}
                  </button>
                </th>
                <th className="px-3 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort("odm")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Odômetro {renderSortIcon("odm")}
                  </button>
                </th>
                <th className="px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => toggleSort("mun")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Localização GPS {renderSortIcon("mun")}
                  </button>
                </th>
                <th className="px-3 py-2.5">Última Macro / Jornada</th>
                <th className="px-3 py-2.5">FMS / Bat.</th>
                <th className="px-3 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort("lastUpdateIso")}
                    className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                  >
                    Atualiz. (BRT) {renderSortIcon("lastUpdateIso")}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && !data ? (
                <tr>
                  <td colSpan={hasAux ? 10 : 9} className="px-4 py-10 text-center text-slate-400">
                    Carregando posições da frota...
                  </td>
                </tr>
              ) : filteredVehicles.length === 0 ? (
                <tr>
                  <td colSpan={hasAux ? 10 : 9} className="px-4 py-10 text-center text-slate-400">
                    Nenhum veículo encontrado com os filtros aplicados.
                  </td>
                </tr>
              ) : (
                filteredVehicles.map((v) => {
                  const aux = auxMap.get(v.placa);
                  const badge = STATUS_BADGE[v.status];
                  const mapsUrl =
                    v.lat !== null && v.lon !== null
                      ? `https://www.google.com/maps?q=${v.lat},${v.lon}`
                      : null;

                  return (
                    <tr key={v.veiId} className="transition hover:bg-slate-50/80">
                      <td className="px-3.5 py-2.5">
                        <div className="flex flex-col">
                          <span className="font-mono text-xs font-bold text-slate-900">
                            {v.placa}
                          </span>
                          <span className="text-[10px] text-slate-400">
                            {v.grupoMacroNome ?? "Sem grupo"}
                          </span>
                        </div>
                      </td>

                      {hasAux && (
                        <td className="px-3 py-2.5 text-slate-600">
                          {aux ? (
                            <div className="flex flex-col">
                              <span className="font-medium text-slate-800">{aux.filial || "—"}</span>
                              <span className="text-[10px] text-slate-400">
                                {aux.operacao || aux.modelo || "—"}
                              </span>
                            </div>
                          ) : (
                            <span className="text-slate-300">—</span>
                          )}
                        </td>
                      )}

                      <td className="px-3 py-2.5 font-medium text-slate-700">
                        {v.motAtual || <span className="text-slate-400">Não informado</span>}
                      </td>

                      <td className="px-3 py-2.5">
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${badge.cls}`}
                        >
                          {badge.label}
                        </span>
                      </td>

                      <td className="px-3 py-2.5 text-right tabular-nums font-semibold text-slate-800">
                        {v.vel !== null ? `${v.vel} km/h` : "—"}
                      </td>

                      <td className="px-3 py-2.5 text-right tabular-nums text-slate-600">
                        {v.odm !== null ? `${formatNumBr(v.odm, 0)} km` : "—"}
                      </td>

                      <td className="max-w-[230px] px-3 py-2.5">
                        <div className="flex flex-col">
                          <div className="flex items-center gap-1 font-medium text-slate-800">
                            <MapPin className="h-3 w-3 shrink-0 text-slate-400" />
                            <span className="truncate">
                              {v.mun ? `${v.mun}/${v.uf ?? ""}` : "Sem endereço"}
                            </span>
                            {mapsUrl && (
                              <a
                                href={mapsUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="ml-0.5 text-blue-600 hover:text-blue-800"
                                title="Abrir coordenadas no Google Maps"
                              >
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            )}
                          </div>
                          {v.rua && (
                            <span className="truncate text-[10px] text-slate-400" title={v.rua}>
                              {v.rua}
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="max-w-[200px] px-3 py-2.5">
                        {v.lastMacroName ? (
                          <button
                            type="button"
                            onClick={() => onInspectMacros(v.placa)}
                            className="group flex cursor-pointer flex-col text-left"
                            title="Ver linha do tempo de macros desta placa"
                          >
                            <span className="inline-flex items-center gap-1 font-semibold text-blue-700 group-hover:underline">
                              <ClipboardList className="h-3 w-3 shrink-0" />
                              {v.lastMacroFunction ?? "[Sem Função]"}
                            </span>
                            <span className="truncate text-[10px] text-slate-500">
                              {v.lastMacroName}
                            </span>
                          </button>
                        ) : (
                          <span className="text-slate-400">Sem macro</span>
                        )}
                      </td>

                      <td className="px-3 py-2.5 tabular-nums">
                        <div className="flex flex-col gap-0.5 text-[11px]">
                          <span className="text-slate-600">
                            {v.fmsAtivo
                              ? v.rpm !== null
                                ? `FMS ${v.rpm} rpm`
                                : "FMS ativo"
                              : "Sem FMS"}
                          </span>
                          <span className="inline-flex items-center gap-1 text-slate-500">
                            <BatteryCharging className="h-3 w-3 text-slate-400" />
                            {v.bat !== null ? `${formatNumBr(v.bat, 1)} V` : "—"}
                          </span>
                        </div>
                      </td>

                      <td className="px-3 py-2.5 text-right tabular-nums text-slate-600">
                        {formatBrtTimeOnly(v.lastUpdateIso)}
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

function KpiCard({
  label,
  value,
  sub,
  icon,
  accent,
  onClick,
  active,
}: {
  label: string;
  value: string;
  sub: string;
  icon: React.ReactNode;
  accent: "slate" | "blue" | "emerald" | "amber" | "rose";
  onClick?: () => void;
  active?: boolean;
}) {
  const ringMap = {
    slate: "border-slate-200",
    blue: "border-blue-200/80",
    emerald: "border-emerald-200/80",
    amber: "border-amber-200",
    rose: "border-rose-200/80",
  };

  const Component = onClick ? "button" : "div";

  return (
    <Component
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={`flex flex-col justify-between rounded-xl border bg-white p-3.5 text-left shadow-xs transition ${
        active ? "ring-2 ring-slate-900" : ringMap[accent]
      } ${onClick ? "cursor-pointer hover:bg-slate-50/70" : ""}`}
    >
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
    </Component>
  );
}
