param(
  [string]$PublicDomain = "",
  [string]$TunnelName = "gemini-hub",
  [ValidateSet("", "tailscale-funnel", "cloudflare-quick", "cloudflare-named", "ngrok", "none")]
  [string]$TunnelMode = "",
  [ValidateSet("legacy", "oauth2", "dual")]
  [string]$AuthMode = "legacy",
  [string[]]$AllowedRoots = @($env:USERPROFILE),
  [string]$AgyStandardModel = "",
  [string]$AgyHeavyModel = "",
  [string[]]$EnableAgents = @(),
  [string[]]$DisableAgents = @(),
  [switch]$ScanAgents,
  [switch]$AllowAllPaths,
  [switch]$RegisterTask,
  [switch]$Elevated
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$HubDir = Join-Path $RepoRoot "hub"
$ConfigPath = Join-Path $HubDir "config.json"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCmd) {
  throw "Node.js 20+ not found in PATH. Install Node.js 20+ from https://nodejs.org first."
}
$nodeVerStr = (& $nodeCmd.Source -v).Trim()
$nodeMajor = 0
if ($nodeVerStr -match '^v(\d+)') { $nodeMajor = [int]$Matches[1] }
if ($nodeMajor -lt 20) {
  throw "Node.js 20+ is required (detected $nodeVerStr). Please upgrade Node.js."
}

$AllowedRoots = @($AllowedRoots | Where-Object { $_ -and $_.Trim().Length -gt 0 })
if ($AllowedRoots.Count -eq 0) {
  $AllowedRoots = @($env:USERPROFILE)
}

# Known local CLI agents Gemini can dispatch work to (users choose which ones to enable)
$KnownAgents = [ordered]@{
  agy      = @{ Label = "Antigravity CLI";   Commands = @("$env:LOCALAPPDATA\agy\bin\agy.exe", "agy") }
  gemini   = @{ Label = "Gemini CLI";        Commands = @("gemini") }
  claude   = @{ Label = "Claude Code CLI";   Commands = @("claude") }
  codex    = @{ Label = "OpenAI Codex CLI";  Commands = @("codex", "$env:LOCALAPPDATA\OpenAI\Codex\bin\*\codex.exe") }
  cline    = @{ Label = "Cline CLI";         Commands = @("cline-cli", "cline") }
  opencode = @{ Label = "OpenCode CLI";      Commands = @("opencode") }
  aider    = @{ Label = "Aider CLI";         Commands = @("aider") }
  dsh      = @{ Label = "DSH Headless CLI";  Commands = @("dsh") }
}

function Find-AgentCommand($cmds) {
  foreach ($c in $cmds) {
    if ($c -match '\*') {
      $hit = Get-ChildItem -Path $c -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
      if ($hit) { return $hit.FullName }
    } elseif ($c -match '[\\/]') {
      if (Test-Path $c) { return (Resolve-Path $c).Path }
    } else {
      $hit = Get-Command $c -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($hit) { return $hit.Source }
    }
  }
  return $null
}

function Invoke-AgentScan {
  $rows = @()
  foreach ($id in $KnownAgents.Keys) {
    $path = Find-AgentCommand $KnownAgents[$id].Commands
    $rows += [pscustomobject]@{ id = $id; label = $KnownAgents[$id].Label; installed = [bool]$path; path = $path }
  }
  return $rows
}

Write-Host "[1/4] Installing Node.js dependencies in $HubDir..."
if (-not $ScanAgents) {
  Push-Location $HubDir
  npm ci --omit=dev --no-fund --no-audit
  $npmExit = $LASTEXITCODE
  Pop-Location
  if ($npmExit -ne 0) {
    throw "npm ci failed with exit code $npmExit in $HubDir"
  }
} else {
  Write-Host "  (skipped: -ScanAgents)"
}

