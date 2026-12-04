@echo off
setlocal
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
if errorlevel 1 (
  echo.
  echo [ERROR] Installation failed. See the messages above.
) else (
  echo.
  echo Done. Restart DeepSeek Harness to activate the plugin.
)
echo.
pause
endlocal
