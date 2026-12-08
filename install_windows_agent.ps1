param(
  [string]$CloudUrl = $env:CLOUD_URL,
  [string]$AgentToken = $env:AGENT_TOKEN
)

$WorkDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($CloudUrl -and $AgentToken) {
  $cfg = @{ cloudUrl = $CloudUrl; agentToken = $AgentToken } | ConvertTo-Json
  Set-Content -Path (Join-Path $WorkDir "cloud_config.json") -Value $cfg -Encoding UTF8
  Write-Host "Saved cloud_config.json"
}

$NodePath = (Get-Command node -ErrorAction Stop).Source
$TaskName = "BRAIN_Local_Windows_Agent"
$Action = New-ScheduledTaskAction -Execute $NodePath -Argument "`"$WorkDir\windows_agent.js`"" -WorkingDirectory $WorkDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable

try {
  Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force -ErrorAction Stop | Out-Null
  Write-Host "Registered Windows Scheduled Task '$TaskName' (AtLogOn, respects Windows login/lock screen)."
} catch {
  $RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
  $CmdLine = "`"$NodePath`" `"$WorkDir\windows_agent.js`""
  Set-ItemProperty -Path $RunKey -Name $TaskName -Value $CmdLine
  Write-Host "Registered per-user Windows Startup entry '$TaskName' in HKCU Run (no admin needed, respects Windows login/lock screen)."
}