Write-Host "[2/4] Ensuring hub/config.json exists with strong random secretPath..."
if (-not (Test-Path $ConfigPath)) {
  $bytes16 = New-Object byte[] 16
  $bytes24 = New-Object byte[] 24
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes16)
    $rng.GetBytes($bytes24)
  } finally {
    $rng.Dispose()
  }
  $secretHex = ($bytes16 | ForEach-Object { $_.ToString("x2") }) -join ""
  $tokenHex = ($bytes24 | ForEach-Object { $_.ToString("x2") }) -join ""

  $cfg = [ordered]@{
    host = "127.0.0.1"
    port = 28790
    adminPort = 28791
    disableAdminConsole = $false
    secretPath = "/mcp-$secretHex"
    bearerToken = $tokenHex
    requireBearerHeader = $false
    authMode = $AuthMode
    secretShield = $true
    sensitivePathGuard = $true
    readOnlyMode = $false
    disableShell = $false
    allowAllPaths = [bool]$AllowAllPaths
    allowedRoots = $AllowedRoots
    defaultWorkspaceDir = $AllowedRoots[0]
    defaultCwd = $AllowedRoots[0]
    tunnelMode = $TunnelMode
    publicDomain = $PublicDomain
    tunnelName = $TunnelName
    tunnelProtocol = "http2"
    agyPath = "$env:LOCALAPPDATA\agy\bin\agy.exe"
    agyStandardModel = $AgyStandardModel
    agyHeavyModel = $AgyHeavyModel
    geminiCliPath = "gemini.cmd"
    geminiCliAuthMode = "auto"
    geminiCliDefaultModel = ""
    geminiCliApiKey = ""
    agents = [ordered]@{}
    cuaDriverPath = "$env:LOCALAPPDATA\Programs\Cua\cua-driver\bin\cua-driver.exe"
    chromeDevtoolsScript = ""
    chromeDevtoolsBrowserUrl = "auto"
    chromeDevtoolsWsEndpoint = ""
    chromeDevtoolsAutoConnect = $false
    chromeDevtoolsChannel = ""
    chromeDevtoolsUserDataDir = ""
    chromeDevtoolsIsolated = $false
    pythonPath = ""
    cocosCreatorPath = ""
    safeCleanupScript = ""
    memoryFilePath = ""
    geminiApiKey = ""
    visionGeminiApiKey = ""
    disableUpdateCheck = $false
    maxOutputChars = 32000
  }
  $json = $cfg | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText($ConfigPath, $json, $Utf8NoBom)
  Write-Host "  Created $ConfigPath (UTF-8 without BOM)"
  Write-Host "  Your private secretPath: /mcp-$secretHex (KEEP SECRET!)"
} else {
  $overrideKeys = @("PublicDomain", "TunnelName", "TunnelMode", "AuthMode", "AllowedRoots", "AgyStandardModel", "AgyHeavyModel", "AllowAllPaths")
  $appliedOverrides = @()
  $hasOverrides = ($overrideKeys | Where-Object { $PSBoundParameters.ContainsKey($_) }).Count -gt 0
  if ($hasOverrides) {
    $existingCfg = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $setProp = {
      param($obj, $name, $val)
      if ($obj.PSObject.Properties[$name]) { $obj.$name = $val }
      else { $obj | Add-Member -NotePropertyName $name -NotePropertyValue $val -Force }
    }
    if ($PSBoundParameters.ContainsKey("PublicDomain")) { & $setProp $existingCfg "publicDomain" $PublicDomain; $appliedOverrides += "publicDomain" }
    if ($PSBoundParameters.ContainsKey("TunnelName")) { & $setProp $existingCfg "tunnelName" $TunnelName; $appliedOverrides += "tunnelName" }
    if ($PSBoundParameters.ContainsKey("TunnelMode")) { & $setProp $existingCfg "tunnelMode" $TunnelMode; $appliedOverrides += "tunnelMode" }
    if ($PSBoundParameters.ContainsKey("AuthMode")) { & $setProp $existingCfg "authMode" $AuthMode; $appliedOverrides += "authMode" }
    if ($PSBoundParameters.ContainsKey("AllowedRoots")) {
      & $setProp $existingCfg "allowedRoots" $AllowedRoots
      & $setProp $existingCfg "defaultWorkspaceDir" $AllowedRoots[0]
      & $setProp $existingCfg "defaultCwd" $AllowedRoots[0]
      $appliedOverrides += "allowedRoots"
    }
    if ($PSBoundParameters.ContainsKey("AgyStandardModel")) { & $setProp $existingCfg "agyStandardModel" $AgyStandardModel; $appliedOverrides += "agyStandardModel" }
    if ($PSBoundParameters.ContainsKey("AgyHeavyModel")) { & $setProp $existingCfg "agyHeavyModel" $AgyHeavyModel; $appliedOverrides += "agyHeavyModel" }
    if ($PSBoundParameters.ContainsKey("AllowAllPaths")) { & $setProp $existingCfg "allowAllPaths" ([bool]$AllowAllPaths); $appliedOverrides += "allowAllPaths" }
    [System.IO.File]::WriteAllText($ConfigPath, ($existingCfg | ConvertTo-Json -Depth 10), $Utf8NoBom)
    Write-Host "  Updated existing $ConfigPath ($($appliedOverrides -join ', '))"
  } else {
    Write-Host "  Keeping existing $ConfigPath"
  }
}

