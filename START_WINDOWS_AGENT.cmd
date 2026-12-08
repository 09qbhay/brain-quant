@echo off
cd /d "%~dp0"
if "%CLOUD_URL%"=="" (
  echo Set CLOUD_URL and AGENT_TOKEN in environment or cloud_config.json first.
  echo Example: set CLOUD_URL=https://your-cloud-app.onrender.com
)
node windows_agent.js
