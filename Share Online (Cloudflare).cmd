@echo off
setlocal
cd /d "%~dp0"

set "CF=cloudflared"
where cloudflared >nul 2>nul
if errorlevel 1 (
    if exist "%ProgramFiles(x86)%\cloudflared\cloudflared.exe" set "CF=%ProgramFiles(x86)%\cloudflared\cloudflared.exe"
    if exist "%ProgramFiles%\cloudflared\cloudflared.exe" set "CF=%ProgramFiles%\cloudflared\cloudflared.exe"
)

echo ====================================================================
echo [OMS-WMS] Dang tao link cong khai (Cloudflare Quick Tunnel)...
echo Cho khoang 5 giay, copy link dang https://xxxx.trycloudflare.com
echo roi gui cho nhom ban. Giu cua so nay mo trong luc nhom dang test!
echo ====================================================================
echo.
"%CF%" tunnel --url http://127.0.0.1:5173
pause
