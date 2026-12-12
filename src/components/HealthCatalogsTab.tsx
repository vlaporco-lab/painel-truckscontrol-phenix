"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  Lock,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
} from "lucide-react";
import { formatBrtDisplay, formatBrtDisplayWithSeconds, formatNumBr } from "@/lib/date-brt";
import type { DataMode, HealthCatalogsResponse } from "@/lib/types";

interface HealthCatalogsTabProps {
  refreshTick?: number;
  onAutoRefreshChange?: (refreshing: boolean) => void;
  onModeDetected: (mode: DataMode) => void;
  onUpdated: (iso: string) => void;
}

export function HealthCatalogsTab({
  refreshTick = 0,
  onAutoRefreshChange,
  onModeDetected,
  onUpdated,
}: HealthCatalogsTabProps) {
  const [data, setData] = useState<HealthCatalogsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [macroSearch, setMacroSearch] = useState("");
  const inFlightRef = useRef(false);
  const lastHandledTickRef = useRef(refreshTick);

  const loadHealth = useCallback(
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
        const res = await fetch("/api/health", { cache: "no-store" });
        if (res.status === 401) {
          window.location.reload();
          return;
        }
        const json = (await res.json()) as HealthCatalogsResponse & { error?: string };
        if (!res.ok) {
          if (!silent) {
            setError(json.error || "Não foi possível carregar o status da integração.");
          }
          return;
        }
        setData(json);
        onModeDetected(json.mode);
        onUpdated(json.serverTimeBrtIso);
      } catch {
        if (!silent) {
          setError("Erro de rede ao consultar saúde da integração.");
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
    void loadHealth();
  }, [loadHealth]);

  useEffect(() => {
    if (refreshTick !== lastHandledTickRef.current) {
      lastHandledTickRef.current = refreshTick;
      void loadHealth({ silent: true });
    }
  }, [refreshTick, loadHealth]);

  const handleSyncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    setSyncFeedback(null);
    setError(null);
    try {
      const res = await fetch("/api/sync", {
        method: "POST",
        headers: {
          "X-Phenix-Request": "1",
        },
        cache: "no-store",
      });
      if (res.status === 401) {
        window.location.reload();
        return;
      }
      const json = (await res.json()) as {
        ok?: boolean;
        mode?: DataMode;
        ran?: string[];
        skipped?: Array<{ endpoint: string; reason: string }>;
        messagesInserted?: number;
        error?: string;
      };
      if (!res.ok) {
        setError(json.error || "Falha ao acionar sincronização.");
        return;
      }
      if (json.mode === "demo") {
        setSyncFeedback(
          "Modo Demonstração ativo: base sanitizada verificada (configure TC_LOGIN e TC_SENHA para sincronização ao vivo)."
        );
      } else {
        setSyncFeedback(
          `Sincronização concluída: ${json.ran?.length ?? 0} endpoint(s) executados, ${
            json.messagesInserted ?? 0
          } mensagem(ns) inseridas, ${json.skipped?.length ?? 0} respeitando cooldown.`
        );
      }
      await loadHealth();
    } catch {
      setError("Erro de comunicação ao solicitar sincronização.");
    } finally {
      setSyncing(false);
    }
  };

  const filteredMacros = useMemo(() => {
    const list = data?.phenixMacroMap ?? [];
    const q = macroSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (m) =>
        m.nm.toLowerCase().includes(q) ||
        m.funcaoJornada.toLowerCase().includes(q) ||
        String(m.tfrId).includes(q) ||
        String(m.cod ?? "").includes(q)
    );
  }, [data, macroSearch]);

  const maxAccCount = useMemo(
    () => Math.max(1, ...(data?.accessoriesDist ?? []).map((a) => a.vehicleCount)),
    [data]
  );

  return (
    <div className="space-y-5">
      {/* Barra de Ação & Cards de Saúde */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Saúde do WebService TrucksControl &amp; Coletor PostgreSQL
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Endpoint:{" "}
              <code className="font-mono text-slate-700">
                {data?.webserviceUrl ?? "https://webservice.newrastreamentoonline.com.br"}
              </code>{" "}
              • Operação estruturalmente 100% somente leitura
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadHealth()}
              disabled={loading}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Recarregar
            </button>

            <button
              type="button"
              onClick={handleSyncNow}
              disabled={syncing}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-60"
            >
              <Activity className={`h-3.5 w-3.5 ${syncing ? "animate-pulse" : ""}`} />
              {syncing ? "Sincronizando..." : "Sincronizar agora"}
            </button>
          </div>
        </div>

        {syncFeedback && (
          <div className="mt-3 flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
            <span>{syncFeedback}</span>
          </div>
        )}

        {data?.cbCollectionLagWarning && (
          <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            Coleta CB atrasada (~{data.cbCollectionLagMinutes ?? "?"} min desde o último sync ok;
            limiar 15 min). O buffer da TrucksControl é curto (~1–2 h): gaps longos podem perder
            macros de forma permanente. Dispare &quot;Sincronizar agora&quot; ou verifique o Actions.
          </div>
        )}

        {error && (
          <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {error}
          </div>
        )}

        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <MiniStat
            label="Fleet Gate"
            value={data?.fleetGateOpen ? "Liberado" : "Bloqueado"}
            sub={
              data?.fleetGateOpen
                ? `${data.activeVehiclesCount} ativos (> 0)`
                : "Aguardando veículos ativos"
            }
            icon={
              data?.fleetGateOpen ? (
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
              ) : (
                <Lock className="h-4 w-4 text-rose-600" />
              )
            }
          />
          <MiniStat
            label="Último mId"
            value={data?.ultimoMid ?? "—"}
            sub="Cursor incremental CB"
            icon={<Server className="h-4 w-4 text-blue-600" />}
            mono
          />
          <MiniStat
            label="Mensagens no Banco"
            value={data ? formatNumBr(data.totalMessagesStored, 0) : "—"}
            sub={data ? `${formatNumBr(data.macroMessagesStored, 0)} macros de jornada` : "—"}
            icon={<Database className="h-4 w-4 text-slate-700" />}
          />
          <MiniStat
            label="Histórico desde"
            value={
              data?.oldestMessageIso
                ? formatBrtDisplay(data.oldestMessageIso).slice(0, 10)
                : "—"
            }
            sub={
              data?.newestMessageIso
                ? `até ${formatBrtDisplay(data.newestMessageIso)}`
                : "Sem mensagens armazenadas"
            }
            icon={<Clock className="h-4 w-4 text-emerald-700" />}
          />
          <MiniStat
            label="Retenção posições"
            value={data ? `${data.messageRetentionDays}d` : "—"}
            sub="tp_msg=2 (MESSAGE_RETENTION_DAYS)"
            icon={<Database className="h-4 w-4 text-slate-500" />}
          />
          <MiniStat
            label="Espelhamento"
            value={data ? `${data.activeVehiclesCount} / ${data.totalMirroredCount}` : "—"}
            sub={data ? `${data.pendingVehiclesCount} pendente(s) de aceite` : "—"}
            icon={<Activity className="h-4 w-4 text-amber-600" />}
          />
        </div>
      </section>

      {/* Status e Cooldown por Endpoint */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="border-b border-slate-200 px-4 py-3">
          <h3 className="text-sm font-semibold text-slate-900">
            Status, Latência &amp; Cooldown por Endpoint (Lock Postgres)
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[780px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <th className="px-3.5 py-2.5">Endpoint (Somente Leitura)</th>
                <th className="px-3 py-2.5">Status</th>
                <th className="px-3 py-2.5 text-right">Registros</th>
                <th className="px-3 py-2.5 text-right">Duração</th>
                <th className="px-3 py-2.5">Último Sync (BRT)</th>
                <th className="px-3 py-2.5">Cooldown / Próx. Liberação</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(data?.endpoints ?? []).map((ep) => (
                <tr key={ep.endpoint} className="hover:bg-slate-50/70">
                  <td className="px-3.5 py-2 font-mono font-semibold text-slate-800">
                    {ep.endpoint}
                  </td>
                  <td className="px-3 py-2">
                    <span
                      className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                        ep.lastStatus === "ok" || ep.lastStatus === "demo_ok"
                          ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200"
                          : ep.lastStatus === "cooldown_7"
                            ? "bg-amber-50 text-amber-800 ring-1 ring-amber-300"
                            : "bg-rose-50 text-rose-700 ring-1 ring-rose-200"
                      }`}
                    >
                      {ep.lastStatus}
                      {ep.lastErrorCode ? ` (cod ${ep.lastErrorCode})` : ""}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                    {formatNumBr(ep.lastRecordCount, 0)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-slate-500">
                    {ep.lastDurationMs !== null ? `${ep.lastDurationMs} ms` : "—"}
                  </td>
                  <td className="px-3 py-2 tabular-nums text-slate-600">
                    {formatBrtDisplayWithSeconds(ep.lastSyncAtIso)}
                  </td>
                  <td className="px-3 py-2 tabular-nums text-slate-500">
                    {ep.cooldownUntilIso
                      ? `Cooldown até ${formatBrtDisplayWithSeconds(ep.cooldownUntilIso)}`
                      : ep.nextAllowedAtIso
                        ? formatBrtDisplayWithSeconds(ep.nextAllowedAtIso)
                        : "Liberado"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Espelhamento Ativos x Pendentes + Validade */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Acompanhamento de Espelhamento (Ativos × Pendentes) &amp; Validade
            </h3>
            <p className="text-xs text-slate-500">
              {data?.activeVehiclesCount ?? 0} veículos ativos • {data?.pendingVehiclesCount ?? 0}{" "}
              aguardando aceite • {data?.expiringMirroring.length ?? 0} com validade &le; 30 dias
            </p>
          </div>
          {data && data.expiringMirroring.length > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-800 ring-1 ring-amber-200">
              <AlertTriangle className="h-3.5 w-3.5" />
              {data.expiringMirroring.length} vencendo em &lt; 30 dias
            </span>
          )}
        </div>

        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <th className="px-3 py-2">Placa</th>
                <th className="px-3 py-2">veiID</th>
                <th className="px-3 py-2">Status Espelhamento</th>
                <th className="px-3 py-2">Validade</th>
                <th className="px-3 py-2 text-right">Dias Restantes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(data?.mirroringSample ?? []).slice(0, 14).map((m) => (
                <tr key={m.veiId} className="hover:bg-slate-50/70">
                  <td className="px-3 py-2 font-mono font-bold text-slate-900">{m.placa}</td>
                  <td className="px-3 py-2 font-mono text-slate-500">{m.veiId}</td>
                  <td className="px-3 py-2">
                    <span
                      className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                        m.status === "ativo"
                          ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200"
                          : "bg-amber-50 text-amber-800 ring-1 ring-amber-200"
                      }`}
                    >
                      {m.status === "ativo" ? "Ativo" : "Pendente de Aceite"}
                    </span>
                  </td>
                  <td className="px-3 py-2 tabular-nums text-slate-700">
                    {m.valEspelhamento ?? "—"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {m.daysLeft !== null ? (
                      <span
                        className={
                          m.daysLeft <= 30
                            ? "font-bold text-rose-700"
                            : "text-slate-600"
                        }
                      >
                        {m.daysLeft} d
                      </span>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Mapa de Macros Phenix (17 macros PHENIX 2025 2.0) + Distribuição de Acessórios */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Mapa de Macros Phenix — PHENIX 2025 2.0 ({filteredMacros.length} de{" "}
                {data?.phenixMacroMap.length ?? 17})
              </h3>
              <p className="text-[11px] text-slate-500">
                Grupo principal <code className="font-mono">tgrID=76242</code> mapeado 1-para-1 com{" "}
                <code className="font-mono">macros-funcoes.jpg</code>
              </p>
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={macroSearch}
                onChange={(e) => setMacroSearch(e.target.value)}
                placeholder="Buscar tfrID, nome ou função..."
                className="rounded-lg border border-slate-300 bg-white py-1 pr-2.5 pl-8 text-xs text-slate-800 focus:border-slate-900 focus:outline-none"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="px-3 py-2">Cód</th>
                  <th className="px-3 py-2">tfrID</th>
                  <th className="px-3 py-2">Formulário no WebService</th>
                  <th className="px-3 py-2">Função de Jornada</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredMacros.map((m) => (
                  <tr key={m.tfrId} className="hover:bg-slate-50/70">
                    <td className="px-3 py-2 font-mono text-slate-500">{m.cod ?? "—"}</td>
                    <td className="px-3 py-2 font-mono text-slate-600">{m.tfrId}</td>
                    <td className="px-3 py-2 font-semibold text-slate-800">{m.nm}</td>
                    <td className="px-3 py-2">
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                        {m.funcaoJornada}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs lg:col-span-5">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Distribuição de Acessórios Instalados
              </h3>
              <p className="text-[11px] text-slate-500">
                Fonte: <code className="font-mono">RequestAcessorioVeiculo</code> (FMS, teclados,
                sensores)
              </p>
            </div>
            <Cpu className="h-4 w-4 text-slate-400" />
          </div>

          <div className="mt-3 space-y-2.5">
            {(data?.accessoriesDist ?? []).length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-400">
                Nenhum vínculo de acessório registrado ainda.
              </p>
            ) : (
              (data?.accessoriesDist ?? []).map((acc) => {
                const pct = Math.round((acc.vehicleCount / maxAccCount) * 100);
                return (
                  <div key={acc.acvId} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="truncate font-medium text-slate-700">
                        <span className="mr-1.5 font-mono text-[10px] text-slate-400">
                          #{acc.acvId}
                        </span>
                        {acc.descricao}
                      </span>
                      <span className="shrink-0 font-semibold text-slate-900 tabular-nums">
                        {acc.vehicleCount} veíc.
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                      <div
                        className={`h-full rounded-full ${
                          acc.acvId === 33 ? "bg-emerald-500" : "bg-slate-700"
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function MiniStat({
  label,
  value,
  sub,
  icon,
  mono,
}: {
  label: string;
  value: string;
  sub: string;
  icon: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          {label}
        </span>
        {icon}
      </div>
      <div
        className={`mt-1.5 truncate text-lg font-bold text-slate-900 tabular-nums ${
          mono ? "font-mono text-base" : ""
        }`}
        title={value}
      >
        {value}
      </div>
      <div className="mt-0.5 text-[11px] text-slate-500">{sub}</div>
    </div>
  );
}
