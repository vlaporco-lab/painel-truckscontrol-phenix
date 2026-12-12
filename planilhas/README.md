# Planilhas para importar

Coloque aqui os `.xls` / `.xlsx` exportados do portal TrucksControl (subpastas ok).  
**Não faça commit** desses arquivos — ficam só na sua máquina.

## Fluxo rápido (recomendado)

1. Copie as planilhas para esta pasta `planilhas\` (ou use o caminho de rede abaixo).
2. Na raiz do repositório, dê **duplo clique** em `importar-planilhas.bat`.
3. Confira o dry-run e digite **S** para gravar no portal.

## Pasta de origem (rede)

```
\\192.168.0.121\logistica\BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO\RELATÓRIOS PEDRO\Pedro - Situações Analisadas Felipe e Bia
```

Exemplo sem copiar (aspas por causa dos espaços):

```bat
importar-planilhas.bat "\\192.168.0.121\logistica\BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO\RELATÓRIOS PEDRO\Pedro - Situações Analisadas Felipe e Bia"
```

Antes: crie `.env.import` na raiz (veja `.env.import.example`) com o secret, ou informe quando o script pedir.
