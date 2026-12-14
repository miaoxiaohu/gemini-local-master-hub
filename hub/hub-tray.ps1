#requires -Version 5.1
# Fallback PowerShell tray script; primary Windows tray binary is GeminiHubTray.exe (built from GeminiHubTray.cs).
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$HubDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $HubDir
$TaskName = "GeminiLocalMasterHub"
$McpPort = 28790
$AdminPort = 28791
$cfgFile = Join-Path $HubDir "config.json"
if (Test-Path -LiteralPath $cfgFile) {
    try {
        $cfgObj = Get-Content -LiteralPath $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfgObj.port -and [int]$cfgObj.port -ge 1 -and [int]$cfgObj.port -le 65535) {
            $McpPort = [int]$cfgObj.port
            $AdminPort = if ($McpPort -lt 65535) { $McpPort + 1 } else { $McpPort }
        }
        if ($cfgObj.adminPort -and [int]$cfgObj.adminPort -ge 1 -and [int]$cfgObj.adminPort -le 65535) {
            $AdminPort = [int]$cfgObj.adminPort
        }
    } catch {}
}
$LogFile = Join-Path $HubDir "hub-daemon.log"
$AdminUrl = "http://127.0.0.1:$AdminPort"
$HealthUrl = "http://127.0.0.1:$McpPort/health"

# Single-instance guard
$mutex = $null
$hasHandle = $false
try {
    $mutex = New-Object System.Threading.Mutex($false, "GeminiLocalMasterHubTray")
    try {
        $hasHandle = $mutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
        $hasHandle = $true
    }
} catch [System.UnauthorizedAccessException] {
    $hasHandle = $false
}

if (-not $hasHandle) {
    if ($mutex) { $mutex.Dispose() }
    exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class HubTrayNative {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool DestroyIcon(IntPtr hIcon);
}
"@

function New-StatusBadgeIcon {
    param(
        [string]$IcoPath,
        [string]$PngPath,
        [System.Drawing.Color]$BadgeColor
    )
    $bmp = New-Object System.Drawing.Bitmap(64, 64, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $drewBase = $false
    if ($PngPath -and (Test-Path -LiteralPath $PngPath)) {
        try {
            $baseImg = [System.Drawing.Image]::FromFile($PngPath)
            $g.DrawImage($baseImg, 0, 0, 64, 64)
            $baseImg.Dispose()
            $drewBase = $true
        } catch {
            $drewBase = $false
        }
    }
    if (-not $drewBase -and $IcoPath -and (Test-Path -LiteralPath $IcoPath)) {
        try {
            $baseIcon = New-Object System.Drawing.Icon($IcoPath, 64, 64)
            $g.DrawIcon($baseIcon, (New-Object System.Drawing.Rectangle(0, 0, 64, 64)))
            $baseIcon.Dispose()
            $drewBase = $true
        } catch {
            $drewBase = $false
        }
    }
    if (-not $drewBase) {
        $g.DrawIcon([System.Drawing.SystemIcons]::Application, (New-Object System.Drawing.Rectangle(0, 0, 64, 64)))
    }

    $borderBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(245, 255, 255, 255))
    $dotBrush = New-Object System.Drawing.SolidBrush($BadgeColor)
    $g.FillEllipse($borderBrush, 41, 41, 21, 21)
    $g.FillEllipse($dotBrush, 44, 44, 15, 15)
    $borderBrush.Dispose()
    $dotBrush.Dispose()
    $g.Dispose()

    $hIcon = $bmp.GetHicon()
    $tmpIcon = [System.Drawing.Icon]::FromHandle($hIcon)
    $ownedIcon = [System.Drawing.Icon]$tmpIcon.Clone()
    $tmpIcon.Dispose()
    [void][HubTrayNative]::DestroyIcon($hIcon)
    $bmp.Dispose()
    return $ownedIcon
}

function Test-LocalPort {
    param([int]$Port, [int]$TimeoutMs = 150)
    $client = $null
    $ar = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $ar = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
        $ok = $ar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)
        if (-not $ok) { return $false }
        $client.EndConnect($ar)
        return $true
    } catch {
        return $false
    } finally {
        if ($ar -and $ar.AsyncWaitHandle) {
            try { $ar.AsyncWaitHandle.Close() } catch {}
        }
        if ($client) {
            try { $client.Close() } catch {}
        }
    }
}

