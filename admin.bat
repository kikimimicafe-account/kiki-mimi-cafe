@echo off
rem ============================================================
rem  運用コンソールをローカル（127.0.0.1）で開く
rem  ------------------------------------------------------------
rem  ・画面は tools/admin/ にあり、本番の /admin は 404（配信しない）
rem  ・このバッチは scripts/admin_local.mjs を起動し、127.0.0.1 で配る
rem  ・/internal/* は本番 API へ中継（トークンは .dev.vars / .env から）
rem  ・終了はこのウィンドウで Ctrl+C
rem ============================================================
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js が見つかりません。https://nodejs.org/ から入れてください。
  pause
  exit /b 1
)

echo 運用コンソールをローカル専用で起動します（127.0.0.1 のみ）。
echo 終了するときは、このウィンドウで Ctrl+C を押してください。
echo.
node scripts\admin_local.mjs --open
if errorlevel 1 pause

endlocal
