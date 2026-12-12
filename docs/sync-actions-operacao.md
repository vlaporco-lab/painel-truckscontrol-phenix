# Operação do sync Actions (coleta CB)

## Agora (urgente)

1. Abra [Actions → Sync TrucksControl 24h](https://github.com/vlaporco-lab/painel-truckscontrol-phenix/actions/workflows/sync-truckscontrol.yml).
2. **Run workflow** → mode **`loop`** (laço ~40 min) **ou** `keepalive` (1 sync imediato). Faça os dois se puder: keepalive agora + loop em seguida.
3. Torne o repositório **público** (Settings → General → Danger → Change visibility → Public).  
   Repo **privado** + job longo consome a cota free e o schedule do GitHub fica irregular / some.

## Por que parou (~13:12Z)

- Até 12:49Z o cron antigo (`*/30`, 1 sync curto) ainda rodava (com atraso típico do Actions).
- O PR #12 trocou para cron `0,45` + laço de ~42 min. **Nenhum** schedule disparou às 13:45 nem 14:00 UTC.
- O app agent **não** consegue `workflow_dispatch` (token 403) nem ler `TC_CRON_SECRET` / tornar o repo público.

## Plano B — cron externo

`POST https://frota-truckscontrol.apps.grok.bot/api/sync`  
Header: `Authorization: Bearer <TC_CRON_SECRET>`  
Intervalo: 5–10 min (cron-job.org, etc.).

Ou `repository_dispatch` type `tc-sync` no mesmo workflow.

## Lag

Aba **Saúde & Catálogos** no portal (senha do app), ou GET `/api/sync` com o Bearer cron.

<!-- publish-marker: agent bc-77070136 default-branch gate -->
