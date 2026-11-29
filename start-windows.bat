@echo off
REM solana-memecoin-desk (PAPER) - keeps the desk running, restarts 10 s after a crash.
cd /d "%~dp0"
if not exist data mkdir data
:loop
echo [%date% %time%] starting solana-memecoin-desk (PAPER)...
node server.js >> data\server.log 2>&1
echo [%date% %time%] desk stopped (exit code %errorlevel%). Restarting in 10 seconds. Close this window to stop.
timeout /t 10 /nobreak >nul
goto loop