Write-Host "[2b] Scanning this PC for local CLI agents Gemini can dispatch work to..."
$scan = Invoke-AgentScan
$scan | Format-Table id, label, installed, path -AutoSize | Out-String | Write-Host
$scanFile = Join-Path $HubDir "agents-detected.json"
[System.IO.File]::WriteAllText($scanFile, ($scan | ConvertTo-Json -Depth 4), $Utf8NoBom)
Write-Host "  Scan result saved to $scanFile"

if ($EnableAgents.Count -gt 0 -or $DisableAgents.Count -gt 0) {
  $cfgObj = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $cfgObj.PSObject.Properties["agents"] -or $null -eq $cfgObj.agents) {
    $cfgObj | Add-Member -NotePropertyName agents -NotePropertyValue ([pscustomobject]@{}) -Force
  }
  $enableSet = @($EnableAgents | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ })
  $disableSet = @($DisableAgents | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ })
  foreach ($id in $KnownAgents.Keys) {
    $existing = $cfgObj.agents.PSObject.Properties[$id]
    if (-not $existing) {
      $cfgObj.agents | Add-Member -NotePropertyName $id -NotePropertyValue ([pscustomobject]@{ enabled = $false }) -Force
      $existing = $cfgObj.agents.PSObject.Properties[$id]
    }
    $entry = $existing.Value
    if (-not $entry.PSObject.Properties["enabled"]) { $entry | Add-Member -NotePropertyName enabled -NotePropertyValue $false -Force }
    if ($enableSet -contains $id) { $entry.enabled = $true }
    if ($disableSet -contains $id) { $entry.enabled = $false }
  }
  foreach ($custom in $enableSet) {
    if (-not $KnownAgents.Contains($custom)) { Write-Warning "  '$custom' is not a built-in agent. Add it manually under config.json -> agents with a 'command' and 'args' template." }
  }
  [System.IO.File]::WriteAllText($ConfigPath, ($cfgObj | ConvertTo-Json -Depth 10), $Utf8NoBom)
  $enabledNow = @($KnownAgents.Keys | Where-Object { $cfgObj.agents.$_.enabled -eq $true })
  Write-Host "  Enabled agents for dispatch_agent: $($enabledNow -join ', ')" -ForegroundColor Green
} else {
  $installedIds = @($scan | Where-Object { $_.installed } | ForEach-Object { $_.id })
  Write-Host "  Detected installed agents: $($installedIds -join ', ')" -ForegroundColor Cyan
  Write-Host "  None are enabled automatically. Re-run with e.g. -EnableAgents claude,gemini to let Gemini dispatch work to them."
}

if ($ScanAgents) {
  Write-Host "`n-ScanAgents specified: scan finished, skipping remaining setup steps."
  return
}

