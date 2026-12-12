# Importa macros .xls/.xlsx para o portal Frota (dry-run -> confirmação -> apply).
# Duplo clique via importar-planilhas.bat, ou:
#   .\importar-planilhas.ps1
#   .\importar-planilhas.ps1 "\\192.168.0.121\logistica\BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO\RELATÓRIOS PEDRO\Pedro - Situações Analisadas Felipe e Bia"
#
# Defaults de recuperação: base URL do app, --no-skip-from, --force.
# Nunca imprime o secret.

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoRoot

$DefaultRoot = Join-Path $RepoRoot "planilhas"
$RedePadrao = "\\192.168.0.121\logistica\BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO\RELATÓRIOS PEDRO\Pedro - Situações Analisadas Felipe e Bia"
$BaseUrl = "https://frota-truckscontrol.apps.grok.bot"

# Argumento opcional: outra pasta (UNC ok). Aspas no PowerShell: .\importar-planilhas.ps1 "\\servidor\pasta com espaços"
$XlsRoot = if ($args.Count -ge 1 -and -not [string]::IsNullOrWhiteSpace([string]$args[0])) {
  [string]$args[0]
} else {
  $DefaultRoot
}

Write-Host ""
Write-Host "=== Importar planilhas TrucksControl -> Frota ===" -ForegroundColor Cyan
Write-Host "Pasta: $XlsRoot"
Write-Host "App:   $BaseUrl"
Write-Host "(Rede de origem sugerida: $RedePadrao)"
Write-Host ""

if (-not (Test-Path -LiteralPath $XlsRoot)) {
  Write-Host "Pasta nao encontrada: $XlsRoot" -ForegroundColor Red
  Write-Host "Copie os .xls para planilhas\ ou passe o caminho UNC entre aspas." -ForegroundColor Yellow
  Read-Host "Enter para sair"
  exit 1
}

function Ensure-Node {
  $node = Get-Command node -ErrorAction SilentlyContinue
  $npm = Get-Command npm -ErrorAction SilentlyContinue
  if (-not $node -or -not $npm) {
    Write-Host "Node.js / npm nao encontrados. Instale Node 20+ (https://nodejs.org) e tente de novo." -ForegroundColor Red
    Read-Host "Enter para sair"
    exit 1
  }
  Write-Host ("Node: " + (node -v) + " | npm: " + (npm -v))
}

function Ensure-NpmInstall {
  if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
    Write-Host "Instalando dependencias (npm install)..." -ForegroundColor Yellow
    npm install
    if ($LASTEXITCODE -ne 0) { throw "npm install falhou." }
  }
}

function Read-DotEnvImport {
  $path = Join-Path $RepoRoot ".env.import"
  if (-not (Test-Path -LiteralPath $path)) { return @{} }
  $map = @{}
  Get-Content -LiteralPath $path -Encoding UTF8 | ForEach-Object {
    $line = $_.Trim()
    if ($line -eq "" -or $line.StartsWith("#")) { return }
    $eq = $line.IndexOf("=")
    if ($eq -lt 1) { return }
    $k = $line.Substring(0, $eq).Trim()
    $v = $line.Substring($eq + 1).Trim().Trim('"').Trim("'")
    $map[$k] = $v
  }
  return $map
}

function Get-ImportSecret {
  $envMap = Read-DotEnvImport
  if ($envMap["TC_IMPORT_BASE_URL"]) { $script:BaseUrl = $envMap["TC_IMPORT_BASE_URL"].TrimEnd("/") }
  $secret = $envMap["TC_IMPORT_SECRET"]
  if ([string]::IsNullOrWhiteSpace($secret)) { $secret = $envMap["TC_CRON_SECRET"] }
  if ([string]::IsNullOrWhiteSpace($secret)) { $secret = $env:TC_IMPORT_SECRET }
  if ([string]::IsNullOrWhiteSpace($secret)) { $secret = $env:TC_CRON_SECRET }
  if ([string]::IsNullOrWhiteSpace($secret)) {
    Write-Host "Secret nao encontrado em .env.import / ambiente." -ForegroundColor Yellow
    Write-Host "Crie .env.import a partir de .env.import.example, ou digite agora (entrada oculta)."
    $secure = Read-Host "TC_IMPORT_SECRET" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
      $secret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
      [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) | Out-Null
    }
  }
  if ([string]::IsNullOrWhiteSpace($secret)) {
    Write-Host "Secret vazio. Abortando." -ForegroundColor Red
    exit 1
  }
  return $secret
}

Ensure-Node
Ensure-NpmInstall
$secret = Get-ImportSecret

Write-Host ""
Write-Host "=== DRY-RUN (nao grava) ===" -ForegroundColor Cyan
npm run import:macros -- --root $XlsRoot --base-url $BaseUrl --no-skip-from --dry-run
if ($LASTEXITCODE -ne 0) {
  Write-Host "Dry-run falhou." -ForegroundColor Red
  Read-Host "Enter para sair"
  exit $LASTEXITCODE
}

Write-Host ""
$confirm = Read-Host "Gravar no portal agora? (S/N)"
if ($confirm -notin @("S", "s", "Sim", "sim", "Y", "y")) {
  Write-Host "Cancelado. Nada foi gravado." -ForegroundColor Yellow
  Read-Host "Enter para sair"
  exit 0
}

Write-Host ""
Write-Host "=== APPLY (--force, sem skip-from) ===" -ForegroundColor Cyan
# Secret so via env do processo npm — nao aparece na linha de comando do log do npm run
$env:TC_IMPORT_SECRET = $secret
$env:TC_IMPORT_BASE_URL = $BaseUrl
npm run import:macros -- --root $XlsRoot --base-url $BaseUrl --no-skip-from --force --apply
$applyCode = $LASTEXITCODE
Remove-Item Env:TC_IMPORT_SECRET -ErrorAction SilentlyContinue

if ($applyCode -ne 0) {
  Write-Host "Apply terminou com erro (codigo $applyCode)." -ForegroundColor Red
} else {
  Write-Host "Concluido. Valide no painel: Historico por PLACA." -ForegroundColor Green
}

Read-Host "Enter para sair"
exit $applyCode
