@echo off
title WhatsApp PayBot - Always On Server
cd /d "%~dp0"
:loop
echo Starting WhatsApp PayBot...
node src/server.js
echo Bot stopped or crashed. Restarting in 3 seconds...
timeout /t 3 /nobreak >nul
goto loop

