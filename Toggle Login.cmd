@echo off
cd /d "%~dp0"
if exist ".dev-skip-login" (
    del /f /q ".dev-skip-login"
    echo.
    echo [OMS-WMS] Da BAT man hinh dang nhap (yeu cau email & mat khau).
    echo Hay bam Log out hoac tai lai trang web.
) else (
    echo 1>".dev-skip-login"
    echo.
    echo [OMS-WMS] Da TAT man hinh dang nhap (vao thang vai tro Demo Manager).
    echo Chi can F5 (tai lai trang web) la vao thang, khong can khoi dong lai server!
)
echo.
pause
