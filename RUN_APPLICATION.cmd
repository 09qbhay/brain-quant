@echo off
title WorldQuant BRAIN Autonomous Alpha Application
cd /d "%~dp0"

echo Starting BrainProfile Chrome on CDP port 9222 (if not already running)...
powershell -NoProfile -Command "try { Invoke-RestMethod http://127.0.0.1:9222/json/version -TimeoutSec 2 | Out-Null; Write-Host 'Chrome CDP 9222 already active.' } catch { Start-Process 'C:\Program Files\Google\Chrome\Application\chrome.exe' -ArgumentList '--remote-debugging-port=9222','--user-data-dir=C:\Users\abhay\AppData\Local\Google\Chrome\BrainProfile','https://platform.worldquantbrain.com' -WindowStyle Minimized; Start-Sleep -Seconds 3 }"

echo Starting Web Dashboard + Autonomous Alpha Agent + Mobile Data Tunnel...
node "%~dp0server.js" --public %*