function Get-ListeningPortPid {
    param([int]$Port)
    try {
        $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($conn) { return [int]$conn.OwningProcess }
    } catch {}
    return $null
}

function Get-HubStatus {
    $mcpOpen = Test-LocalPort -Port $McpPort -TimeoutMs 150
    $adminOpen = Test-LocalPort -Port $AdminPort -TimeoutMs 150
    $listenPid = Get-ListeningPortPid -Port $McpPort
    if (-not $listenPid) {
        $listenPid = Get-ListeningPortPid -Port $AdminPort
    }
    $taskState = "Unknown"
    try {
        $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($t) { $taskState = [string]$t.State } else { $taskState = "NotFound" }
    } catch {}
    $running = ($mcpOpen -or $adminOpen)
    return [PSCustomObject]@{
        Running   = $running
        McpOpen   = $mcpOpen
        AdminOpen = $adminOpen
        Pid       = $listenPid
        TaskState = $taskState
    }
}

function Wait-Pump {
    param([int]$Milliseconds)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $Milliseconds) {
        [System.Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 80
    }
}

function Format-TrayText {
    param([string]$Text)
    if ($Text.Length -le 63) { return $Text }
    return $Text.Substring(0, 60) + "..."
}

$script:IsBusy = $false

$icoPath = Join-Path $ProjectRoot "assets\favicon.ico"
$pngPath = Join-Path $ProjectRoot "assets\app-icon.png"
$iconRunning = New-StatusBadgeIcon -IcoPath $icoPath -PngPath $pngPath -BadgeColor ([System.Drawing.Color]::FromArgb(34, 197, 94))
$iconStopped = New-StatusBadgeIcon -IcoPath $icoPath -PngPath $pngPath -BadgeColor ([System.Drawing.Color]::FromArgb(239, 68, 68))

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$itemStatus = $menu.Items.Add("状态: 检测中...")
$itemStatus.Enabled = $false
[void]$menu.Items.Add("-")
$itemStart = $menu.Items.Add("启动服务")
$itemStop = $menu.Items.Add("停止服务")
$itemRestart = $menu.Items.Add("重启服务")
[void]$menu.Items.Add("-")
$itemOpenAdmin = $menu.Items.Add("打开管理面板 (:$AdminPort)")
$itemDetails = $menu.Items.Add("查看详细状态")
$itemLog = $menu.Items.Add("查看运行日志")
[void]$menu.Items.Add("-")
$itemExit = $menu.Items.Add("退出托盘图标 (不影响后台服务)")

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Icon = $iconStopped
$notifyIcon.Text = "Gemini Hub: 初始化中..."
$notifyIcon.ContextMenuStrip = $menu
$notifyIcon.Visible = $true

function Update-TrayState {
    $st = Get-HubStatus
    if ($st.Running) {
        $notifyIcon.Icon = $iconRunning
        $notifyIcon.Text = Format-TrayText "Gemini Hub: 运行中 (:$McpPort / :$AdminPort)"
        $pidLabel = if ($st.Pid) { "PID $($st.Pid)" } else { "在线" }
        $modeLabel = if ($st.TaskState -eq "Running") { "计划任务" } else { "独立常驻" }
        $itemStatus.Text = "状态: 运行中 ($pidLabel | $modeLabel)"
        $itemStart.Enabled = $false
        $itemStop.Enabled = -not $script:IsBusy
        $itemRestart.Enabled = -not $script:IsBusy
    } else {
        $notifyIcon.Icon = $iconStopped
        $notifyIcon.Text = Format-TrayText "Gemini Hub: 已停止"
        $itemStatus.Text = "状态: 已停止 (任务: $($st.TaskState))"
        $itemStart.Enabled = -not $script:IsBusy
        $itemStop.Enabled = $false
        $itemRestart.Enabled = -not $script:IsBusy
    }
}

