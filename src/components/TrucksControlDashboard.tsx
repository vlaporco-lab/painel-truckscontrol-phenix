"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  Clock,
  ClipboardList,
  Gauge,
  History,
  Info,
  LogOut,
  MapPin,
  Pause,
  Radio,
  RefreshCw,
  ShieldCheck,
  Truck,
} from "lucide-react";
import { formatBrtDisplayWithSeconds } from "@/lib/date-brt";
import { AuxCsvPanel } from "./AuxCsvPanel";
import { FleetLiveTab } from "./FleetLiveTab";
import { HistoryTab } from "./HistoryTab";
import { IdleSpeedTab } from "./IdleSpeedTab";
import { MacrosJourneyTab } from "./MacrosJourneyTab";
import { HealthCatalogsTab } from "./HealthCatalogsTab";
import type { DataMode, FleetMetadataRow } from "@/lib/types";

type TabId = "fleet" | "idle" | "macros" | "history" | "health";

const AUTO_REFRESH_INTERVAL_MS = 60_000;

interface TrucksControlDashboardProps {
  initialMode: DataMode;
}

export function TrucksControlDashboard({ initialMode }: TrucksControlDashboardProps) {
  const [activeTab, setActiveTab] = useState<TabId>("fleet");
  const [mode, setMode] = useState<DataMode>(initialMode);
  const [nowBrt, setNowBrt] = useState<string>(() => formatBrtDisplayWithSeconds(new Date()));
  const [lastUpdatedIso, setLastUpdatedIso] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  // Visibility-aware 60s auto-refresh state (pauses automatically when tab is hidden)
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);
  const [isAutoRefreshing, setIsAutoRefreshing] = useState(false);
  const lastActivityRefreshMsRef = useRef<number>(Date.now());

  // Strictly in React memory (never persisted to localStorage or sessionStorage)
  const [auxMap, setAuxMap] = useState<Map<string, FleetMetadataRow>>(() => new Map());
  const [auxFileName, setAuxFileName] = useState<string | null>(null);
  const [knownPlates, setKnownPlates] = useState<string[]>([]);
  const [inspectPlateForMacros, setInspectPlateForMacros] = useState<string | null>(null);

  useEffect(() => {
    const timer = setInterval(() => {
      setNowBrt(formatBrtDisplayWithSeconds(new Date()));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!autoRefreshEnabled) {
      setIsAutoRefreshing(false);
      return;
    }

    const triggerIfVisible = () => {
      if (document.visibilityState !== "visible") return;
      lastActivityRefreshMsRef.current = Date.now();
      setRefreshTick((n) => n + 1);
    };

    const intervalId = setInterval(triggerIfVisible, AUTO_REFRESH_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (
        document.visibilityState === "visible" &&
        Date.now() - lastActivityRefreshMsRef.current >= AUTO_REFRESH_INTERVAL_MS
      ) {
        triggerIfVisible();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      clearInterval(intervalId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [autoRefreshEnabled]);

  const handleUpdated = useCallback((iso: string) => {
    setLastUpdatedIso(iso);
    lastActivityRefreshMsRef.current = Date.now();
  }, []);

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        headers: { "X-Phenix-Request": "1" },
        cache: "no-store",
      });
    } finally {
      window.location.reload();
    }
  };

  const handlePlatesDiscovered = useCallback((plates: string[]) => {
    setKnownPlates(plates);
  }, []);

  const handleInspectMacros = useCallback((plate: string) => {
    setInspectPlateForMacros(plate);
    setActiveTab("macros");
  }, []);

  const matchedCount = useMemo(() => {
    let count = 0;
    for (const p of knownPlates) {
      if (auxMap.has(p)) count++;
    }
    return count;
  }, [knownPlates, auxMap]);

  const tabs: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
    { id: "fleet", label: "Frota ao Vivo & GPS", icon: <MapPin className="h-4 w-4" /> },
    { id: "idle", label: "Motor Ligado Parado & Vel.", icon: <Gauge className="h-4 w-4" /> },
    { id: "macros", label: "Macros & Jornada", icon: <ClipboardList className="h-4 w-4" /> },
    { id: "history", label: "Histórico", icon: <History className="h-4 w-4" /> },
    { id: "health", label: "Saúde & Catálogos", icon: <Activity className="h-4 w-4" /> },
  ];

  return (
    <div className="flex min-h-screen flex-col bg-slate-50">
      {/* Cabeçalho Executivo */}
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur-xs">
        <div className="mx-auto flex max-w-7xl flex-col gap-3 px-4 py-3.5 sm:px-6">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-900 text-white shadow-xs">
                <Truck className="h-5 w-5" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-base font-bold tracking-tight text-slate-900 sm:text-lg">
                    Phenix Transportes — Painel TrucksControl
                  </h1>
                  {mode === "live" ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-200">
                      <Radio className="h-3 w-3 animate-pulse" />
                      Dados ao vivo
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-800 ring-1 ring-amber-200">
                      <AlertCircle className="h-3 w-3" />
                      Modo Demonstração
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                    <ShieldCheck className="h-3 w-3 text-emerald-600" />
                    100% Somente Leitura
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-500">
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Clock className="h-3.5 w-3.5" />
                    {nowBrt}
                  </span>
                  {lastUpdatedIso && (
                    <span className="tabular-nums text-slate-400">
                      • Última consulta: {formatBrtDisplayWithSeconds(lastUpdatedIso)}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 self-start lg:self-auto">
              <button
                type="button"
                onClick={() => setAutoRefreshEnabled((prev) => !prev)}
                aria-pressed={autoRefreshEnabled}
                title={
                  autoRefreshEnabled
                    ? "Atualização automática a cada 60s ativa (pausa quando a aba está em segundo plano). Clique para pausar."
                    : "Atualização automática pausada. Clique para retomar a cada 60s."
                }
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                  autoRefreshEnabled
                    ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 hover:bg-emerald-100"
                    : "bg-slate-100 text-slate-600 ring-1 ring-slate-200 hover:bg-slate-200/80"
                }`}
              >
                {autoRefreshEnabled ? (
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${isAutoRefreshing ? "animate-spin text-emerald-600" : ""}`}
                  />
                ) : (
                  <Pause className="h-3.5 w-3.5" />
                )}
                <span>
                  {autoRefreshEnabled
                    ? isAutoRefreshing
                      ? "Atualizando..."
                      : "Auto 60s"
                    : "Auto pausado"}
                </span>
              </button>

              <button
                type="button"
                onClick={handleLogout}
                disabled={loggingOut}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 hover:text-rose-700 disabled:opacity-50"
              >
                <LogOut className="h-3.5 w-3.5" />
                {loggingOut ? "Saindo..." : "Sair"}
              </button>
            </div>
          </div>

          {/* Navegação 4 Abas Executivas */}
          <nav
            aria-label="Abas do Painel TrucksControl"
            className="flex flex-wrap gap-1 rounded-xl border border-slate-200 bg-slate-100 p-1"
          >
            {tabs.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    setActiveTab(tab.id);
                    setIsAutoRefreshing(false);
                  }}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
                    active
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  <span className={active ? "text-blue-600" : "text-slate-500"}>{tab.icon}</span>
                  {tab.label}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* Conteúdo Principal */}
      <main className="mx-auto w-full max-w-7xl flex-1 space-y-5 px-4 py-5 sm:px-6">
        {mode === "demo" && (
          <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50/90 px-4 py-3 text-xs text-amber-900">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div className="leading-relaxed">
              <strong className="font-semibold">Modo Demonstração ativo (amostra sanitizada):</strong>{" "}
              os secrets de servidor{" "}
              <code className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[11px] font-semibold">
                TC_LOGIN
              </code>{" "}
              e{" "}
              <code className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[11px] font-semibold">
                TC_SENHA
              </code>{" "}
              não estão configurados neste ambiente. Todos os indicadores, 17 macros{" "}
              <code className="font-mono">PHENIX 2025 2.0</code>, cálculo de motor ligado parado e
              exportações rodam sobre uma base sanitizada no banco PostgreSQL/PGlite local (sem dados
              pessoais reais).
            </div>
          </div>
        )}

        {(activeTab === "fleet" || activeTab === "idle") && (
          <AuxCsvPanel
            auxMap={auxMap}
            fileName={auxFileName}
            matchedCount={matchedCount}
            totalPlatesContext={knownPlates.length}
            onLoaded={(map, name) => {
              setAuxMap(map);
              setAuxFileName(name);
            }}
            onClear={() => {
              setAuxMap(new Map());
              setAuxFileName(null);
            }}
          />
        )}

        {activeTab === "fleet" && (
          <FleetLiveTab
            auxMap={auxMap}
            refreshTick={refreshTick}
            onAutoRefreshChange={setIsAutoRefreshing}
            onModeDetected={setMode}
            onUpdated={handleUpdated}
            onPlatesDiscovered={handlePlatesDiscovered}
            onInspectMacros={handleInspectMacros}
          />
        )}

        {activeTab === "idle" && (
          <IdleSpeedTab
            auxMap={auxMap}
            refreshTick={refreshTick}
            onAutoRefreshChange={setIsAutoRefreshing}
            onModeDetected={setMode}
            onUpdated={handleUpdated}
          />
        )}

        {activeTab === "macros" && (
          <MacrosJourneyTab
            initialPlateFilter={inspectPlateForMacros}
            refreshTick={refreshTick}
            onAutoRefreshChange={setIsAutoRefreshing}
            onConsumeInitialPlate={() => setInspectPlateForMacros(null)}
            onModeDetected={setMode}
            onUpdated={handleUpdated}
          />
        )}

        {activeTab === "history" && (
          <HistoryTab
            refreshTick={refreshTick}
            onAutoRefreshChange={setIsAutoRefreshing}
            onModeDetected={setMode}
            onUpdated={handleUpdated}
          />
        )}

        {activeTab === "health" && (
          <HealthCatalogsTab
            refreshTick={refreshTick}
            onAutoRefreshChange={setIsAutoRefreshing}
            onModeDetected={setMode}
            onUpdated={handleUpdated}
          />
        )}
      </main>

      {/* Rodapé Técnico */}
      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-col gap-2 px-4 py-3.5 text-[11px] text-slate-500 sm:px-6 md:flex-row md:items-center md:justify-between">
          <div className="flex items-center gap-1.5">
            <Info className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <span>
              Fonte: TrucksControl WebService v7 (HTTPS/XML somente leitura) + histórico em PostgreSQL •
              Todos os horários exibidos em Brasília (BRT / UTC-3). Zero cache local.
            </span>
          </div>
          <div className="shrink-0 font-medium text-slate-600">
            Phenix Transportes • Consumo (L e km/L) mantido no Painel GoBrax
          </div>
        </div>
      </footer>
    </div>
  );
}
