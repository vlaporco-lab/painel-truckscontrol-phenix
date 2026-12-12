@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

REM Duplo clique: usa pasta planilhas\
REM Ou passe caminho UNC entre aspas, ex.:
REM   importar-planilhas.bat "\\192.168.0.121\logistica\BEATRIZ DE BARROS VERTUAN- JORNADA DE TRABALHO\RELATÓRIOS PEDRO\Pedro - Situações Analisadas Felipe e Bia"

where powershell >nul 2>&1
if errorlevel 1 (
  echo PowerShell nao encontrado.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0importar-planilhas.ps1" %*
set ERR=%ERRORLEVEL%
exit /b %ERR%
