@echo off
rem Opens the live stock site: SSH tunnel to the VPS (key login, no password) + browser.
rem Needs the "sunaar-stock" entry in %USERPROFILE%\.ssh\config. Keep this window open while using the site.
title Sunaar Live Stock - tunnel
start "" http://localhost:5180
echo Tunnel open: http://localhost:5180   (close this window to disconnect)
:loop
ssh -N sunaar-stock
echo Tunnel dropped, reconnecting in 5 s... (Ctrl+C to stop)
timeout /t 5 /nobreak >nul
goto loop
