param(
  [Parameter(Mandatory=$true)]
  [ValidateSet("list-windows", "capture", "bring-to-front", "click")]
  [string]$Action,
  [string]$App = "",
  [int]$TargetPid = 0,
  [long]$WindowId = 0,
  [int]$OnScreenOnly = 1,
  [string]$OutPath = "",
  [int]$MaxDimension = 0,
  [double]$X = 0,
  [double]$Y = 0,
  [ValidateSet("left", "right", "middle")]
  [string]$Button = "left",
  [int]$Count = 1
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

$cs = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class HubWin32Desktop
{
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll")]
    private static extern bool SetCursorPos(int x, int y);

    [DllImport("user32.dll")]
    private static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

    private const int DWMWA_CLOAKED = 14;
    private const int SM_CXSCREEN = 0;
    private const int SM_CYSCREEN = 1;
    private const int SW_RESTORE = 9;
    private const uint PW_RENDERFULLCONTENT = 2;

    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;

    public static void EnableDpiAwareness()
    {
        try
        {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        }
        catch { }
        try { SetProcessDPIAware(); } catch { }
    }

    private static bool IsCloaked(IntPtr hWnd)
    {
        try
        {
            int cloaked = 0;
            int hr = DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, Marshal.SizeOf(typeof(int)));
            return hr == 0 && cloaked != 0;
        }
        catch
        {
            return false;
        }
    }

    public sealed class WindowInfo
    {
        public int pid;
        public long window_id;
        public string app_name;
        public string title;
        public int x;
        public int y;
        public int width;
        public int height;
        public bool visible;
        public bool minimized;
    }

    public static List<WindowInfo> ListWindows(string appFilter, int pidFilter, bool onScreenOnly)
    {
        EnableDpiAwareness();
        var list = new List<WindowInfo>();
        var procNames = new Dictionary<int, string>();

        EnumWindows((hWnd, lParam) =>
        {
            bool visible = IsWindowVisible(hWnd);
            if (onScreenOnly && !visible) return true;
            if (onScreenOnly && IsCloaked(hWnd)) return true;

            int len = GetWindowTextLength(hWnd);
            if (onScreenOnly && len <= 0) return true;

            uint rawPid = 0;
            GetWindowThreadProcessId(hWnd, out rawPid);
            int p = unchecked((int)rawPid);
            if (pidFilter > 0 && p != pidFilter) return true;

            string title = "";
            if (len > 0)
            {
                var sb = new StringBuilder(len + 2);
                GetWindowText(hWnd, sb, sb.Capacity);
                title = sb.ToString().Trim();
            }
            if (onScreenOnly && string.IsNullOrEmpty(title)) return true;

            RECT rect;
            if (!GetWindowRect(hWnd, out rect)) return true;
            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;
            bool minimized = IsIconic(hWnd);
            if (onScreenOnly && !minimized && (w <= 0 || h <= 0)) return true;

            string appName;
            if (!procNames.TryGetValue(p, out appName))
            {
                try
                {
                    using (var proc = Process.GetProcessById(p))
                    {
                        appName = proc.ProcessName ?? "";
                    }
                }
                catch
                {
                    appName = "";
                }
                procNames[p] = appName;
            }

            if (!string.IsNullOrEmpty(appFilter))
            {
                bool matchApp = appName.IndexOf(appFilter, StringComparison.OrdinalIgnoreCase) >= 0;
                bool matchTitle = title.IndexOf(appFilter, StringComparison.OrdinalIgnoreCase) >= 0;
                if (!matchApp && !matchTitle) return true;
            }

            list.Add(new WindowInfo
            {
                pid = p,
                window_id = hWnd.ToInt64(),
                app_name = appName,
                title = title,
                x = rect.Left,
                y = rect.Top,
                width = w,
                height = h,
                visible = visible,
                minimized = minimized
            });
            return true;
        }, IntPtr.Zero);

        return list;
    }

    public static IntPtr ResolveHwnd(int pid, long windowId)
    {
        if (windowId > 0)
        {
            var h = new IntPtr(windowId);
            if (IsWindow(h)) return h;
        }
        if (pid > 0)
        {
            try
            {
                using (var proc = Process.GetProcessById(pid))
                {
                    if (proc.MainWindowHandle != IntPtr.Zero) return proc.MainWindowHandle;
                }
            }
            catch { }
            var wins = ListWindows("", pid, true);
            if (wins.Count > 0) return new IntPtr(wins[0].window_id);
        }
        return IntPtr.Zero;
    }

    private static bool LooksMostlyEmpty(Bitmap bmp)
    {
        int stepX = Math.Max(1, bmp.Width / 8);
        int stepY = Math.Max(1, bmp.Height / 8);
        int nonZero = 0;
        for (int y = stepY / 2; y < bmp.Height; y += stepY)
        {
            for (int x = stepX / 2; x < bmp.Width; x += stepX)
            {
                Color c = bmp.GetPixel(x, y);
                if (c.R != 0 || c.G != 0 || c.B != 0)
                {
                    nonZero++;
                    if (nonZero >= 3) return false;
                }
            }
        }
        return true;
    }

    public static int[] CaptureToPng(int pid, long windowId, string outPath, int maxDim)
    {
        EnableDpiAwareness();
        Bitmap raw = null;
        Bitmap finalBmp = null;
        try
        {
            if (pid > 0 || windowId > 0)
            {
                IntPtr hWnd = ResolveHwnd(pid, windowId);
                if (hWnd == IntPtr.Zero)
                {
                    throw new Exception("Target window not found for pid=" + pid + ", window_id=" + windowId);
                }
                if (IsIconic(hWnd))
                {
                    ShowWindow(hWnd, SW_RESTORE);
                    Thread.Sleep(120);
                }
                RECT rect;
                if (!GetWindowRect(hWnd, out rect))
                {
                    throw new Exception("GetWindowRect failed for window_id=" + hWnd.ToInt64());
                }
                int w = Math.Max(1, rect.Right - rect.Left);
                int h = Math.Max(1, rect.Bottom - rect.Top);
                raw = new Bitmap(w, h, PixelFormat.Format32bppArgb);
                bool pwOk = false;
                using (Graphics g = Graphics.FromImage(raw))
                {
                    IntPtr hdc = g.GetHdc();
                    try
                    {
                        pwOk = PrintWindow(hWnd, hdc, PW_RENDERFULLCONTENT);
                        if (!pwOk) pwOk = PrintWindow(hWnd, hdc, 0);
                    }
                    finally
                    {
                        g.ReleaseHdc(hdc);
                    }
                }
                if (!pwOk || LooksMostlyEmpty(raw))
                {
                    try
                    {
                        using (Graphics g = Graphics.FromImage(raw))
                        {
                            g.CopyFromScreen(rect.Left, rect.Top, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
                        }
                    }
                    catch (System.ComponentModel.Win32Exception ex)
                    {
                        throw new Exception("Window screen capture failed (interactive Windows desktop session may be locked or RDP-disconnected): " + ex.Message, ex);
                    }
                }
            }
            else
            {
                int w = Math.Max(1, GetSystemMetrics(SM_CXSCREEN));
                int h = Math.Max(1, GetSystemMetrics(SM_CYSCREEN));
                raw = new Bitmap(w, h, PixelFormat.Format32bppArgb);
                try
                {
                    using (Graphics g = Graphics.FromImage(raw))
                    {
                        g.CopyFromScreen(0, 0, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
                    }
                }
                catch (System.ComponentModel.Win32Exception ex)
                {
                    throw new Exception("Desktop screen capture failed (interactive Windows desktop session may be locked or RDP-disconnected): " + ex.Message, ex);
                }
            }

            int origW = raw.Width;
            int origH = raw.Height;
            int outW = origW;
            int outH = origH;

            if (maxDim > 0 && (origW > maxDim || origH > maxDim))
            {
                double scale = Math.Min((double)maxDim / origW, (double)maxDim / origH);
                outW = Math.Max(1, (int)Math.Round(origW * scale));
                outH = Math.Max(1, (int)Math.Round(origH * scale));
                finalBmp = new Bitmap(outW, outH, PixelFormat.Format32bppArgb);
                using (Graphics g = Graphics.FromImage(finalBmp))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.SmoothingMode = SmoothingMode.HighQuality;
                    g.DrawImage(raw, 0, 0, outW, outH);
                }
                finalBmp.Save(outPath, ImageFormat.Png);
            }
            else
            {
                raw.Save(outPath, ImageFormat.Png);
            }

            return new int[] { outW, outH, origW, origH };
        }
        finally
        {
            if (finalBmp != null) finalBmp.Dispose();
            if (raw != null) raw.Dispose();
        }
    }

    public static long BringToFront(int pid, long windowId)
    {
        IntPtr hWnd = ResolveHwnd(pid, windowId);
        if (hWnd == IntPtr.Zero)
        {
            throw new Exception("Target window not found for pid=" + pid + ", window_id=" + windowId);
        }
        if (IsIconic(hWnd))
        {
            ShowWindow(hWnd, SW_RESTORE);
        }
        BringWindowToTop(hWnd);
        SetForegroundWindow(hWnd);
        return hWnd.ToInt64();
    }

    public static int[] Click(int pid, long windowId, double x, double y, string button, int count)
    {
        EnableDpiAwareness();
        int screenX = (int)Math.Round(x);
        int screenY = (int)Math.Round(y);

        if (pid > 0 || windowId > 0)
        {
            IntPtr hWnd = ResolveHwnd(pid, windowId);
            if (hWnd == IntPtr.Zero)
            {
                throw new Exception("Target window not found for pid=" + pid + ", window_id=" + windowId);
            }
            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
                Thread.Sleep(120);
            }
            SetForegroundWindow(hWnd);
            Thread.Sleep(40);
            RECT rect;
            if (!GetWindowRect(hWnd, out rect))
            {
                throw new Exception("GetWindowRect failed for window_id=" + hWnd.ToInt64());
            }
            screenX = rect.Left + (int)Math.Round(x);
            screenY = rect.Top + (int)Math.Round(y);
        }

        uint downFlag = MOUSEEVENTF_LEFTDOWN;
        uint upFlag = MOUSEEVENTF_LEFTUP;
        if (string.Equals(button, "right", StringComparison.OrdinalIgnoreCase))
        {
            downFlag = MOUSEEVENTF_RIGHTDOWN;
            upFlag = MOUSEEVENTF_RIGHTUP;
        }
        else if (string.Equals(button, "middle", StringComparison.OrdinalIgnoreCase))
        {
            downFlag = MOUSEEVENTF_MIDDLEDOWN;
            upFlag = MOUSEEVENTF_MIDDLEUP;
        }

        SetCursorPos(screenX, screenY);
        Thread.Sleep(25);
        int clicks = Math.Max(1, Math.Min(3, count));
        for (int i = 0; i < clicks; i++)
        {
            mouse_event(downFlag, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(20);
            mouse_event(upFlag, 0, 0, 0, UIntPtr.Zero);
            if (i + 1 < clicks) Thread.Sleep(45);
        }

        return new int[] { screenX, screenY };
    }
}
"@

Add-Type -TypeDefinition $cs -ReferencedAssemblies @("System.Drawing", "System.Windows.Forms")

switch ($Action) {
  "list-windows" {
    $wins = [HubWin32Desktop]::ListWindows($App, $TargetPid, ($OnScreenOnly -ne 0))
    $items = @()
    foreach ($w in $wins) {
      $items += [ordered]@{
        pid = $w.pid
        window_id = $w.window_id
        app_name = $w.app_name
        title = $w.title
        bounds = [ordered]@{
          x = $w.x
          y = $w.y
          width = $w.width
          height = $w.height
        }
        visible = $w.visible
        minimized = $w.minimized
      }
    }
    $payload = [ordered]@{
      ok = $true
      backend = "win32-native-fallback"
      count = $items.Count
      windows = $items
    }
    if ($items.Count -eq 0) {
      $payload["warning"] = "No visible top-level windows detected (interactive Windows desktop session may be locked or RDP-disconnected)."
    }
    $payload | ConvertTo-Json -Depth 5 -Compress
  }
  "capture" {
    if (-not $OutPath) { throw "Missing -OutPath for capture action" }
    $fullOut = [System.IO.Path]::GetFullPath($OutPath)
    $parentDir = [System.IO.Path]::GetDirectoryName($fullOut)
    if ($parentDir -and -not (Test-Path $parentDir)) {
      New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }
    $dims = [HubWin32Desktop]::CaptureToPng($TargetPid, $WindowId, $fullOut, $MaxDimension)
    $payload = [ordered]@{
      ok = $true
      backend = "win32-native-fallback"
      outPath = $fullOut
      width = $dims[0]
      height = $dims[1]
      originalWidth = $dims[2]
      originalHeight = $dims[3]
    }
    $payload | ConvertTo-Json -Depth 4 -Compress
  }
  "bring-to-front" {
    $hwnd = [HubWin32Desktop]::BringToFront($TargetPid, $WindowId)
    $payload = [ordered]@{
      ok = $true
      backend = "win32-native-fallback"
      pid = $TargetPid
      window_id = $hwnd
    }
    $payload | ConvertTo-Json -Depth 4 -Compress
  }
  "click" {
    $pos = [HubWin32Desktop]::Click($TargetPid, $WindowId, $X, $Y, $Button, $Count)
    $payload = [ordered]@{
      ok = $true
      backend = "win32-native-fallback"
      screenX = $pos[0]
      screenY = $pos[1]
      button = $Button
      count = $Count
    }
    $payload | ConvertTo-Json -Depth 4 -Compress
  }
}
