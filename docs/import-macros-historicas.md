# Importar macros históricas (portal → painel)

Ferramenta para o Vinicius rodar **na máquina com acesso à pasta do servidor** (exports `.xls` do portal TrucksControl).  
**v1 importa só linhas `Tipo Mensagem = Macro`.** Não envia Status/Evento/posição.

Dados sensíveis: não copie `.xls` para o repositório Git. O CLI imprime só agregados (placas, contagens, período, erros).

## Caminho das planilhas (rede)

```
\\192.168.0.121\logistica\BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO\RELATÓRIOS PEDRO\Pedro - Situações Analisadas Felipe e Bia
```

Use **aspas** por causa dos espaços e acentos.

## Formatos de planilha aceitos

1. **Portal TrucksControl** (clássico): colunas `Placa`, `Data`, `Hora`, `Tipo Mensagem`, `Descrição`, …
2. **Bittruck / jornada**: colunas `Placa`, `Data Hora Inicial`, `Macro Mensagem`, `Localização Inicial`, …  
   Cada linha com `Macro Mensagem` vira uma macro (`Tipo=Macro` sintético). Sem coluna `mid`.

Dedupe no servidor: `dedupe_key` / `m_id` sintético **e** `vei_id+dt+texto` contra o que o sync CB já gravou — pode importar 01–13/12 sem duplicar o que já está no painel (use `--no-skip-from`).

## Fluxo simples (Windows)

1. Copie os `.xls` para a pasta `planilhas\` na raiz do repositório **ou** use o caminho UNC acima como argumento.
2. Crie `.env.import` a partir de `.env.import.example` (secret do app) — ou informe quando o script pedir.
3. Dê **duplo clique** em `importar-planilhas.bat` (dry-run → confirme com **S** → grava).

Sem copiar (aspas obrigatórias):

```bat
importar-planilhas.bat "\\192.168.0.121\logistica\BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO\RELATÓRIOS PEDRO\Pedro - Situações Analisadas Felipe e Bia"
```

Ou no PowerShell:

```powershell
.\importar-planilhas.ps1 "\\192.168.0.121\logistica\BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO\RELATÓRIOS PEDRO\Pedro - Situações Analisadas Felipe e Bia"
```

O script já usa: base URL do app, `--no-skip-from` e `--force` no apply (recuperação).

## O que configurar

| Variável | Onde | Função |
|----------|------|--------|
| `TC_IMPORT_SECRET` | App publicado (secret Cursor) **e** máquina local do CLI | Bearer da rota `/api/import/history` (preferencial) |
| `TC_CRON_SECRET` | Já usado no sync | Fallback se `TC_IMPORT_SECRET` não estiver definido |
| `TC_IMPORT_BASE_URL` | Só na máquina do CLI (opcional) | Padrão: `https://frota-truckscontrol.apps.grok.bot` |

No painel publicado, declare/preencha `TC_IMPORT_SECRET` (ou reutilize o valor de `TC_CRON_SECRET` no CLI). **Não cole o valor no chat.**

## Linha de comando (alternativa)

```bash
cd painel-truckscontrol-phenix
npm ci
# Secret via .env.import ou:
# export TC_IMPORT_SECRET="…"

# Dry-run (pasta padrão: planilhas/)
npm run import:macros -- --dry-run --no-skip-from

# Ou apontando a pasta de rede (aspas):
npm run import:macros -- \
  --root "//192.168.0.121/logistica/BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO/RELATÓRIOS PEDRO/Pedro - Situações Analisadas Felipe e Bia" \
  --no-skip-from --dry-run

# Apply com force
npm run import:macros -- --no-skip-from --force --apply
```

Confira no JSON: `filesMatched`, `plates`, `rowsMacro`, `rowsAccepted`, `skippedOverlap`, `period`, `errors`.

**Reexecução é segura:** arquivos já no ledger (`tc_import_files` por SHA-256) saem como `skipped_ledger`. Use `--force` para reprocessar de propósito.

Valide no painel: Histórico por PLACA.

## Comportamento importante

- **Overlap:** por padrão o app informa `skipFromIso`; use `--no-skip-from` para backfill/recuperação (o `.bat`/`.ps1` já faz isso). Sem essa flag (repo antigo), o CLI **ignora** o texto `--no-skip-from` e continua cortando — use a `main` atual ou `--skip-from 2099-12-31T00:00:00.000Z`.
- **Dedupe no servidor:** além de `m_id`/`dedupe_key` (XLS), o upsert também rejeita se já existir mensagem CB com o mesmo `vei_id` + `dt` + texto (`d_mac` / login). Sem isso, `m_id` sintético (8e15+) criaria duplicata visual das macros já coletadas ao vivo.
- **Placa composta** (`AAA1B23 + CCC4D56`): usa a **primeira** placa.
- **`m_id` sintético:** faixa reservada `8e15+` (não conflita com `mId` real da TrucksControl).
- **Corte de dia do relatório de jornada/Bittruck:** linha importada com `mId` sintético e horário exatamente `00:00:00` BRT fica no banco, mas não aparece em Macros & Jornada, Histórico nem export, e não entra no estado de jornada. Macro real da CB às `00:00` (mId curto) continua visível.
- **Ledger só no sucesso completo do arquivo:** se um lote falhar no meio, o arquivo não entra no ledger e pode ser reimportado.
- **CLI — throttle e retry:** entre lotes há pausa; em HTTP 429/502/503/504 o CLI retenta com backoff.

## API (server-to-server)

- `GET /api/import/history` — `Authorization: Bearer <secret>` → `{ skipFromIso, file?, batchMaxRows }`
- `POST` actions: `status` | `upsert` | `commit_file`
- **Rate limit:** sem Bearer válido ≈ 20/min. Com Bearer de import o limite é bem mais alto (~1200/min). Body máximo ~1,5 MB, `Cache-Control: no-store`, sem log de payload.