Write-Host "[3/4] Writing hidden interactive launchers..."
$cmdFile = Join-Path $HubDir "start-hub-daemon.cmd"
$vbsFile = Join-Path $HubDir "start-hub-daemon.vbs"
$cmdLines = @(
  "@echo off",
  "chcp 65001 >nul",
  "cd /d `"$HubDir`"",
  "if exist `"$HubDir\hub-daemon.log`" for %%A in (`"$HubDir\hub-daemon.log`") do if %%~zA GTR 5242880 move /y `"$HubDir\hub-daemon.log`" `"$HubDir\hub-daemon.log.1`" >nul 2>&1",
  "node `"$HubDir\run-all.mjs`" >> `"$HubDir\hub-daemon.log`" 2>&1"
)
$cmdContent = ($cmdLines -join "`r`n") + "`r`n"
[System.IO.File]::WriteAllText($cmdFile, $cmdContent, $Utf8NoBom)

$vbsLines = @(
  "Set sh = CreateObject(`"WScript.Shell`")",
  "sh.CurrentDirectory = `"$HubDir`"",
  "sh.Run `"`"`"$cmdFile`"`"`", 0, False"
)
$vbsContent = ($vbsLines -join "`r`n") + "`r`n"
[System.IO.File]::WriteAllText($vbsFile, $vbsContent, [System.Text.Encoding]::Unicode)

if ($RegisterTask) {
  $taskUser = if ($env:USERDOMAIN) { "$env:USERDOMAIN\$env:USERNAME" } else { $env:USERNAME }
  $runLevel = if ($Elevated) { "Highest" } else { "Limited" }
  Write-Host "[4/4] Registering interactive Windows Scheduled Task 'GeminiLocalMasterHub' (WinSta0\Default, RunLevel=$runLevel)..."
  $action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbsFile`"" -WorkingDirectory $HubDir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $taskUser
  $principal = New-ScheduledTaskPrincipal -UserId $taskUser -LogonType Interactive -RunLevel $runLevel
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0)
  Register-ScheduledTask -TaskName "GeminiLocalMasterHub" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName "GeminiLocalMasterHub"
  Write-Host "  Scheduled Task started on interactive desktop!"
} else {
  Write-Host "[4/4] Skipping Scheduled Task registration. Re-run with -RegisterTask to start on real interactive desktop."
}

Write-Host "`n[Tip] Local Agent Dispatch (user's choice):" -ForegroundColor Cyan
Write-Host "  Gemini can hand work to the local CLI agents YOU enable (dispatch_agent tool)."
Write-Host "  Enable/disable anytime: setup.ps1 -ScanAgents -EnableAgents claude,dsh  /  -DisableAgents agy"
Write-Host "  Or edit hub/config.json -> agents.<id>.enabled / defaultModel / extraArgs (custom CLIs supported)."
Write-Host "`n[Tip] Antigravity Model Selection (Optional & Changeable Anytime):" -ForegroundColor Cyan
Write-Host "  Run 'agy models' to inspect available Antigravity model IDs on this machine."
Write-Host "  Set 'agyStandardModel' (routine tasks) and 'agyHeavyModel' (complex tasks) in hub/config.json."
Write-Host "  Leave them empty to use your local agy.exe default model — you can change them anytime in config.json or per-task in chat."
Write-Host "`n[Tip] Zero-Domain Permanent HTTPS (Tailscale Funnel) & Admin Console:" -ForegroundColor Cyan
Write-Host "  - Admin Console (local-only UI): http://127.0.0.1:28791 (manage folders, OAuth 2.1 PIN, Secret Shield, agents & audit log)"
Write-Host "  - Tailscale Funnel (no domain needed): node hub/run-all.mjs --tailscale --open-ui"
Write-Host "  - OAuth 2.1 endpoint for Gemini Web Custom Connector: https://<your-host>/mcp (leave Client ID & Secret blank)"
Write-Host "`nDone! Run 'node scripts/verify.mjs' after starting the daemon to verify all tools."
