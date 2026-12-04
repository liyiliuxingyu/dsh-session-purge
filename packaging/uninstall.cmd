@echo off
setlocal
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" %*
if errorlevel 1 (
  echo.
  echo [ERROR] Uninstallation failed. See the messages above.
) else (
  echo.
  echo Done. Restart DeepSeek Harness.
)
echo.
pause
endlocal
