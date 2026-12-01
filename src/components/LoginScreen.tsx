"use client";

import { useState } from "react";
import { AlertCircle, Eye, EyeOff, Lock, ShieldCheck, Truck } from "lucide-react";

interface LoginScreenProps {
  passwordConfigured: boolean;
}

export function LoginScreen({ passwordConfigured }: LoginScreenProps) {
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordConfigured || submitting) return;
    setError(null);

    if (!password.trim()) {
      setError("Informe a senha corporativa para acessar o painel.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Phenix-Request": "1",
        },
        body: JSON.stringify({ password }),
        cache: "no-store",
      });

      const data = (await res.json().catch(() => ({}))) as {
        authenticated?: boolean;
        error?: string;
      };

      if (!res.ok || !data.authenticated) {
        setError(data.error || "Não foi possível validar o acesso.");
        return;
      }

      window.location.reload();
    } catch {
      setError("Erro de comunicação com o servidor do painel.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4 py-12">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-7 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-900 text-white shadow-xs">
            <Truck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-bold tracking-tight text-slate-900">
              Phenix Transportes
            </h1>
            <p className="text-xs font-medium text-slate-500">
              Painel TrucksControl • Telemetria &amp; Jornada
            </p>
          </div>
        </div>

        <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600">
          <div className="flex items-center gap-2 font-semibold text-slate-800">
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
            Acesso Corporativo Protegido (Somente Leitura)
          </div>
          <p className="mt-1 leading-relaxed text-slate-500">
            Sessão criptografada via cookie seguro (<code className="font-mono">HttpOnly</code>),
            sem armazenamento local de dados da frota e fuso oficial BRT (UTC-3).
          </p>
        </div>

        {!passwordConfigured ? (
          <div className="mt-5 flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-800">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
            <div className="leading-relaxed">
              <strong className="font-semibold">Acesso bloqueado (fail-closed):</strong> o secret{" "}
              <code className="rounded bg-rose-100 px-1 py-0.5 font-mono text-[11px]">
                PANEL_ACCESS_PASSWORD
              </code>{" "}
              não está configurado no servidor. Configure a variável de ambiente para liberar o login.
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-5 space-y-4">
            <div>
              <label
                htmlFor="corporate-password"
                className="mb-1.5 block text-xs font-semibold text-slate-700"
              >
                Senha Corporativa
              </label>
              <div className="relative">
                <Lock className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  id="corporate-password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Digite a senha de acesso do painel"
                  className="w-full rounded-xl border border-slate-300 bg-white py-2.5 pr-10 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:ring-2 focus:ring-slate-900/10 focus:outline-none"
                  disabled={submitting}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer rounded-md p-1 text-slate-400 hover:text-slate-700"
                  aria-label={showPassword ? "Ocultar senha" : "Mostrar senha"}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting ? "Verificando credenciais..." : "Entrar no Painel"}
            </button>
          </form>
        )}

        <p className="mt-6 text-center text-[11px] text-slate-400">
          Phenix Transportes • Integração TrucksControl WebService v7 (100% leitura)
        </p>
      </div>
    </div>
  );
}
