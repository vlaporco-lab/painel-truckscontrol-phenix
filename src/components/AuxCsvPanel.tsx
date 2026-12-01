"use client";

import { useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Trash2,
  Upload,
} from "lucide-react";
import {
  buildAuxCsvTemplate,
  MAX_AUX_CSV_BYTES,
  parseAuxCsv,
  triggerBrowserDownload,
} from "@/lib/export-utils";
import type { FleetMetadataRow } from "@/lib/types";

interface AuxCsvPanelProps {
  auxMap: Map<string, FleetMetadataRow>;
  fileName: string | null;
  matchedCount: number;
  totalPlatesContext: number;
  onLoaded: (map: Map<string, FleetMetadataRow>, fileName: string) => void;
  onClear: () => void;
}

export function AuxCsvPanel({
  auxMap,
  fileName,
  matchedCount,
  totalPlatesContext,
  onLoaded,
  onClear,
}: AuxCsvPanelProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setError(null);
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > MAX_AUX_CSV_BYTES) {
      setError("Arquivo acima do limite de 5 MB. Reduza o CSV auxiliar e tente novamente.");
      if (inputRef.current) inputRef.current.value = "";
      return;
    }

    try {
      const text = await file.text();
      const parsed = parseAuxCsv(text);
      onLoaded(parsed.rows, file.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível ler o arquivo CSV.");
    } finally {
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const handleDownloadTemplate = () => {
    const csv = buildAuxCsvTemplate();
    triggerBrowserDownload(csv, "modelo-frota-auxiliar-phenix.csv", "text/csv;charset=utf-8");
  };

  const hasCsv = auxMap.size > 0;

  return (
    <section className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-xs">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
            <FileSpreadsheet className="h-4.5 w-4.5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-slate-900">
                CSV Auxiliar de Frota (opcional)
              </h2>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                Placa;Filial;Operação;Modelo
              </span>
              {hasCsv && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-emerald-200">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {auxMap.size} placas carregadas
                  {totalPlatesContext > 0
                    ? ` • ${matchedCount} de ${totalPlatesContext} enriquecidas`
                    : ""}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              {hasCsv && fileName
                ? `Arquivo ativo apenas em memória: ${fileName} (nunca gravado em disco ou localStorage).`
                : "Carregue um CSV (.csv UTF-8 até 5 MB) para cruzar Filial, Operação e Modelo na Frota ao Vivo e nas exportações."}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={inputRef}
            type="file"
            accept=".csv,text/csv"
            onChange={handleFileChange}
            className="hidden"
            aria-label="Carregar arquivo CSV auxiliar de frota"
          />

          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-slate-800"
          >
            <Upload className="h-3.5 w-3.5" />
            {hasCsv ? "Trocar CSV" : "Carregar CSV auxiliar"}
          </button>

          <button
            type="button"
            onClick={handleDownloadTemplate}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5" />
            Baixar modelo CSV
          </button>

          {hasCsv && (
            <button
              type="button"
              onClick={() => {
                setError(null);
                onClear();
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs font-medium text-rose-700 transition hover:bg-rose-100"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Limpar
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
    </section>
  );
}
