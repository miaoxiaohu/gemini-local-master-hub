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
using System.Threading;
using System.Windows.Forms;

namespace GeminiHubTrayApp
{
    internal static class NativeMethods
    {
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyIcon(IntPtr hIcon);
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
        private const int McpPort = 28790;
        private const int AdminPort = 28791;
        private const string TaskName = "GeminiLocalMasterHub";
        private const string AdminUrl = "http://127.0.0.1:28791";
        private const string HealthUrl = "http://127.0.0.1:28790/health";

        private readonly string _hubDir;
        private readonly string _projectRoot;
        private readonly string _logFile;
        private readonly string _daemonCmd;

        private readonly Icon _iconRunning;
        private readonly Icon _iconStopped;
        private readonly ContextMenuStrip _menu;
        private readonly ToolStripMenuItem _itemStatus;
        private readonly ToolStripMenuItem _itemStart;
        private readonly ToolStripMenuItem _itemStop;
        private readonly ToolStripMenuItem _itemRestart;
        private readonly NotifyIcon _notifyIcon;
        private readonly System.Windows.Forms.Timer _timer;

        private bool _isBusy = false;
        private bool _disposed = false;

        public HubTrayContext()
        {
            _hubDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            DirectoryInfo parentInfo = Directory.GetParent(_hubDir);
            _projectRoot = parentInfo != null ? parentInfo.FullName : _hubDir;
            _logFile = Path.Combine(_hubDir, "hub-daemon.log");
            _daemonCmd = Path.Combine(_hubDir, "start-hub-daemon.cmd");

            string icoPath = Path.Combine(_projectRoot, "assets", "favicon.ico");
            string pngPath = Path.Combine(_projectRoot, "assets", "app-icon.png");

            _iconRunning = CreateStatusBadgeIcon(icoPath, pngPath, Color.FromArgb(34, 197, 94));
            _iconStopped = CreateStatusBadgeIcon(icoPath, pngPath, Color.FromArgb(239, 68, 68));

            _menu = new ContextMenuStrip();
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

            ToolStripMenuItem itemOpenAdmin = new ToolStripMenuItem("打开管理面板 (:28791)");
            itemOpenAdmin.Click += delegate { OpenAdminConsole(); };
            _menu.Items.Add(itemOpenAdmin);

            ToolStripMenuItem itemDetails = new ToolStripMenuItem("查看详细状态");
            itemDetails.Click += delegate { ShowDetailedStatus(); };
            _menu.Items.Add(itemDetails);

            ToolStripMenuItem itemLog = new ToolStripMenuItem("查看运行日志");
            itemLog.Click += delegate { OpenLogFile(); };
            _menu.Items.Add(itemLog);

            _menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem itemExit = new ToolStripMenuItem("退出托盘图标 (不影响后台服务)");
            itemExit.Click += delegate { ExitTray(); };
            _menu.Items.Add(itemExit);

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

            _timer = new System.Windows.Forms.Timer();
            _timer.Interval = 3000;
            _timer.Tick += delegate
            {
                if (!_isBusy)
                {
                    UpdateTrayState();
                }
            };
            _timer.Start();

            UpdateTrayState();
            _notifyIcon.ShowBalloonTip(2500, "Gemini Local Master Hub", "托盘已就绪，左键/右键点击图标可开关服务", ToolTipIcon.Info);
        }