function Start-HubService {
    if ($script:IsBusy) { return }
    $script:IsBusy = $true
    try {
        $itemStart.Enabled = $false
        $itemStop.Enabled = $false
        $itemRestart.Enabled = $false
        $notifyIcon.Text = Format-TrayText "Gemini Hub: 正在启动..."

        try { Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
        Wait-Pump -Milliseconds 1500

        $taskRunning = $false
        try {
            $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
            if ($t -and [string]$t.State -eq "Running") { $taskRunning = $true }
        } catch {}

        if (-not (Test-LocalPort -Port $McpPort -TimeoutMs 150) -and -not $taskRunning) {
            Start-Process -FilePath "C:\Windows\System32\wscript.exe" `
                -ArgumentList "`"$HubDir\start-hub-daemon.vbs`"" `
                -WorkingDirectory $HubDir -WindowStyle Hidden | Out-Null
        }

        $deadline = [DateTime]::UtcNow.AddSeconds(8)
        while ([DateTime]::UtcNow -lt $deadline) {
            if (Test-LocalPort -Port $McpPort -TimeoutMs 150) { break }
            Wait-Pump -Milliseconds 200
        }
        Update-TrayState
        $st = Get-HubStatus
        if ($st.Running) {
            $notifyIcon.ShowBalloonTip(2500, "Gemini Local Master Hub", "服务已启动 (:$McpPort / :$AdminPort)", [System.Windows.Forms.ToolTipIcon]::Info)
        } else {
            $notifyIcon.ShowBalloonTip(3500, "Gemini Local Master Hub", "启动未就绪，请检查运行日志", [System.Windows.Forms.ToolTipIcon]::Warning)
        }
    } catch {
        [System.Windows.Forms.MessageBox]::Show("启动失败: $($_.Exception.Message)", "Gemini Local Master Hub", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error) | Out-Null
    } finally {
        $script:IsBusy = $false
        Update-TrayState
    }
}

function Stop-HubService {
    if ($script:IsBusy) { return }
    $script:IsBusy = $true
    try {
        $itemStart.Enabled = $false
        $itemStop.Enabled = $false
        $itemRestart.Enabled = $false
        $notifyIcon.Text = Format-TrayText "Gemini Hub: 正在停止..."

        try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}

        $pidsToKill = New-Object System.Collections.Generic.HashSet[int]
        foreach ($p in @((Get-ListeningPortPid -Port $McpPort), (Get-ListeningPortPid -Port $AdminPort))) {
            if ($p -and $p -gt 0) { [void]$pidsToKill.Add($p) }
        }
        try {
            $nodeProcs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
                $_.CommandLine -and (
                    $_.CommandLine -like "*$HubDir*run-all.mjs*" -or
                    $_.CommandLine -like "*$HubDir*server.mjs*" -or
                    $_.CommandLine -like "*gemini-local-master-hub*run-all.mjs*" -or
                    $_.CommandLine -like "*gemini-local-master-hub*server.mjs*"
                )
            }
            foreach ($np in $nodeProcs) {
                [void]$pidsToKill.Add([int]$np.ProcessId)
            }
            $cmdProcs = Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" -ErrorAction SilentlyContinue | Where-Object {
                $_.CommandLine -and ($_.CommandLine -like "*start-hub-daemon.cmd*")
            }
            foreach ($cp in $cmdProcs) {
                [void]$pidsToKill.Add([int]$cp.ProcessId)
            }
            $wscriptProcs = Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" -ErrorAction SilentlyContinue | Where-Object {
                $_.CommandLine -and ($_.CommandLine -like "*start-hub-daemon.vbs*")
            }
            foreach ($wp in $wscriptProcs) {
                [void]$pidsToKill.Add([int]$wp.ProcessId)
            }
        } catch {}

        foreach ($targetPid in $pidsToKill) {
            & taskkill.exe /PID $targetPid /T /F 2>&1 | Out-Null
        }

        $deadline = [DateTime]::UtcNow.AddSeconds(5)
        while ([DateTime]::UtcNow -lt $deadline) {
            if (-not (Test-LocalPort -Port $McpPort -TimeoutMs 100) -and -not (Test-LocalPort -Port $AdminPort -TimeoutMs 100)) {
                break
            }
            Wait-Pump -Milliseconds 180
        }
        $stillRunning = (Test-LocalPort -Port $McpPort -TimeoutMs 100) -or (Test-LocalPort -Port $AdminPort -TimeoutMs 100)
        if (-not $stillRunning) {
            try {
                $lockFile = Join-Path $HubDir "hub-daemon.lock"
                if (Test-Path -LiteralPath $lockFile) { Remove-Item -LiteralPath $lockFile -Force -ErrorAction SilentlyContinue }
            } catch {}
            Update-TrayState
            $notifyIcon.ShowBalloonTip(2500, "Gemini Local Master Hub", "服务已停止", [System.Windows.Forms.ToolTipIcon]::Info)
        } else {
            Update-TrayState
            $notifyIcon.ShowBalloonTip(3500, "Gemini Local Master Hub", "部分进程可能仍在监听端口，请检查日志或任务管理器", [System.Windows.Forms.ToolTipIcon]::Warning)
        }
    } catch {
        [System.Windows.Forms.MessageBox]::Show("停止失败: $($_.Exception.Message)", "Gemini Local Master Hub", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error) | Out-Null
    } finally {
        $script:IsBusy = $false
        Update-TrayState
    }
}

