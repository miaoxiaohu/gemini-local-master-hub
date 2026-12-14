using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace GeminiHubTrayApp
{
    internal static class NativeMethods
    {
        public const uint MsgFilterAllow = 1;
        public const uint WmTrayRefresh = 0x8000 + 0x51; // WM_APP + 0x51

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyIcon(IntPtr hIcon);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern uint RegisterWindowMessage(string lpString);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool ChangeWindowMessageFilterEx(IntPtr hWnd, uint message, uint action, IntPtr changeFilterStruct);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    }

    // 用于接收 shell 的 TaskbarCreated 广播并让其它实例唤醒托盘刷新。
    // 托盘以管理员权限运行时，explorer 发出的低完整性广播会被 UIPI 拦截，
    // 所以必须对窗口显式放行这些消息，否则任务栏重建后 .NET NotifyIcon 的
    // 内置重注册逻辑收不到通知，图标会永久消失。
    internal sealed class TrayMessageWindow : NativeWindow
    {
        public const string WindowCaption = "GeminiLocalMasterHubTrayMessageWindow";

        private readonly uint _taskbarCreatedMessage;
        private readonly Action _onRefreshRequested;

        public TrayMessageWindow(Action onRefreshRequested)
        {
            _onRefreshRequested = onRefreshRequested;
            _taskbarCreatedMessage = NativeMethods.RegisterWindowMessage("TaskbarCreated");

            CreateParams cp = new CreateParams();
            cp.Caption = WindowCaption;
            cp.X = 0;
            cp.Y = 0;
            cp.Width = 0;
            cp.Height = 0;
            CreateHandle(cp);

            NativeMethods.ChangeWindowMessageFilterEx(Handle, _taskbarCreatedMessage, NativeMethods.MsgFilterAllow, IntPtr.Zero);
            NativeMethods.ChangeWindowMessageFilterEx(Handle, NativeMethods.WmTrayRefresh, NativeMethods.MsgFilterAllow, IntPtr.Zero);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == (int)_taskbarCreatedMessage || m.Msg == (int)NativeMethods.WmTrayRefresh)
            {
                if (_onRefreshRequested != null)
                {
                    try { _onRefreshRequested(); } catch { }
                }
                return;
            }
            base.WndProc(ref m);
        }

        public void Close()
        {
            if (Handle != IntPtr.Zero)
            {
                DestroyHandle();
            }
        }
    }

    internal sealed class TimeoutWebClient : WebClient
    {
        private readonly int _timeoutMs;

        public TimeoutWebClient(int timeoutMs)
        {
            _timeoutMs = timeoutMs;
            Encoding = Encoding.UTF8;
        }

        protected override WebRequest GetWebRequest(Uri address)
        {
            WebRequest req = base.GetWebRequest(address);
            if (req != null)
            {
                req.Timeout = _timeoutMs;
            }
            return req;
        }
    }

    internal sealed class HubTrayContext : ApplicationContext
    {
        private const int DefaultMcpPort = 28790;
        private const string TaskName = "GeminiLocalMasterHub";
        private const string TrayTaskName = "GeminiLocalMasterHubTray";
        private static readonly string[] AutostartTasks = new string[] { TrayTaskName, TaskName };

        private readonly string _hubDir;
        private readonly string _projectRoot;
        private readonly string _logFile;
        private readonly string _daemonCmd;
        private readonly int _mcpPort;
        private readonly int _adminPort;
        private readonly string _adminUrl;
        private readonly string _healthUrl;

        private readonly Icon _iconRunning;
        private readonly Icon _iconStopped;
        private readonly ContextMenuStrip _menu;
        private readonly ToolStripMenuItem _itemStatus;
        private readonly ToolStripMenuItem _itemStart;
        private readonly ToolStripMenuItem _itemStop;
        private readonly ToolStripMenuItem _itemRestart;
        private readonly NotifyIcon _notifyIcon;
        private readonly System.Windows.Forms.Timer _timer;
        private readonly TrayMessageWindow _messageWindow;
        private readonly ToolStripMenuItem _itemAutostart;

        private readonly bool _enableBootTrayRefresh;
        private IntPtr _taskbarWindowHandle = IntPtr.Zero;
        private int _startupRefreshTicks = 0;
        private bool _autostartAvailable = false;
        private bool _autostartEnabled = false;
        private bool _isBusy = false;
        private bool _disposed = false;

        internal static void LoadPortsFromConfig(string hubDir, out int mcpPort, out int adminPort)
        {
            mcpPort = DefaultMcpPort;
            adminPort = DefaultMcpPort + 1;
            try
            {
                string cfgPath = Path.Combine(hubDir, "config.json");
                if (!File.Exists(cfgPath)) return;
                string raw = File.ReadAllText(cfgPath, Encoding.UTF8);
                Match pm = Regex.Match(raw, "\"port\"\\s*:\\s*(\\d{1,5})");
                if (pm.Success)
                {
                    int p;
                    if (int.TryParse(pm.Groups[1].Value, out p) && p >= 1 && p <= 65535)
                    {
                        mcpPort = p;
                        adminPort = (p < 65535) ? (p + 1) : p;
                    }
                }
                Match am = Regex.Match(raw, "\"adminPort\"\\s*:\\s*(\\d{1,5})");
                if (am.Success)
                {
                    int ap;
                    if (int.TryParse(am.Groups[1].Value, out ap) && ap >= 1 && ap <= 65535)
                    {
                        adminPort = ap;
                    }
                }
            }
            catch { }
        }

        public HubTrayContext()
        {
            _hubDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            DirectoryInfo parentInfo = Directory.GetParent(_hubDir);
            _projectRoot = parentInfo != null ? parentInfo.FullName : _hubDir;
            _logFile = Path.Combine(_hubDir, "hub-daemon.log");
            _daemonCmd = Path.Combine(_hubDir, "start-hub-daemon.cmd");
            LoadPortsFromConfig(_hubDir, out _mcpPort, out _adminPort);
            _adminUrl = string.Format("http://127.0.0.1:{0}", _adminPort);
            _healthUrl = string.Format("http://127.0.0.1:{0}/health", _mcpPort);
            int uptimeTicks = Environment.TickCount;
            _enableBootTrayRefresh = (uptimeTicks >= 0 && uptimeTicks < 180000);

            string icoPath = Path.Combine(_projectRoot, "assets", "favicon.ico");
            string pngPath = Path.Combine(_projectRoot, "assets", "app-icon.png");

            _iconRunning = CreateStatusBadgeIcon(icoPath, pngPath, Color.FromArgb(34, 197, 94));
            _iconStopped = CreateStatusBadgeIcon(icoPath, pngPath, Color.FromArgb(239, 68, 68));

            _menu = new ContextMenuStrip();
            _menu.ShowItemToolTips = true;
            _itemStatus = new ToolStripMenuItem("状态: 检测中...");
            _itemStatus.Enabled = false;
            _menu.Items.Add(_itemStatus);
            _menu.Items.Add(new ToolStripSeparator());

            _itemStart = new ToolStripMenuItem("启动服务");
            _itemStart.Click += delegate { StartHub(); };
            _menu.Items.Add(_itemStart);

            _itemStop = new ToolStripMenuItem("停止服务");
            _itemStop.Click += delegate { StopHub(); };
            _menu.Items.Add(_itemStop);

            _itemRestart = new ToolStripMenuItem("重启服务");
            _itemRestart.Click += delegate { RestartHub(); };
            _menu.Items.Add(_itemRestart);

            _menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem itemOpenAdmin = new ToolStripMenuItem(string.Format("打开管理面板 (:{0})", _adminPort));
            itemOpenAdmin.Click += delegate { OpenAdminConsole(); };
            _menu.Items.Add(itemOpenAdmin);

            ToolStripMenuItem itemDetails = new ToolStripMenuItem("查看详细状态");
            itemDetails.Click += delegate { ShowDetailedStatus(); };
            _menu.Items.Add(itemDetails);

            ToolStripMenuItem itemLog = new ToolStripMenuItem("查看运行日志");
            itemLog.Click += delegate { OpenLogFile(); };
            _menu.Items.Add(itemLog);

            ToolStripMenuItem itemRefresh = new ToolStripMenuItem("重新显示托盘图标");
            itemRefresh.Click += delegate
            {
                RefreshTrayIcon();
                _notifyIcon.ShowBalloonTip(2000, "Gemini Local Master Hub", "托盘图标已重新注册", ToolTipIcon.Info);
            };
            _menu.Items.Add(itemRefresh);

            _itemAutostart = new ToolStripMenuItem("开机启动");
            _itemAutostart.Click += delegate { ToggleAutostart(); };
            _menu.Items.Add(_itemAutostart);

            _menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem itemExit = new ToolStripMenuItem("退出托盘图标 (不影响后台服务)");
            itemExit.Click += delegate { ExitTray(); };
            _menu.Items.Add(itemExit);

            _menu.Opening += delegate { RefreshAutostartState(); };

            _notifyIcon = new NotifyIcon();
            _notifyIcon.Icon = _iconStopped;
            _notifyIcon.Text = "Gemini Hub: 初始化中...";
            _notifyIcon.ContextMenuStrip = _menu;
            _notifyIcon.Visible = true;

            _notifyIcon.MouseClick += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                {
                    UpdateTrayState();
                    MethodInfo mi = typeof(NotifyIcon).GetMethod("ShowContextMenu", BindingFlags.Instance | BindingFlags.NonPublic);
                    if (mi != null)
                    {
                        mi.Invoke(_notifyIcon, null);
                    }
                }
            };

            _notifyIcon.DoubleClick += delegate { OpenAdminConsole(); };

            _messageWindow = new TrayMessageWindow(RefreshTrayIcon);
            _taskbarWindowHandle = NativeMethods.FindWindow("Shell_TrayWnd", null);

            SystemEvents.SessionSwitch += OnSystemSessionSwitch;
            SystemEvents.DisplaySettingsChanged += OnDisplaySettingsChanged;

            _timer = new System.Windows.Forms.Timer();
            _timer.Interval = 3000;
            _timer.Tick += delegate
            {
                if (!_isBusy)
                {
                    CheckShellTrayWindow();
                    UpdateTrayState();
                    // 仅在系统刚开机登录的 3 分钟窗口内做短暂延迟重注册，避免常规启动时打断气泡提示。
                    if (_enableBootTrayRefresh && _startupRefreshTicks < 2)
                    {
                        _startupRefreshTicks++;
                        RefreshTrayIcon();
                    }
                }
            };
            _timer.Start();

            RefreshAutostartState();
            UpdateTrayState();
            _notifyIcon.ShowBalloonTip(2500, "Gemini Local Master Hub", "托盘已就绪，左键/右键点击图标可开关服务", ToolTipIcon.Info);
        }

        private static Icon CreateStatusBadgeIcon(string icoPath, string pngPath, Color badgeColor)
        {
            using (Bitmap bmp = new Bitmap(64, 64, PixelFormat.Format32bppArgb))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.HighQuality;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.Clear(Color.Transparent);

                bool drewBase = false;
                if (!string.IsNullOrEmpty(pngPath) && File.Exists(pngPath))
                {
                    try
                    {
                        using (Image baseImg = Image.FromFile(pngPath))
                        {
                            g.DrawImage(baseImg, 0, 0, 64, 64);
                            drewBase = true;
                        }
                    }
                    catch
                    {
                        drewBase = false;
                    }
                }
                if (!drewBase && !string.IsNullOrEmpty(icoPath) && File.Exists(icoPath))
                {
                    try
                    {
                        using (Icon baseIcon = new Icon(icoPath, 64, 64))
                        {
                            g.DrawIcon(baseIcon, new Rectangle(0, 0, 64, 64));
                            drewBase = true;
                        }
                    }
                    catch
                    {
                        drewBase = false;
                    }
                }
                if (!drewBase)
                {
                    g.DrawIcon(SystemIcons.Application, new Rectangle(0, 0, 64, 64));
                }

                using (SolidBrush borderBrush = new SolidBrush(Color.FromArgb(245, 255, 255, 255)))
                using (SolidBrush dotBrush = new SolidBrush(badgeColor))
                {
                    g.FillEllipse(borderBrush, 41, 41, 21, 21);
                    g.FillEllipse(dotBrush, 44, 44, 15, 15);
                }

                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    using (Icon tmp = Icon.FromHandle(hIcon))
                    {
                        return (Icon)tmp.Clone();
                    }
                }
                finally
                {
                    NativeMethods.DestroyIcon(hIcon);
                }
            }
        }

        private static bool TestLocalPort(int port, int timeoutMs)
        {
            TcpClient client = null;
            try
            {
                client = new TcpClient();
                IAsyncResult ar = client.BeginConnect("127.0.0.1", port, null, null);
                bool ok;
                try
                {
                    ok = ar.AsyncWaitHandle.WaitOne(timeoutMs, false);
                }
                finally
                {
                    try { ar.AsyncWaitHandle.Close(); } catch { }
                }
                if (!ok)
                {
                    return false;
                }
                client.EndConnect(ar);
                return true;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (client != null)
                {
                    try { client.Close(); } catch { }
                }
            }
        }

        private static string FormatTrayText(string text)
        {
            if (text.Length <= 63)
            {
                return text;
            }
            return text.Substring(0, 60) + "...";
        }

        private static void WaitPump(int ms)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < ms)
            {
                Application.DoEvents();
                Thread.Sleep(80);
            }
        }

        private void UpdateTrayState()
        {
            bool mcpOpen = TestLocalPort(_mcpPort, 150);
            bool adminOpen = TestLocalPort(_adminPort, 150);
            bool running = mcpOpen || adminOpen;

            if (running)
            {
                _notifyIcon.Icon = _iconRunning;
                _notifyIcon.Text = FormatTrayText(string.Format("Gemini Hub: 运行中 (:{0} / :{1})", _mcpPort, _adminPort));
                _itemStatus.Text = string.Format("状态: 运行中 (:{0} / :{1})", _mcpPort, _adminPort);
                _itemStart.Enabled = false;
                _itemStop.Enabled = !_isBusy;
                _itemRestart.Enabled = !_isBusy;
            }
            else
            {
                _notifyIcon.Icon = _iconStopped;
                _notifyIcon.Text = FormatTrayText("Gemini Hub: 已停止");
                _itemStatus.Text = "状态: 已停止";
                _itemStart.Enabled = !_isBusy;
                _itemStop.Enabled = false;
                _itemRestart.Enabled = !_isBusy;
            }
        }

        private void RefreshTrayIcon()
        {
            if (_disposed) return;
            try
            {
                // Visible 先置 false 再置 true 会重新调用 Shell_NotifyIcon(NIM_ADD)，
                // 这是托盘图标丢失后唯一可靠的恢复方式。
                _notifyIcon.Visible = false;
                _notifyIcon.Visible = true;
                UpdateTrayState();
            }
            catch { }
        }

        private void CheckShellTrayWindow()
        {
            IntPtr current = NativeMethods.FindWindow("Shell_TrayWnd", null);
            if (current == IntPtr.Zero) return;
            if (_taskbarWindowHandle == IntPtr.Zero)
            {
                _taskbarWindowHandle = current;
                return;
            }
            if (current != _taskbarWindowHandle)
            {
                // 任务栏被重建（explorer 重启、RDP 重连、DPI 变化等），重新注册图标
                _taskbarWindowHandle = current;
                RefreshTrayIcon();
            }
        }

        private void RequestTrayIconRefresh()
        {
            if (_disposed || _messageWindow == null || _messageWindow.Handle == IntPtr.Zero) return;
            // SystemEvents 回调在其它线程，转到 UI 线程执行
            NativeMethods.PostMessage(_messageWindow.Handle, NativeMethods.WmTrayRefresh, IntPtr.Zero, IntPtr.Zero);
        }

        private void OnSystemSessionSwitch(object sender, SessionSwitchEventArgs e)
        {
            RequestTrayIconRefresh();
        }

        private void OnDisplaySettingsChanged(object sender, EventArgs e)
        {
            RequestTrayIconRefresh();
        }

        private static object ConnectTaskService()
        {
            Type serviceType = Type.GetTypeFromProgID("Schedule.Service");
            if (serviceType == null)
            {
                throw new InvalidOperationException("任务计划服务不可用");
            }
            object service = Activator.CreateInstance(serviceType);
            serviceType.InvokeMember("Connect", BindingFlags.InvokeMethod, null, service, new object[0], null);
            return service;
        }

        private static void ReleaseComObject(object obj)
        {
            if (obj != null && Marshal.IsComObject(obj))
            {
                try { Marshal.FinalReleaseComObject(obj); } catch { }
            }
        }

        private static bool? GetTaskEnabled(object service, string name)
        {
            object folder = null;
            object task = null;
            try
            {
                folder = service.GetType().InvokeMember(
                    "GetFolder", BindingFlags.InvokeMethod, null, service, new object[] { "\\" }, null);
                task = folder.GetType().InvokeMember(
                    "GetTask", BindingFlags.InvokeMethod, null, folder, new object[] { name }, null);
                object enabled = task.GetType().InvokeMember("Enabled", BindingFlags.GetProperty, null, task, null, null);
                return Convert.ToBoolean(enabled);
            }
            catch
            {
                return null;
            }
            finally
            {
                ReleaseComObject(task);
                ReleaseComObject(folder);
            }
        }

        private static void SetTaskEnabled(object service, string name, bool enabled)
        {
            object folder = null;
            object task = null;
            try
            {
                folder = service.GetType().InvokeMember(
                    "GetFolder", BindingFlags.InvokeMethod, null, service, new object[] { "\\" }, null);
                task = folder.GetType().InvokeMember(
                    "GetTask", BindingFlags.InvokeMethod, null, folder, new object[] { name }, null);
                task.GetType().InvokeMember("Enabled", BindingFlags.SetProperty, null, task, new object[] { enabled }, null);
            }
            finally
            {
                ReleaseComObject(task);
                ReleaseComObject(folder);
            }
        }

        private void RefreshAutostartState()
        {
            bool any = false;
            bool allEnabled = true;
            object service = null;
            try
            {
                service = ConnectTaskService();
                foreach (string name in AutostartTasks)
                {
                    bool? enabled = GetTaskEnabled(service, name);
                    if (enabled.HasValue)
                    {
                        any = true;
                        if (!enabled.Value) allEnabled = false;
                    }
                }
            }
            catch
            {
                any = false;
            }
            finally
            {
                ReleaseComObject(service);
            }

            _autostartAvailable = any;
            _autostartEnabled = any && allEnabled;
            _itemAutostart.Checked = _autostartEnabled;
            _itemAutostart.Enabled = any;
            if (!any)
            {
                _itemAutostart.ToolTipText = "未找到 Gemini Local Master Hub 计划任务，无法设置开机启动";
            }
            else if (_autostartEnabled)
            {
                _itemAutostart.ToolTipText = "登录 Windows 时自动运行托盘和后台服务（点击关闭）";
            }
            else
            {
                _itemAutostart.ToolTipText = "登录 Windows 时不自动运行（点击开启）";
            }
        }

        private void ToggleAutostart()
        {
            if (!_autostartAvailable)
            {
                MessageBox.Show(
                    "未找到 Gemini Local Master Hub 计划任务，无法设置开机启动。",
                    "Gemini Local Master Hub",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
                return;
            }

            bool target = !_autostartEnabled;
            object service = null;
            try
            {
                service = ConnectTaskService();
                int changed = 0;
                foreach (string name in AutostartTasks)
                {
                    if (GetTaskEnabled(service, name).HasValue)
                    {
                        SetTaskEnabled(service, name, target);
                        changed++;
                    }
                }
                if (changed == 0)
                {
                    throw new InvalidOperationException("未找到 Gemini Local Master Hub 计划任务");
                }

                RefreshAutostartState();
                _notifyIcon.ShowBalloonTip(
                    2500,
                    "Gemini Local Master Hub",
                    target
                        ? "已开启开机启动：登录 Windows 后会自动运行托盘和后台服务"
                        : "已关闭开机启动：登录 Windows 后不再自动运行，可随时手动启动",
                    ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                RefreshAutostartState();
                MessageBox.Show(
                    "设置开机启动失败（需要管理员权限）：" + ex.Message,
                    "Gemini Local Master Hub",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
            }
            finally
            {
                ReleaseComObject(service);
            }
        }

        private void StartHub()
        {
            if (_isBusy) return;
            if (TestLocalPort(_mcpPort, 150))
            {
                UpdateTrayState();
                _notifyIcon.ShowBalloonTip(2000, "Gemini Local Master Hub", string.Format("服务已在运行中 (:{0} / :{1})", _mcpPort, _adminPort), ToolTipIcon.Info);
                return;
            }
            _isBusy = true;
            try
            {
                _itemStart.Enabled = false;
                _itemStop.Enabled = false;
                _itemRestart.Enabled = false;
                _notifyIcon.Text = FormatTrayText("Gemini Hub: 正在启动...");

                string runAllJs = Path.Combine(_hubDir, "run-all.mjs");
                ProcessStartInfo psi = new ProcessStartInfo();
                if (File.Exists(_daemonCmd))
                {
                    psi.FileName = @"C:\Windows\System32\cmd.exe";
                    psi.Arguments = string.Format("/c \"\"{0}\"\"", _daemonCmd);
                }
                else if (File.Exists(runAllJs))
                {
                    psi.FileName = "node.exe";
                    psi.Arguments = string.Format("\"{0}\"", runAllJs);
                }
                else
                {
                    MessageBox.Show("未找到启动脚本 start-hub-daemon.cmd 或 run-all.mjs。", "Gemini Local Master Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
                psi.WorkingDirectory = _hubDir;
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                using (Process p = Process.Start(psi)) { }

                DateTime deadline = DateTime.UtcNow.AddSeconds(8);
                while (DateTime.UtcNow < deadline)
                {
                    if (TestLocalPort(_mcpPort, 150))
                    {
                        break;
                    }
                    WaitPump(200);
                }

                UpdateTrayState();
                if (TestLocalPort(_mcpPort, 150) || TestLocalPort(_adminPort, 150))
                {
                    _notifyIcon.ShowBalloonTip(2500, "Gemini Local Master Hub", string.Format("服务已启动 (:{0} / :{1})", _mcpPort, _adminPort), ToolTipIcon.Info);
                }
                else
                {
                    _notifyIcon.ShowBalloonTip(3500, "Gemini Local Master Hub", "启动未就绪，请查看运行日志", ToolTipIcon.Warning);
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("启动失败: " + ex.Message, "Gemini Local Master Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                _isBusy = false;
                UpdateTrayState();
            }
        }

        private void StopHub()
        {
            if (_isBusy) return;
            _isBusy = true;
            try
            {
                _itemStart.Enabled = false;
                _itemStop.Enabled = false;
                _itemRestart.Enabled = false;
                _notifyIcon.Text = FormatTrayText("Gemini Hub: 正在停止...");

                try
                {
                    ProcessStartInfo schPsi = new ProcessStartInfo();
                    schPsi.FileName = @"C:\Windows\System32\schtasks.exe";
                    schPsi.Arguments = "/End /TN " + TaskName;
                    schPsi.CreateNoWindow = true;
                    schPsi.UseShellExecute = false;
                    schPsi.WindowStyle = ProcessWindowStyle.Hidden;
                    using (Process schProc = Process.Start(schPsi))
                    {
                        if (schProc != null) schProc.WaitForExit(2000);
                    }
                }
                catch { }

                string escapedHubDir = _hubDir.Replace("'", "''");
                string psScript =
                    "$pids = New-Object System.Collections.Generic.HashSet[int]; " +
                    string.Format("Get-NetTCPConnection -LocalPort {0},{1} -State Listen -ErrorAction SilentlyContinue | ForEach-Object {{ if ($_.OwningProcess -gt 0) {{ [void]$pids.Add([int]$_.OwningProcess) }} }}; ", _mcpPort, _adminPort) +
                    string.Format("$hubDir = '{0}'; ", escapedHubDir) +
                    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and (($_.CommandLine -like ('*' + $hubDir + '*run-all.mjs*') -or $_.CommandLine -like ('*' + $hubDir + '*server.mjs*') -or $_.CommandLine -like '*gemini-local-master-hub*run-all.mjs*' -or $_.CommandLine -like '*gemini-local-master-hub*server.mjs*')) } | ForEach-Object { [void]$pids.Add([int]$_.ProcessId) }; " +
                    "Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like '*start-hub-daemon.cmd*' } | ForEach-Object { [void]$pids.Add([int]$_.ProcessId) }; " +
                    "Get-CimInstance Win32_Process -Filter \"Name='wscript.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like '*start-hub-daemon.vbs*' } | ForEach-Object { [void]$pids.Add([int]$_.ProcessId) }; " +
                    "foreach ($p in $pids) { & taskkill.exe /PID $p /T /F 2>&1 | Out-Null }";

                ProcessStartInfo psPsi = new ProcessStartInfo();
                psPsi.FileName = @"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";
                psPsi.Arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -Command \"" + psScript.Replace("\"", "\\\"") + "\"";
                psPsi.CreateNoWindow = true;
                psPsi.UseShellExecute = false;
                psPsi.WindowStyle = ProcessWindowStyle.Hidden;
                using (Process psProc = Process.Start(psPsi))
                {
                    if (psProc != null)
                    {
                        Stopwatch killSw = Stopwatch.StartNew();
                        while (!psProc.HasExited)
                        {
                            if (killSw.ElapsedMilliseconds >= 10000)
                            {
                                try { psProc.Kill(); } catch { }
                                break;
                            }
                            WaitPump(100);
                        }
                    }
                }

                DateTime deadline = DateTime.UtcNow.AddSeconds(5);
                while (DateTime.UtcNow < deadline)
                {
                    if (!TestLocalPort(_mcpPort, 100) && !TestLocalPort(_adminPort, 100))
                    {
                        break;
                    }
                    WaitPump(180);
                }

                bool stillRunning = TestLocalPort(_mcpPort, 100) || TestLocalPort(_adminPort, 100);
                if (!stillRunning)
                {
                    try
                    {
                        string lockFile = Path.Combine(_hubDir, "hub-daemon.lock");
                        if (File.Exists(lockFile)) File.Delete(lockFile);
                    }
                    catch { }
                    UpdateTrayState();
                    _notifyIcon.ShowBalloonTip(2500, "Gemini Local Master Hub", "服务已停止", ToolTipIcon.Info);
                }
                else
                {
                    UpdateTrayState();
                    _notifyIcon.ShowBalloonTip(3500, "Gemini Local Master Hub", "部分进程可能仍在监听端口，请检查日志或任务管理器", ToolTipIcon.Warning);
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("停止失败: " + ex.Message, "Gemini Local Master Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                _isBusy = false;
                UpdateTrayState();
            }
        }

        private void RestartHub()
        {
            StopHub();
            DateTime waitDeadline = DateTime.UtcNow.AddSeconds(3);
            while (DateTime.UtcNow < waitDeadline)
            {
                if (!TestLocalPort(_mcpPort, 100) && !TestLocalPort(_adminPort, 100))
                {
                    break;
                }
                WaitPump(150);
            }
            StartHub();
        }

        private void OpenAdminConsole()
        {
            try
            {
                Process.Start(_adminUrl);
            }
            catch (Exception ex)
            {
                MessageBox.Show("打开管理面板失败: " + ex.Message, "Gemini Local Master Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void OpenLogFile()
        {
            try
            {
                if (!File.Exists(_logFile))
                {
                    File.WriteAllText(_logFile, string.Empty, Encoding.UTF8);
                }
                Process.Start("notepad.exe", "\"" + _logFile + "\"");
            }
            catch (Exception ex)
            {
                MessageBox.Show("打开日志失败: " + ex.Message, "Gemini Local Master Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void ShowDetailedStatus()
        {
            bool mcpOpen = TestLocalPort(_mcpPort, 150);
            bool adminOpen = TestLocalPort(_adminPort, 150);
            bool running = mcpOpen || adminOpen;
            string healthLine = "未响应";

            if (mcpOpen)
            {
                try
                {
                    using (TimeoutWebClient wc = new TimeoutWebClient(2000))
                    {
                        string body = wc.DownloadString(_healthUrl);
                        if (body.Length > 240) body = body.Substring(0, 240) + "...";
                        healthLine = "HTTP 200 OK - " + body;
                    }
                }
                catch (Exception ex)
                {
                    healthLine = "端口已监听但请求失败: " + ex.Message;
                }
            }

            string msg = string.Join(Environment.NewLine, new string[]
            {
                "服务状态: " + (running ? "运行中" : "已停止"),
                string.Format("MCP 端口 ({0}): {1}", _mcpPort, mcpOpen ? "监听中" : "未监听"),
                string.Format("管理面板端口 ({0}): {1}", _adminPort, adminOpen ? "监听中" : "未监听"),
                "健康检查 (/health): " + healthLine,
                "管理面板地址: " + _adminUrl,
                "日志文件: " + _logFile
            });

            MessageBox.Show(
                msg,
                "Gemini Local Master Hub - 状态",
                MessageBoxButtons.OK,
                running ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
        }

        private void ExitTray()
        {
            SystemEvents.SessionSwitch -= OnSystemSessionSwitch;
            SystemEvents.DisplaySettingsChanged -= OnDisplaySettingsChanged;
            _timer.Stop();
            _notifyIcon.Visible = false;
            if (_messageWindow != null) _messageWindow.Close();
            ExitThread();
        }

        protected override void Dispose(bool disposing)
        {
            if (!_disposed && disposing)
            {
                _disposed = true;
                SystemEvents.SessionSwitch -= OnSystemSessionSwitch;
                SystemEvents.DisplaySettingsChanged -= OnDisplaySettingsChanged;
                if (_timer != null) _timer.Dispose();
                if (_notifyIcon != null) _notifyIcon.Dispose();
                if (_menu != null) _menu.Dispose();
                if (_messageWindow != null) _messageWindow.Close();
                if (_iconRunning != null) _iconRunning.Dispose();
                if (_iconStopped != null) _iconStopped.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool createdNew;
            using (Mutex mutex = new Mutex(true, "GeminiLocalMasterHubTrayExe", out createdNew))
            {
                if (!createdNew)
                {
                    IntPtr existing = NativeMethods.FindWindow(null, TrayMessageWindow.WindowCaption);
                    bool notified = existing != IntPtr.Zero &&
                        NativeMethods.PostMessage(existing, NativeMethods.WmTrayRefresh, IntPtr.Zero, IntPtr.Zero);

                    string text = notified
                        ? "Gemini Local Master Hub 托盘已在运行中，已通知现有托盘重新注册任务栏图标。\r\n\r\n如果稍后仍看不到图标，请展开任务栏右下角的 ^ 隐藏图标区域查看。\r\n\r\n点击“确定”打开管理面板，点击“取消”关闭。"
                        : "Gemini Local Master Hub 托盘已在运行中，但没找到它的消息窗口（可能是旧版本进程）。\r\n\r\n请在任务管理器中结束 GeminiHubTray.exe 后重新启动，或重启电脑。\r\n\r\n点击“确定”打开管理面板，点击“取消”关闭。";

                    DialogResult res = MessageBox.Show(
                        text,
                        "Gemini Local Master Hub",
                        MessageBoxButtons.OKCancel,
                        MessageBoxIcon.Information);
                    if (res == DialogResult.OK)
                    {
                        int mcpPort, adminPort;
                        string hubDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
                        HubTrayContext.LoadPortsFromConfig(hubDir, out mcpPort, out adminPort);
                        try { Process.Start(string.Format("http://127.0.0.1:{0}", adminPort)); } catch { }
                    }
                    return;
                }

                Application.Run(new HubTrayContext());
            }
        }
    }
}
