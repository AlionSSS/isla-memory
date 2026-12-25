@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0status.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
echo.
pause
exit /b %EXIT_CODE%
