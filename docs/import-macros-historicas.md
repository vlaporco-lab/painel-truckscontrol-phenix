# Importar macros históricas (portal → painel)

Ferramenta para o Vinicius rodar **na máquina com acesso à pasta do servidor** (exports `.xls` do portal TrucksControl).  
**v1 importa só linhas `Tipo Mensagem = Macro`.** Não envia Status/Evento/posição.

Dados sensíveis: não copie `.xls` para o repositório Git. O CLI imprime só agregados (placas, contagens, período, erros).

## O que configurar

| Variável | Onde | Função |
|----------|------|--------|
| `TC_IMPORT_SECRET` | App publicado (secret Cursor) **e** máquina local do CLI | Bearer da rota `/api/import/history` (preferencial) |
| `TC_CRON_SECRET` | Já usado no sync | Fallback se `TC_IMPORT_SECRET` não estiver definido |
| `TC_IMPORT_BASE_URL` | Só na máquina do CLI (opcional) | URL base do painel, ex. `https://frota-truckscontrol.apps.grok.bot` |

No painel publicado, declare/preencha `TC_IMPORT_SECRET` (ou reutilize o valor de `TC_CRON_SECRET` no CLI). **Não cole o valor no chat.**

## Passo a passo

1. No servidor/empresa, anote a pasta raiz dos exports (ex.: `…/Macros` com subpastas por tipo de caminhão e mês).
2. Na sua máquina (com Node 22+ e este repositório):

```bash
cd painel-truckscontrol-phenix
npm ci
export TC_IMPORT_BASE_URL="https://frota-truckscontrol.apps.grok.bot"
export TC_IMPORT_SECRET="…mesmo secret do app…"
```

3. **Dry-run** (não grava; só relatório):

```bash
npm run import:macros -- \
  --root "/caminho/no/servidor/Macros" \
  --month 2026-11 \
  --dry-run
```

Confira no JSON: `filesMatched`, `plates`, `rowsMacro`, `rowsAccepted`, `skippedOverlap`, `period`, `errors`.

4. **Apply** (lotes pequenos + ledger por hash do arquivo):

```bash
npm run import:macros -- \
  --root "/caminho/no/servidor/Macros" \
  --month 2026-11 \
  --apply
```

5. **Reexecução é segura:** pode rodar o **mesmo comando** de novo. Arquivos já importados (ledger `tc_import_files` por SHA-256) saem como `skipped_ledger` e não duplicam. Só arquivos que falharam (ou novos) são reprocessados. Use `--force` só se precisar reprocessar de propósito.

6. Valide no painel: aba Macros & Jornada / Histórico, intervalo personalizado em novembro/2026.

## Comportamento importante

- **Overlap:** o app informa `skipFromIso` = início do histórico já coletado via API contínua; linhas com data ≥ esse instante são puladas. Dedupe composto (`placa+datahora+macro+sentido` → `dedupe_key` / `m_id` sintético) é a segunda proteção.
- **Placa composta** (`AAA1B23 + CCC4D56`): usa a **primeira** placa.
- **`m_id` sintético:** faixa reservada `8e15+` (não conflita com `mId` real da TrucksControl).
- A ferramenta aceita **qualquer mês/pasta** (`--month` é filtro opcional no nome do path).
- **Ledger só no sucesso completo do arquivo:** `commit_file` só roda depois de todos os lotes `upsert`. Se um lote falhar no meio, o arquivo **não** entra no ledger e pode ser reimportado.
- **CLI — throttle e retry:** entre lotes há pausa curta; em HTTP 429/502/503/504 ou resposta não-JSON o CLI faz várias tentativas com backoff exponencial (respeita `Retry-After` quando houver) e registra cada tentativa no log. No `--- RESUMO ---`, lista `failedFiles` e imprime o comando para reexecutar.

## API (server-to-server)

- `GET /api/import/history` — `Authorization: Bearer <secret>` → `{ skipFromIso, file?, batchMaxRows }`
- `POST` actions: `status` | `upsert` | `commit_file`
- **Rate limit:** tentativas **sem** Bearer válido ≈ 20/min (anti brute-force). Com Bearer de import (`TC_IMPORT_SECRET` / `TC_CRON_SECRET`) o limite é bem mais alto (~1200/min) para o CLI histórico. Body máximo ~1,5 MB, `Cache-Control: no-store`, sem log de payload.
