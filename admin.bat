@echo off
rem ============================================================
rem  Opens the operations console locally (127.0.0.1 only).
rem  ------------------------------------------------------------
rem  - The page lives in tools/admin/; production /admin is 404.
rem  - This batch starts scripts/admin_local.mjs, which serves the
rem    page on 127.0.0.1 and proxies /internal/* to the production
rem    API (the token comes from .dev.vars / .env).
rem  - Stop it with Ctrl+C in this window.
rem  - Re-running it while it is already up is not an error: the
rem    script prints "already running" and opens the same URL.
rem  - ASCII ONLY on purpose. A UTF-8 batch that also runs chcp
rem    makes cmd.exe lose its read position inside the file and
rem    execute a fragment of a Japanese line (2026-12: cmd said
rem    a Japanese fragment "is not recognized as an internal or
rem    external command"). Japanese guidance is printed by
rem    scripts/admin_local.mjs instead.
rem ============================================================
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install it from https://nodejs.org/ then run admin.bat again.
  pause
  exit /b 1
)

node scripts\admin_local.mjs --open
if errorlevel 1 pause

endlocal