        private static Icon CreateStatusBadgeIcon(string icoPath, string pngPath, Color badgeColor)
        {
            using (Bitmap bmp = new Bitmap(32, 32, PixelFormat.Format32bppArgb))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.Clear(Color.Transparent);

                bool drewBase = false;
                if (!string.IsNullOrEmpty(icoPath) && File.Exists(icoPath))
                {
                    try
                    {
                        using (Icon baseIcon = new Icon(icoPath, 32, 32))
                        {
                            g.DrawIcon(baseIcon, new Rectangle(0, 0, 32, 32));
                            drewBase = true;
                        }
                    }
                    catch
                    {
                        drewBase = false;
                    }
                }
                if (!drewBase && !string.IsNullOrEmpty(pngPath) && File.Exists(pngPath))
                {
                    try
                    {
                        using (Image baseImg = Image.FromFile(pngPath))
                        {
                            g.DrawImage(baseImg, 0, 0, 32, 32);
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
                    g.DrawIcon(SystemIcons.Application, new Rectangle(0, 0, 32, 32));
                }

                using (SolidBrush borderBrush = new SolidBrush(Color.FromArgb(245, 255, 255, 255)))
                using (SolidBrush dotBrush = new SolidBrush(badgeColor))
                {
                    g.FillEllipse(borderBrush, 18, 18, 13, 13);
                    g.FillEllipse(dotBrush, 20, 20, 9, 9);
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
            bool mcpOpen = TestLocalPort(McpPort, 150);
            bool adminOpen = TestLocalPort(AdminPort, 150);
            bool running = mcpOpen || adminOpen;

            if (running)
            {
                _notifyIcon.Icon = _iconRunning;
                _notifyIcon.Text = FormatTrayText(string.Format("Gemini Hub: 运行中 (:{0} / :{1})", McpPort, AdminPort));
                _itemStatus.Text = string.Format("状态: 运行中 (:{0} / :{1})", McpPort, AdminPort);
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

        private void StartHub()
        {
            if (_isBusy) return;
            if (TestLocalPort(McpPort, 150))
            {
                UpdateTrayState();
                _notifyIcon.ShowBalloonTip(2000, "Gemini Local Master Hub", string.Format("服务已在运行中 (:{0} / :{1})", McpPort, AdminPort), ToolTipIcon.Info);
                return;
            }
            _isBusy = true;
            try
            {
                _itemStart.Enabled = false;
                _itemStop.Enabled = false;
                _itemRestart.Enabled = false;
                _notifyIcon.Text = FormatTrayText("Gemini Hub: 正在启动...");

                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = @"C:\Windows\System32\cmd.exe";
                psi.Arguments = string.Format("/c \"\"{0}\"\"", _daemonCmd);
                psi.WorkingDirectory = _hubDir;
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(psi);

                DateTime deadline = DateTime.UtcNow.AddSeconds(8);
                while (DateTime.UtcNow < deadline)
                {
                    if (TestLocalPort(McpPort, 150))
                    {
                        break;
                    }
                    WaitPump(200);
                }

                UpdateTrayState();
                if (TestLocalPort(McpPort, 150) || TestLocalPort(AdminPort, 150))
                {
                    _notifyIcon.ShowBalloonTip(2500, "Gemini Local Master Hub", string.Format("服务已启动 (:{0} / :{1})", McpPort, AdminPort), ToolTipIcon.Info);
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
                    Process schProc = Process.Start(schPsi);
                    if (schProc != null) schProc.WaitForExit(2000);
                }
                catch { }

                string psScript =
                    "$pids = New-Object System.Collections.Generic.HashSet[int]; " +
                    "Get-NetTCPConnection -LocalPort 28790,28791 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { if ($_.OwningProcess -gt 0) { [void]$pids.Add([int]$_.OwningProcess) } }; " +
                    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and ($_.CommandLine -like '*gemini-local-master-hub*run-all.mjs*' -or $_.CommandLine -like '*gemini-local-master-hub*server.mjs*') } | ForEach-Object { [void]$pids.Add([int]$_.ProcessId) }; " +
                    "Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like '*start-hub-daemon.cmd*' } | ForEach-Object { [void]$pids.Add([int]$_.ProcessId) }; " +
                    "Get-CimInstance Win32_Process -Filter \"Name='wscript.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like '*start-hub-daemon.vbs*' } | ForEach-Object { [void]$pids.Add([int]$_.ProcessId) }; " +
                    "foreach ($p in $pids) { & taskkill.exe /PID $p /T /F 2>&1 | Out-Null }";

                ProcessStartInfo psPsi = new ProcessStartInfo();
                psPsi.FileName = @"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";
                psPsi.Arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -Command \"" + psScript.Replace("\"", "\\\"") + "\"";
                psPsi.CreateNoWindow = true;
                psPsi.UseShellExecute = false;
                psPsi.WindowStyle = ProcessWindowStyle.Hidden;
                Process psProc = Process.Start(psPsi);
                if (psProc != null)
                {
                    while (!psProc.HasExited)
                    {
                        WaitPump(100);
                    }
                }

                DateTime deadline = DateTime.UtcNow.AddSeconds(5);
                while (DateTime.UtcNow < deadline)
                {
                    if (!TestLocalPort(McpPort, 100) && !TestLocalPort(AdminPort, 100))
                    {
                        break;
                    }
                    WaitPump(180);
                }
                try
                {
                    string lockFile = Path.Combine(_hubDir, "hub-daemon.lock");
                    if (File.Exists(lockFile)) File.Delete(lockFile);
                }
                catch { }

                UpdateTrayState();
                _notifyIcon.ShowBalloonTip(2500, "Gemini Local Master Hub", "服务已停止", ToolTipIcon.Info);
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
                if (!TestLocalPort(McpPort, 100) && !TestLocalPort(AdminPort, 100))
                {
                    break;
                }
                WaitPump(150);
            }
            StartHub();
        }

        private static void OpenAdminConsole()
        {
            try
            {
                Process.Start(AdminUrl);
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
            bool mcpOpen = TestLocalPort(McpPort, 150);
            bool adminOpen = TestLocalPort(AdminPort, 150);
            bool running = mcpOpen || adminOpen;
            string healthLine = "未响应";

            if (mcpOpen)
            {
                try
                {
                    using (TimeoutWebClient wc = new TimeoutWebClient(2000))
                    {
                        string body = wc.DownloadString(HealthUrl);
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
                string.Format("MCP 端口 ({0}): {1}", McpPort, mcpOpen ? "监听中" : "未监听"),
                string.Format("管理面板端口 ({0}): {1}", AdminPort, adminOpen ? "监听中" : "未监听"),
                "健康检查 (/health): " + healthLine,
                "管理面板地址: " + AdminUrl,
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
            _timer.Stop();
            _notifyIcon.Visible = false;
            ExitThread();
        }

        protected override void Dispose(bool disposing)
        {
            if (!_disposed && disposing)
            {
                _disposed = true;
                if (_timer != null) _timer.Dispose();
                if (_notifyIcon != null) _notifyIcon.Dispose();
                if (_menu != null) _menu.Dispose();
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
                    DialogResult res = MessageBox.Show(
                        "Gemini Local Master Hub 托盘已在运行中（如未看到，请点击任务栏右下角 ^ 展开，或点击确定打开管理面板）。",
                        "Gemini Local Master Hub",
                        MessageBoxButtons.OKCancel,
                        MessageBoxIcon.Information);
                    if (res == DialogResult.OK)
                    {
                        try { Process.Start("http://127.0.0.1:28791"); } catch { }
                    }
                    return;
                }

                Application.Run(new HubTrayContext());
            }
        }
    }
}
