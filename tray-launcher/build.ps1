param(
    [switch]$NoShortcut
)

$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$SrcDir = Join-Path $RootDir "src"
$AssetsDir = Join-Path $RootDir "assets"
$LogsDir = Join-Path $RootDir "logs"

$CscCandidates = @(
    (Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
    (Join-Path $env:SystemRoot "Microsoft.NET\Framework\v4.0.30319\csc.exe")
)
$Csc = $CscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $Csc) {
    throw ".NET Framework 4.x csc.exe not found under $env:SystemRoot\Microsoft.NET"
}

New-Item -ItemType Directory -Force -Path $AssetsDir | Out-Null
New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null

# 1. Compile and run temporary icon generator
$IconGenExe = Join-Path $RootDir "IconGen.tmp.exe"
& $Csc /nologo /optimize+ /codepage:65001 `
    /r:System.Drawing.dll `
    /out:$IconGenExe `
    (Join-Path $SrcDir "IconGen.cs")
if ($LASTEXITCODE -ne 0) { throw "IconGen.cs compile failed" }

& $IconGenExe $AssetsDir
if ($LASTEXITCODE -ne 0) { throw "Icon generation failed" }
Remove-Item -Force -ErrorAction SilentlyContinue $IconGenExe

# 2. Stop existing launcher instance if running before replacing exe
$RunningLauncher = Get-Process -Name "GeminiHubLauncher" -ErrorAction SilentlyContinue
if ($RunningLauncher) {
    $RunningLauncher | Stop-Process -Force
    Start-Sleep -Milliseconds 400
}

$RunningIco = Join-Path $AssetsDir "hub-running.ico"
$StoppedIco = Join-Path $AssetsDir "hub-stopped.ico"
$BusyIco = Join-Path $AssetsDir "hub-busy.ico"

# 3. Compile GeminiHubLauncher.exe with embedded icons
$OutExe = Join-Path $RootDir "GeminiHubLauncher.exe"
& $Csc /nologo /target:winexe /optimize+ /codepage:65001 `
    "/win32icon:$RunningIco" `
    "/resource:$RunningIco,hub-running.ico" `
    "/resource:$StoppedIco,hub-stopped.ico" `
    "/resource:$BusyIco,hub-busy.ico" `
    /r:System.Windows.Forms.dll `
    /r:System.Drawing.dll `
    /r:System.Management.dll `
    /r:System.Web.Extensions.dll `
    /r:System.Net.Http.dll `
    "/out:$OutExe" `
    (Join-Path $SrcDir "Program.cs")
if ($LASTEXITCODE -ne 0) { throw "Program.cs compile failed" }

# 4. Create shortcut for easy taskbar pinning (ASCII-safe Unicode name for PS 5.1)
if (-not $NoShortcut) {
    $ShortcutName = "Gemini Hub " + [char]0x542F + [char]0x52A8 + [char]0x5668 + ".lnk"
    $ShortcutPath = Join-Path $RootDir $ShortcutName
    $WshShell = New-Object -ComObject WScript.Shell
    $Shortcut = $WshShell.CreateShortcut($ShortcutPath)
    $Shortcut.TargetPath = $OutExe
    $Shortcut.WorkingDirectory = $RootDir
    $Shortcut.IconLocation = "$OutExe,0"
    $Shortcut.Description = "Gemini Local Master Hub Taskbar Launcher"
    $Shortcut.Save()
    Write-Host "Shortcut created: $ShortcutPath"
}

Write-Host "Build succeeded: $OutExe"
