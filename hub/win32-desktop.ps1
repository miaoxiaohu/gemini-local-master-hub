param(
  [Parameter(Mandatory=$true)]
  [ValidateSet("list-windows", "capture", "bring-to-front", "click", "drag", "type-text", "hotkey", "scroll", "clipboard-read", "clipboard-write", "worker")]
  [string]$Action,
  [string]$App = "",
  [int]$TargetPid = 0,
  [long]$WindowId = 0,
  [int]$OnScreenOnly = 1,
  [string]$OutPath = "",
  [int]$MaxDimension = 0,
  [double]$X = 0,
  [double]$Y = 0,
  [double]$ToX = 0,
  [double]$ToY = 0,
  [int]$DurationMs = 500,
  [int]$Steps = 20,
  [int]$HasPoint = 0,
  [ValidateSet("left", "right", "middle")]
  [string]$Button = "left",
  [int]$Count = 1,
  [string]$TextB64 = "",
  [string]$Keys = "",
  [string]$KeysB64 = "",
  [ValidateSet("up", "down", "left", "right")]
  [string]$Direction = "down",
  [int]$Amount = 3,
  [ValidateSet("line", "page")]
  [string]$By = "line",
  [int]$IncludeText = 1,
  [string]$ImagePath = "",
  [string]$FilePath = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

$cs = @"
using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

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

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x01000;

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
        int originX = 0;
        int originY = 0;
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
                Rectangle vs = SystemInformation.VirtualScreen;
                originX = vs.Left;
                originY = vs.Top;
                int w = Math.Max(1, vs.Width > 0 ? vs.Width : GetSystemMetrics(SM_CXSCREEN));
                int h = Math.Max(1, vs.Height > 0 ? vs.Height : GetSystemMetrics(SM_CYSCREEN));
                raw = new Bitmap(w, h, PixelFormat.Format32bppArgb);
                try
                {
                    using (Graphics g = Graphics.FromImage(raw))
                    {
                        g.CopyFromScreen(originX, originY, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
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

            return new int[] { outW, outH, origW, origH, originX, originY };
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

    public static int[] Drag(int pid, long windowId, double fromX, double fromY, double toX, double toY, string button, int durationMs, int steps)
    {
        EnableDpiAwareness();
        int sx0 = (int)Math.Round(fromX);
        int sy0 = (int)Math.Round(fromY);
        int sx1 = (int)Math.Round(toX);
        int sy1 = (int)Math.Round(toY);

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
            sx0 = rect.Left + (int)Math.Round(fromX);
            sy0 = rect.Top + (int)Math.Round(fromY);
            sx1 = rect.Left + (int)Math.Round(toX);
            sy1 = rect.Top + (int)Math.Round(toY);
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

        int nSteps = Math.Max(1, Math.Min(200, steps));
        int totalMs = Math.Max(0, Math.Min(10000, durationMs));
        int sleepPerStep = Math.Max(1, totalMs / nSteps);

        SetCursorPos(sx0, sy0);
        Thread.Sleep(25);
        mouse_event(downFlag, 0, 0, 0, UIntPtr.Zero);
        try
        {
            Thread.Sleep(20);
            for (int i = 1; i <= nSteps; i++)
            {
                double t = (double)i / (double)nSteps;
                int cx = (int)Math.Round(sx0 + (sx1 - sx0) * t);
                int cy = (int)Math.Round(sy0 + (sy1 - sy0) * t);
                SetCursorPos(cx, cy);
                Thread.Sleep(sleepPerStep);
            }
        }
        finally
        {
            mouse_event(upFlag, 0, 0, 0, UIntPtr.Zero);
        }
        return new int[] { sx0, sy0, sx1, sy1 };
    }

    private static INPUT MakeKeyInput(ushort vk, ushort scan, uint flags)
    {
        INPUT inp = new INPUT();
        inp.type = INPUT_KEYBOARD;
        inp.u.ki = new KEYBDINPUT
        {
            wVk = vk,
            wScan = scan,
            dwFlags = flags,
            time = 0,
            dwExtraInfo = UIntPtr.Zero
        };
        return inp;
    }

    public static int TypeText(int pid, long windowId, bool hasPoint, double x, double y, string text)
    {
        if (hasPoint)
        {
            Click(pid, windowId, x, y, "left", 1);
            Thread.Sleep(40);
        }
        else if (pid > 0 || windowId > 0)
        {
            BringToFront(pid, windowId);
            Thread.Sleep(60);
        }

        string norm = (text ?? "").Replace("\r\n", "\n").Replace("\r", "\n");
        if (norm.Length == 0) return 0;

        List<INPUT> batch = new List<INPUT>(norm.Length * 2);
        foreach (char ch in norm)
        {
            if (ch == '\n')
            {
                batch.Add(MakeKeyInput(0x0D, 0, 0));
                batch.Add(MakeKeyInput(0x0D, 0, KEYEVENTF_KEYUP));
            }
            else if (ch == '\t')
            {
                batch.Add(MakeKeyInput(0x09, 0, 0));
                batch.Add(MakeKeyInput(0x09, 0, KEYEVENTF_KEYUP));
            }
            else
            {
                batch.Add(MakeKeyInput(0, (ushort)ch, KEYEVENTF_UNICODE));
                batch.Add(MakeKeyInput(0, (ushort)ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
        }
        int cbSize = Marshal.SizeOf(typeof(INPUT));
        int offset = 0;
        const int chunk = 64;
        while (offset < batch.Count)
        {
            int take = Math.Min(chunk, batch.Count - offset);
            INPUT[] slice = batch.GetRange(offset, take).ToArray();
            uint sent = SendInput((uint)slice.Length, slice, cbSize);
            if (sent == 0 && slice.Length > 0)
            {
                throw new Exception("SendInput blocked by Windows UIPI or desktop lock (target window may be running elevated/Administrator).");
            }
            offset += take;
            if (offset < batch.Count) Thread.Sleep(10);
        }
        return norm.Length;
    }

    private static ushort MapVirtualKey(string raw, out bool isExtended)
    {
        isExtended = false;
        if (raw == " ") return 0x20;
        string k = (raw ?? "").Trim().ToLowerInvariant();
        if (k.Length == 1)
        {
            char c = k[0];
            if (c >= 'a' && c <= 'z') return (ushort)('A' + (c - 'a'));
            if (c >= '0' && c <= '9') return (ushort)c;
            switch (c)
            {
                case '-': return 0xBD;
                case '=': return 0xBB;
                case '[': return 0xDB;
                case ']': return 0xDD;
                case '\\': return 0xDC;
                case ';': return 0xBA;
                case '\'': return 0xDE;
                case ',': return 0xBC;
                case '.': return 0xBE;
                case '/': return 0xBF;
                case (char)96: return 0xC0;
            }
        }
        switch (k)
        {
            case "ctrl": case "control": case "lctrl": return 0x11;
            case "alt": case "menu": case "option": return 0x12;
            case "shift": case "lshift": return 0x10;
            case "win": case "meta": case "cmd": case "command": case "super": case "lwin": isExtended = true; return 0x5B;
            case "return": case "enter": return 0x0D;
            case "escape": case "esc": return 0x1B;
            case "tab": return 0x09;
            case "space": case "spacebar": return 0x20;
            case "backspace": case "back": return 0x08;
            case "delete": case "del": isExtended = true; return 0x2E;
            case "insert": case "ins": isExtended = true; return 0x2D;
            case "up": case "arrowup": isExtended = true; return 0x26;
            case "down": case "arrowdown": isExtended = true; return 0x28;
            case "left": case "arrowleft": isExtended = true; return 0x25;
            case "right": case "arrowright": isExtended = true; return 0x27;
            case "home": isExtended = true; return 0x24;
            case "end": isExtended = true; return 0x23;
            case "pageup": case "pgup": case "page_up": isExtended = true; return 0x21;
            case "pagedown": case "pgdn": case "page_down": isExtended = true; return 0x22;
            case "capslock": case "caps": return 0x14;
            case "printscreen": case "prtsc": return 0x2C;
        }
        if (k.StartsWith("f") && k.Length >= 2)
        {
            int fn;
            if (int.TryParse(k.Substring(1), out fn) && fn >= 1 && fn <= 24)
            {
                return (ushort)(0x6F + fn);
            }
        }
        throw new Exception("Unsupported key name for Win32 fallback: " + raw);
    }

    public static string[] SendHotkey(int pid, long windowId, string keysCsv)
    {
        string[] parts = (keysCsv ?? "").Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
        return SendHotkeyArray(pid, windowId, parts);
    }

    public static string[] SendHotkeyArray(int pid, long windowId, string[] parts)
    {
        if (pid > 0 || windowId > 0)
        {
            BringToFront(pid, windowId);
            Thread.Sleep(60);
        }
        if (parts == null || parts.Length == 0) throw new Exception("No keys provided for hotkey action");

        List<ushort> vks = new List<ushort>();
        List<bool> exts = new List<bool>();
        List<string> cleaned = new List<string>();
        foreach (string p in parts)
        {
            string t = (p == " ") ? "space" : (p ?? "").Trim();
            if (t.Length == 0) continue;
            bool ext;
            ushort vk = MapVirtualKey(t, out ext);
            vks.Add(vk);
            exts.Add(ext);
            cleaned.Add(t);
        }
        if (vks.Count == 0) throw new Exception("No keys provided for hotkey action");

        int cbSize = Marshal.SizeOf(typeof(INPUT));
        INPUT[] downs = new INPUT[vks.Count];
        for (int i = 0; i < vks.Count; i++)
        {
            downs[i] = MakeKeyInput(vks[i], 0, exts[i] ? KEYEVENTF_EXTENDEDKEY : 0);
        }
        INPUT[] ups = new INPUT[vks.Count];
        for (int i = 0; i < vks.Count; i++)
        {
            int rev = vks.Count - 1 - i;
            ups[i] = MakeKeyInput(vks[rev], 0, KEYEVENTF_KEYUP | (exts[rev] ? KEYEVENTF_EXTENDEDKEY : 0));
        }
        uint sentDown = 0;
        try
        {
            sentDown = SendInput((uint)downs.Length, downs, cbSize);
            if (sentDown == 0 && downs.Length > 0)
            {
                throw new Exception("SendInput blocked by Windows UIPI or desktop lock (target window may be running elevated/Administrator).");
            }
            Thread.Sleep(25);
        }
        finally
        {
            SendInput((uint)ups.Length, ups, cbSize);
        }
        return cleaned.ToArray();
    }

    public static int[] Scroll(int pid, long windowId, bool hasPoint, double x, double y, string direction, int amount, string by)
    {
        EnableDpiAwareness();
        int screenX = (int)Math.Round(x);
        int screenY = (int)Math.Round(y);
        bool moveCursor = hasPoint;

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
            if (GetWindowRect(hWnd, out rect))
            {
                if (hasPoint)
                {
                    screenX = rect.Left + (int)Math.Round(x);
                    screenY = rect.Top + (int)Math.Round(y);
                }
                else
                {
                    screenX = rect.Left + Math.Max(1, (rect.Right - rect.Left) / 2);
                    screenY = rect.Top + Math.Max(1, (rect.Bottom - rect.Top) / 2);
                    moveCursor = true;
                }
            }
        }

        if (moveCursor)
        {
            SetCursorPos(screenX, screenY);
            Thread.Sleep(25);
        }

        string dir = (direction ?? "down").Trim().ToLowerInvariant();
        int mult = string.Equals(by, "page", StringComparison.OrdinalIgnoreCase) ? 5 : 1;
        int steps = Math.Max(1, Math.Min(250, amount * mult));
        uint flag = (dir == "left" || dir == "right") ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL;
        int delta = (dir == "up" || dir == "right") ? 120 : -120;

        for (int i = 0; i < steps; i++)
        {
            mouse_event(flag, 0, 0, unchecked((uint)delta), UIntPtr.Zero);
            if (i + 1 < steps) Thread.Sleep(12);
        }

        return new int[] { screenX, screenY, steps };
    }

    private static T RunSta<T>(Func<T> fn)
    {
        if (Thread.CurrentThread.GetApartmentState() == ApartmentState.STA)
        {
            return fn();
        }
        T result = default(T);
        Exception captured = null;
        Thread t = new Thread(() =>
        {
            try { result = fn(); }
            catch (Exception ex) { captured = ex; }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
        if (captured != null) throw captured;
        return result;
    }

    public static Dictionary<string, object> ClipboardRead(bool includeText)
    {
        return RunSta(() =>
        {
            var res = new Dictionary<string, object>();
            bool hasText = Clipboard.ContainsText();
            bool hasImage = Clipboard.ContainsImage();
            bool hasFiles = Clipboard.ContainsFileDropList();
            res["has_text"] = hasText;
            res["has_image"] = hasImage;
            res["has_files"] = hasFiles;
            if (includeText && hasText)
            {
                res["text"] = Clipboard.GetText(TextDataFormat.UnicodeText);
            }
            if (hasFiles)
            {
                StringCollection sc = Clipboard.GetFileDropList();
                List<string> files = new List<string>();
                if (sc != null)
                {
                    foreach (string s in sc) files.Add(s);
                }
                res["files"] = files;
            }
            return res;
        });
    }

    public static string ClipboardWrite(string text, string imagePath, string filePath)
    {
        return RunSta(() =>
        {
            if (!string.IsNullOrEmpty(imagePath))
            {
                string full = Path.GetFullPath(imagePath);
                if (!File.Exists(full)) throw new FileNotFoundException("image_path not found", full);
                using (Image src = Image.FromFile(full))
                using (Bitmap copy = new Bitmap(src))
                {
                    Clipboard.SetImage(copy);
                }
                return "image";
            }
            if (!string.IsNullOrEmpty(filePath))
            {
                string full = Path.GetFullPath(filePath);
                if (!File.Exists(full) && !Directory.Exists(full)) throw new FileNotFoundException("file_path not found", full);
                StringCollection sc = new StringCollection();
                sc.Add(full);
                Clipboard.SetFileDropList(sc);
                return "file";
            }
            if (string.IsNullOrEmpty(text))
            {
                Clipboard.Clear();
                return "cleared";
            }
            Clipboard.SetText(text, TextDataFormat.UnicodeText);
            return "text";
        });
    }
}
"@

Add-Type -TypeDefinition $cs -ReferencedAssemblies @("System.Drawing", "System.Windows.Forms")

function Invoke-DesktopAction {
  param(
    [string]$Act,
    [string]$AppArg = "",
    [int]$PidArg = 0,
    [long]$WinIdArg = 0,
    [int]$OnScreenArg = 1,
    [string]$OutPathArg = "",
    [int]$MaxDimArg = 0,
    [double]$XArg = 0,
    [double]$YArg = 0,
    [double]$ToXArg = 0,
    [double]$ToYArg = 0,
    [int]$DurArg = 500,
    [int]$StepsArg = 20,
    [int]$HasPtArg = 0,
    [string]$BtnArg = "left",
    [int]$CntArg = 1,
    [string]$TxtB64Arg = "",
    [string]$KeysArg = "",
    [string]$KeysB64Arg = "",
    [string]$DirArg = "down",
    [int]$AmtArg = 3,
    [string]$ByArg = "line",
    [int]$IncTxtArg = 1,
    [string]$ImgPathArg = "",
    [string]$FilePathArg = ""
  )

  switch ($Act) {
    "list-windows" {
      $wins = [HubWin32Desktop]::ListWindows($AppArg, $PidArg, ($OnScreenArg -ne 0))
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
      return $payload
    }
    "capture" {
      if (-not $OutPathArg) { throw "Missing -OutPath for capture action" }
      $fullOut = [System.IO.Path]::GetFullPath($OutPathArg)
      $parentDir = [System.IO.Path]::GetDirectoryName($fullOut)
      if ($parentDir -and -not (Test-Path $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
      }
      $dims = [HubWin32Desktop]::CaptureToPng($PidArg, $WinIdArg, $fullOut, $MaxDimArg)
      $sx = if ($dims[0] -gt 0) { [Math]::Round([double]$dims[2] / [double]$dims[0], 4) } else { 1.0 }
      $sy = if ($dims[1] -gt 0) { [Math]::Round([double]$dims[3] / [double]$dims[1], 4) } else { 1.0 }
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        outPath = $fullOut
        width = $dims[0]
        height = $dims[1]
        originalWidth = $dims[2]
        originalHeight = $dims[3]
        originX = $dims[4]
        originY = $dims[5]
        scaleX = $sx
        scaleY = $sy
      }
    }
    "bring-to-front" {
      $hwnd = [HubWin32Desktop]::BringToFront($PidArg, $WinIdArg)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        pid = $PidArg
        window_id = $hwnd
      }
    }
    "click" {
      $pos = [HubWin32Desktop]::Click($PidArg, $WinIdArg, $XArg, $YArg, $BtnArg, $CntArg)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        screenX = $pos[0]
        screenY = $pos[1]
        button = $BtnArg
        count = $CntArg
      }
    }
    "drag" {
      $pos = [HubWin32Desktop]::Drag($PidArg, $WinIdArg, $XArg, $YArg, $ToXArg, $ToYArg, $BtnArg, $DurArg, $StepsArg)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        fromScreenX = $pos[0]
        fromScreenY = $pos[1]
        toScreenX = $pos[2]
        toScreenY = $pos[3]
        button = $BtnArg
        durationMs = $DurArg
        steps = $StepsArg
      }
    }
    "type-text" {
      $decodedText = ""
      if ($TxtB64Arg) {
        $decodedText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($TxtB64Arg))
      }
      $charsTyped = [HubWin32Desktop]::TypeText($PidArg, $WinIdArg, ($HasPtArg -ne 0), $XArg, $YArg, $decodedText)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        charsTyped = $charsTyped
      }
    }
    "hotkey" {
      $sentKeys = $null
      if ($KeysB64Arg) {
        $decodedJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($KeysB64Arg))
        $parsedKeys = @($decodedJson | ConvertFrom-Json)
        $strKeys = New-Object string[] $parsedKeys.Count
        for ($i = 0; $i -lt $parsedKeys.Count; $i++) {
          $strKeys[$i] = [string]$parsedKeys[$i]
        }
        $sentKeys = [HubWin32Desktop]::SendHotkeyArray($PidArg, $WinIdArg, $strKeys)
      } else {
        $sentKeys = [HubWin32Desktop]::SendHotkey($PidArg, $WinIdArg, $KeysArg)
      }
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        keys = $sentKeys
      }
    }
    "scroll" {
      $res = [HubWin32Desktop]::Scroll($PidArg, $WinIdArg, ($HasPtArg -ne 0), $XArg, $YArg, $DirArg, $AmtArg, $ByArg)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        direction = $DirArg
        amount = $AmtArg
        by = $ByArg
        steps = $res[2]
        screenX = $res[0]
        screenY = $res[1]
      }
    }
    "clipboard-read" {
      $clip = [HubWin32Desktop]::ClipboardRead($IncTxtArg -ne 0)
      $payload = [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        has_text = $clip["has_text"]
        has_image = $clip["has_image"]
        has_files = $clip["has_files"]
      }
      if ($clip.ContainsKey("text")) { $payload["text"] = $clip["text"] }
      if ($clip.ContainsKey("files")) { $payload["files"] = $clip["files"] }
      return $payload
    }
    "clipboard-write" {
      $decodedText = ""
      if ($TxtB64Arg) {
        $decodedText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($TxtB64Arg))
      }
      $kind = [HubWin32Desktop]::ClipboardWrite($decodedText, $ImgPathArg, $FilePathArg)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        written = $kind
        textLength = $decodedText.Length
      }
    }
    default {
      throw "Unsupported win32-desktop action: $Act"
    }
  }
}

