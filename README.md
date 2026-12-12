# painel-truckscontrol-phenix

Painel Phenix × TrucksControl (macros, jornada, frota, histórico).

## Importar macros históricas (portal → banco)

Exports `.xls` do portal entram via CLI local + rota protegida.

**Pasta de origem (rede)** — use aspas por causa dos espaços:

```
\\192.168.0.121\logistica\BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO\RELATÓRIOS PEDRO\Pedro - Situações Analisadas Felipe e Bia
```

**Windows (recomendado):** copie os `.xls` para `planilhas\` e dê duplo clique em `importar-planilhas.bat`,  
ou passe o caminho UNC:

```bat
importar-planilhas.bat "\\192.168.0.121\logistica\BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO\RELATÓRIOS PEDRO\Pedro - Situações Analisadas Felipe e Bia"
```

Antes: `.env.import` a partir de `.env.import.example` (secret do app).

Guia completo: [`docs/import-macros-historicas.md`](docs/import-macros-historicas.md)
