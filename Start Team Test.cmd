@echo off
setlocal
cd /d "%~dp0"

:: =====================================================================
:: BAT / TAT CHUC NANG DANG NHAP (CHI DUNG KHI TEST NOI BO)
::   1 = TAT dang nhap (tu dong vao thang vai tro Demo Manager)
::   0 = BAT dang nhap binh thuong (yeu cau email & mat khau)
set OMS_DEMO_AUTO_LOGIN=1
:: =====================================================================

set HOST=0.0.0.0
set PORT=5173

echo [OMS-WMS] Dang khoi dong Backend Django (OMS_DEMO_AUTO_LOGIN=%OMS_DEMO_AUTO_LOGIN%)...
start "OMS-WMS Backend (Django)" /D "%~dp0backend" "%~dp0..\.venv\Scripts\python.exe" manage.py runserver 127.0.0.1:8000 --noreload

echo [OMS-WMS] Dang khoi dong Web Server tren cong %PORT% (cho phep may khac truy cap LAN)...
node server.mjs
pause