if ($Action -eq "worker") {
  [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
  ([ordered]@{ ready = $true; backend = "win32-native-fallback"; pid = $PID } | ConvertTo-Json -Compress)
  [Console]::Out.Flush()
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $reqId = $null
    try {
      $req = $line | ConvertFrom-Json
      $reqId = $req.id
      $reqAct = [string]$req.Action
      if ($reqAct -eq "ping") {
        ([ordered]@{ id = $reqId; ok = $true; result = [ordered]@{ pong = $true } } | ConvertTo-Json -Depth 4 -Compress)
        [Console]::Out.Flush()
        continue
      }
      if ($reqAct -eq "quit") {
        ([ordered]@{ id = $reqId; ok = $true; result = [ordered]@{ bye = $true } } | ConvertTo-Json -Depth 4 -Compress)
        [Console]::Out.Flush()
        break
      }
      $invokeParams = @{ Act = $reqAct }
      if ($null -ne $req.App) { $invokeParams.AppArg = [string]$req.App }
      if ($null -ne $req.TargetPid) { $invokeParams.PidArg = [int]$req.TargetPid }
      if ($null -ne $req.WindowId) { $invokeParams.WinIdArg = [long]$req.WindowId }
      if ($null -ne $req.OnScreenOnly) { $invokeParams.OnScreenArg = [int]$req.OnScreenOnly }
      if ($null -ne $req.OutPath) { $invokeParams.OutPathArg = [string]$req.OutPath }
      if ($null -ne $req.MaxDimension) { $invokeParams.MaxDimArg = [int]$req.MaxDimension }
      if ($null -ne $req.X) { $invokeParams.XArg = [double]$req.X }
      if ($null -ne $req.Y) { $invokeParams.YArg = [double]$req.Y }
      if ($null -ne $req.ToX) { $invokeParams.ToXArg = [double]$req.ToX }
      if ($null -ne $req.ToY) { $invokeParams.ToYArg = [double]$req.ToY }
      if ($null -ne $req.DurationMs) { $invokeParams.DurArg = [int]$req.DurationMs }
      if ($null -ne $req.Steps) { $invokeParams.StepsArg = [int]$req.Steps }
      if ($null -ne $req.HasPoint) { $invokeParams.HasPtArg = [int]$req.HasPoint }
      if ($null -ne $req.Button) { $invokeParams.BtnArg = [string]$req.Button }
      if ($null -ne $req.Count) { $invokeParams.CntArg = [int]$req.Count }
      if ($null -ne $req.TextB64) { $invokeParams.TxtB64Arg = [string]$req.TextB64 }
      if ($null -ne $req.Keys) { $invokeParams.KeysArg = [string]$req.Keys }
      if ($null -ne $req.KeysB64) { $invokeParams.KeysB64Arg = [string]$req.KeysB64 }
      if ($null -ne $req.Direction) { $invokeParams.DirArg = [string]$req.Direction }
      if ($null -ne $req.Amount) { $invokeParams.AmtArg = [int]$req.Amount }
      if ($null -ne $req.By) { $invokeParams.ByArg = [string]$req.By }
      if ($null -ne $req.IncludeText) { $invokeParams.IncTxtArg = [int]$req.IncludeText }
      if ($null -ne $req.ImagePath) { $invokeParams.ImgPathArg = [string]$req.ImagePath }
      if ($null -ne $req.FilePath) { $invokeParams.FilePathArg = [string]$req.FilePath }
      $rawRes = @(Invoke-DesktopAction @invokeParams)
      $res = if ($rawRes.Count -gt 0) { $rawRes[-1] } else { $null }
      ([ordered]@{ id = $reqId; ok = $true; result = $res } | ConvertTo-Json -Depth 6 -Compress)
    } catch {
      ([ordered]@{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Depth 4 -Compress)
    }
    [Console]::Out.Flush()
  }
  exit 0
}

$singleRaw = @(Invoke-DesktopAction `
  -Act $Action `
  -AppArg $App `
  -PidArg $TargetPid `
  -WinIdArg $WindowId `
  -OnScreenArg $OnScreenOnly `
  -OutPathArg $OutPath `
  -MaxDimArg $MaxDimension `
  -XArg $X `
  -YArg $Y `
  -ToXArg $ToX `
  -ToYArg $ToY `
  -DurArg $DurationMs `
  -StepsArg $Steps `
  -HasPtArg $HasPoint `
  -BtnArg $Button `
  -CntArg $Count `
  -TxtB64Arg $TextB64 `
  -KeysArg $Keys `
  -KeysB64Arg $KeysB64 `
  -DirArg $Direction `
  -AmtArg $Amount `
  -ByArg $By `
  -IncTxtArg $IncludeText `
  -ImgPathArg $ImagePath `
  -FilePathArg $FilePath)
$singleResult = if ($singleRaw.Count -gt 0) { $singleRaw[-1] } else { $null }
$singleResult | ConvertTo-Json -Depth 5 -Compress
