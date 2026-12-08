# painel-truckscontrol-phenix

Painel Phenix × TrucksControl (macros, jornada, frota, histórico).

## Importar macros históricas (portal → banco)

Exports `.xls` do portal (meses anteriores à coleta contínua) entram via CLI local + rota protegida.

Instruções: [`docs/import-macros-historicas.md`](docs/import-macros-historicas.md)

```bash
npm run import:macros -- --root "/caminho/Macros" --month 2026-11 --dry-run
npm run import:macros -- --root "/caminho/Macros" --month 2026-11 --apply
```

Secrets: `TC_IMPORT_SECRET` (preferencial) ou `TC_CRON_SECRET`; URL: `TC_IMPORT_BASE_URL`.