function Restart-HubService {
    Stop-HubService
    Start-HubService
}

function Show-DetailedStatus {
    $st = Get-HubStatus
    $healthLine = "未响应"
    if ($st.McpOpen) {
        try {
            $resp = Invoke-WebRequest -UseBasicParsing -Uri $HealthUrl -TimeoutSec 2
            $healthLine = "HTTP $($resp.StatusCode) OK"
        } catch {
            $healthLine = "端口已监听但请求失败: $($_.Exception.Message)"
        }
    }
    $sessionInfo = "-"
    if ($st.Pid) {
        try {
            $proc = Get-Process -Id $st.Pid -ErrorAction SilentlyContinue
            if ($proc) { $sessionInfo = "Session $($proc.SessionId)" }
        } catch {}
    }
    $modeText = if (-not $st.Running) {
        "未运行 (计划任务: $($st.TaskState))"
    } elseif ($st.TaskState -eq "Running") {
        "计划任务托管"
    } else {
        "独立常驻 (计划任务: $($st.TaskState))"
    }
    $msg = @(
        "服务状态: " + ($(if ($st.Running) { "运行中" } else { "已停止" })),
        "运行模式: $modeText",
        "计划任务 ($TaskName): $($st.TaskState)",
        "MCP 端口 ($McpPort): " + ($(if ($st.McpOpen) { "监听中" } else { "未监听" })),
        "管理面板端口 ($AdminPort): " + ($(if ($st.AdminOpen) { "监听中" } else { "未监听" })),
        "健康检查 (/health): $healthLine",
        "进程 PID: " + ($(if ($st.Pid) { "$($st.Pid) ($sessionInfo)" } else { "无" })),
        "日志文件: $LogFile"
    ) -join [Environment]::NewLine

    [System.Windows.Forms.MessageBox]::Show(
        $msg,
        "Gemini Local Master Hub - 状态",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        $(if ($st.Running) { [System.Windows.Forms.MessageBoxIcon]::Information } else { [System.Windows.Forms.MessageBoxIcon]::Warning })
    ) | Out-Null
}

$itemStart.Add_Click({ Start-HubService })
$itemStop.Add_Click({ Stop-HubService })
$itemRestart.Add_Click({ Restart-HubService })
$itemOpenAdmin.Add_Click({ Start-Process $AdminUrl })
$itemDetails.Add_Click({ Show-DetailedStatus })
$itemLog.Add_Click({
    if (-not (Test-Path -LiteralPath $LogFile)) {
        [System.IO.File]::WriteAllText($LogFile, "", [System.Text.UTF8Encoding]::new($false))
    }
    Start-Process "notepad.exe" -ArgumentList "`"$LogFile`""
})
$itemExit.Add_Click({
    $timer.Stop()
    $notifyIcon.Visible = $false
    [System.Windows.Forms.Application]::ExitThread()
})

$notifyIcon.Add_MouseClick({
    param($sender, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
        Update-TrayState
        $mi = [System.Windows.Forms.NotifyIcon].GetMethod("ShowContextMenu", [System.Reflection.BindingFlags]"Instance,NonPublic")
        if ($mi) { $mi.Invoke($notifyIcon, $null) }
    }
})

$notifyIcon.Add_DoubleClick({
    Start-Process $AdminUrl
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$timer.Add_Tick({
    if (-not $script:IsBusy) {
        Update-TrayState
    }
})
$timer.Start()

Update-TrayState
[System.Windows.Forms.Application]::Run()

# Cleanup
$timer.Dispose()
$notifyIcon.Dispose()
$menu.Dispose()
$iconRunning.Dispose()
$iconStopped.Dispose()
if ($mutex) {
    try { $mutex.ReleaseMutex() } catch {}
    $mutex.Dispose()
}
