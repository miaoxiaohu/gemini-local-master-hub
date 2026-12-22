using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Management;
using System.Net.Http;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace GeminiHubLocalLauncher
{
    internal enum HubVisualState
    {
        Stopped,
        Running,
        Busy
    }

    internal sealed class LauncherConfig
    {
        public string projectRoot;
        public string tunnelMode;
        public bool autoStartServiceOnLaunch;

        public LauncherConfig()
        {
            projectRoot = "";
            tunnelMode = "local";
            autoStartServiceOnLaunch = true;
        }
    }

    internal sealed class HubEnvironment
    {
        public string ExeDir;
        public string ProjectRoot;
        public string HubDir;
        public string DataDir;
        public string LogsDir;
        public string NodePath;
        public string RunAllPath;
        public string ConfigPath;
        public int Port;
        public int AdminPort;
        public string ConfigTunnelMode;
    }

    internal sealed class ModernMenuColorTable : ProfessionalColorTable
    {
        private readonly bool _dark;

        public ModernMenuColorTable(bool dark)
        {
            _dark = dark;
            UseSystemColors = false;
        }

        public override Color ToolStripDropDownBackground
        {
            get { return _dark ? Color.FromArgb(30, 32, 39) : Color.FromArgb(250, 251, 253); }
        }

        public override Color ImageMarginGradientBegin { get { return ToolStripDropDownBackground; } }
        public override Color ImageMarginGradientMiddle { get { return ToolStripDropDownBackground; } }
        public override Color ImageMarginGradientEnd { get { return ToolStripDropDownBackground; } }

        public override Color MenuBorder
        {
            get { return _dark ? Color.FromArgb(58, 62, 74) : Color.FromArgb(216, 222, 232); }
        }

        public override Color MenuItemBorder
        {
            get { return _dark ? Color.FromArgb(74, 80, 96) : Color.FromArgb(196, 210, 235); }
        }

        public override Color MenuItemSelected
        {
            get { return _dark ? Color.FromArgb(52, 58, 72) : Color.FromArgb(232, 240, 254); }
        }

        public override Color MenuItemSelectedGradientBegin { get { return MenuItemSelected; } }
        public override Color MenuItemSelectedGradientEnd { get { return MenuItemSelected; } }

        public override Color SeparatorDark
        {
            get { return _dark ? Color.FromArgb(54, 58, 68) : Color.FromArgb(224, 228, 235); }
        }

        public override Color SeparatorLight { get { return ToolStripDropDownBackground; } }

        public override Color CheckBackground
        {
            get { return Color.FromArgb(79, 70, 229); }
        }

        public override Color CheckSelectedBackground
        {
            get { return Color.FromArgb(99, 102, 241); }
        }
    }

    internal sealed class ModernMenuRenderer : ToolStripProfessionalRenderer
    {
        private readonly bool _dark;

        public ModernMenuRenderer(bool dark) : base(new ModernMenuColorTable(dark))
        {
            _dark = dark;
            RoundedEdges = true;
        }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            if (!e.Item.Enabled)
            {
                e.TextColor = _dark ? Color.FromArgb(115, 122, 136) : Color.FromArgb(148, 163, 184);
            }
            else if (e.Item.Tag != null && e.Item.Tag.ToString() == "status")
            {
                e.TextColor = _dark ? Color.FromArgb(226, 232, 240) : Color.FromArgb(30, 41, 59);
            }
            else
            {
                e.TextColor = _dark ? Color.FromArgb(241, 245, 249) : Color.FromArgb(15, 23, 42);
            }
            base.OnRenderItemText(e);
        }

        protected override void OnRenderArrow(ToolStripArrowRenderEventArgs e)
        {
            e.ArrowColor = _dark ? Color.FromArgb(180, 190, 210) : Color.FromArgb(71, 85, 105);
            base.OnRenderArrow(e);
        }
    }

    internal sealed class HealthCheckResult
    {
        public bool Healthy;
        public string Version;
    }

    internal sealed class TrayAppContext : ApplicationContext
    {
        private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValueName = "GeminiHubLocalLauncher";
        private static readonly HttpClient Http = new HttpClient();

        private readonly Icon _iconRunning;
        private readonly Icon _iconStopped;
        private readonly Icon _iconBusy;
        private readonly NotifyIcon _notifyIcon;
        private readonly ContextMenuStrip _menu;
        private readonly System.Windows.Forms.Timer _pollTimer;
        private readonly JavaScriptSerializer _json;

        private ToolStripMenuItem _statusItem;
        private ToolStripMenuItem _startItem;
        private ToolStripMenuItem _stopItem;
        private ToolStripMenuItem _restartItem;
        private ToolStripMenuItem _consoleItem;
        private ToolStripMenuItem _modeMenuItem;
        private ToolStripMenuItem _autoStartServiceItem;
        private ToolStripMenuItem _autoStartBootItem;

        private readonly Dictionary<string, ToolStripMenuItem> _modeItems = new Dictionary<string, ToolStripMenuItem>();

        private LauncherConfig _cfg;
        private HubVisualState _visualState = HubVisualState.Stopped;
        private bool _isTransitioning = false;
        private bool _isPolling = false;
        private bool _disposed = false;
        private int _lastPort = 28790;
        private int _lastAdminPort = 28791;
        private string _lastVersion = "";

        private static readonly object CacheLock = new object();
        private static string _cachedNodePath = "";
        private static string _cachedConfigPath = "";
        private static DateTime _cachedConfigMtimeUtc = DateTime.MinValue;
        private static long _cachedConfigLength = -1;
        private static int _cachedConfigPort = 28790;
        private static int _cachedConfigAdminPort = 28791;
        private static string _cachedConfigTunnelMode = "";

        static TrayAppContext()
        {
            Http.Timeout = TimeSpan.FromMilliseconds(1200);
        }

        public TrayAppContext(bool launchedAtBoot)
        {
            _json = new JavaScriptSerializer();
            _cfg = LoadLauncherConfig();

            _iconRunning = LoadEmbeddedIcon("hub-running.ico");
            _iconStopped = LoadEmbeddedIcon("hub-stopped.ico");
            _iconBusy = LoadEmbeddedIcon("hub-busy.ico");

            _menu = BuildContextMenu();

            _notifyIcon = new NotifyIcon();
            _notifyIcon.Icon = _iconStopped;
            _notifyIcon.Text = "Gemini Hub · 检测中...";
            _notifyIcon.ContextMenuStrip = _menu;
            _notifyIcon.Visible = true;
            _notifyIcon.DoubleClick += OnTrayDoubleClick;

            _pollTimer = new System.Windows.Forms.Timer();
            _pollTimer.Interval = 2500;
            _pollTimer.Tick += OnPollTick;
            _pollTimer.Start();

            InitializeAsync(launchedAtBoot);
        }

        private async void InitializeAsync(bool launchedAtBoot)
        {
            try
            {
                bool healthy = await PollOnceAsync();
                if (!_disposed && !healthy && (launchedAtBoot || _cfg.autoStartServiceOnLaunch))
                {
                    await StartHubAsync(false);
                }
            }
            catch
            {
            }
        }

        private ContextMenuStrip BuildContextMenu()
        {
            bool isDark = IsSystemDarkMode();
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Renderer = new ModernMenuRenderer(isDark);
            menu.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular);
            menu.ShowImageMargin = true;
            menu.ShowCheckMargin = false;
            menu.Padding = new Padding(4, 6, 4, 6);

            _statusItem = new ToolStripMenuItem("○ 服务未运行");
            _statusItem.Enabled = false;
            _statusItem.Tag = "status";
            _statusItem.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
            menu.Items.Add(_statusItem);

            menu.Items.Add(new ToolStripSeparator());

            _startItem = new ToolStripMenuItem("开启服务", null, OnStartClick);
            _stopItem = new ToolStripMenuItem("关闭服务", null, OnStopClick);
            _restartItem = new ToolStripMenuItem("重启服务", null, OnRestartClick);
            menu.Items.Add(_startItem);
            menu.Items.Add(_stopItem);
            menu.Items.Add(_restartItem);

            menu.Items.Add(new ToolStripSeparator());

            _consoleItem = new ToolStripMenuItem("打开控制面板 (Mission Control)", null, OnOpenConsoleClick);
            menu.Items.Add(_consoleItem);

            _modeMenuItem = new ToolStripMenuItem("启动隧道模式");
            AddModeOption("local", "仅本地 (--local)");
            AddModeOption("tailscale", "Tailscale Funnel (--tailscale)");
            AddModeOption("quick", "Cloudflare Quick (--quick)");
            AddModeOption("named", "Cloudflare Named (--named)");
            AddModeOption("ngrok", "ngrok (--ngrok)");
            AddModeOption("default", "跟随 config.json 默认");
            menu.Items.Add(_modeMenuItem);

            menu.Items.Add(new ToolStripMenuItem("打开项目目录", null, OnOpenProjectDirClick));
            menu.Items.Add(new ToolStripMenuItem("选择 Hub 目录...", null, OnSelectProjectDirClick));
            menu.Items.Add(new ToolStripMenuItem("查看运行日志", null, OnOpenLogClick));

            menu.Items.Add(new ToolStripSeparator());

            _autoStartServiceItem = new ToolStripMenuItem("启动托盘时自动拉起服务", null, OnToggleAutoStartServiceClick);
            _autoStartServiceItem.Checked = _cfg.autoStartServiceOnLaunch;
            menu.Items.Add(_autoStartServiceItem);

            _autoStartBootItem = new ToolStripMenuItem("开机自启动", null, OnToggleAutoStartBootClick);
            _autoStartBootItem.Checked = IsAutoStartEnabled();
            menu.Items.Add(_autoStartBootItem);

            menu.Items.Add(new ToolStripSeparator());

            menu.Items.Add(new ToolStripMenuItem("退出托盘（保持服务运行）", null, OnExitTrayOnlyClick));
            menu.Items.Add(new ToolStripMenuItem("关闭服务并退出", null, OnStopAndExitClick));

            menu.Opening += OnMenuOpening;
            SyncModeChecks();
            return menu;
        }

        private void AddModeOption(string modeKey, string label)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(label);
            item.Tag = modeKey;
            item.Click += OnModeOptionClick;
            _modeItems[modeKey] = item;
            _modeMenuItem.DropDownItems.Add(item);
        }

        private void SyncModeChecks()
        {
            string current = string.IsNullOrEmpty(_cfg.tunnelMode) ? "local" : _cfg.tunnelMode.ToLowerInvariant();
            foreach (KeyValuePair<string, ToolStripMenuItem> kv in _modeItems)
            {
                kv.Value.Checked = (kv.Key == current);
            }
        }

        private void OnMenuOpening(object sender, System.ComponentModel.CancelEventArgs e)
        {
            _autoStartServiceItem.Checked = _cfg.autoStartServiceOnLaunch;
            _autoStartBootItem.Checked = IsAutoStartEnabled();
            SyncModeChecks();
        }

        private void OnTrayDoubleClick(object sender, EventArgs e)
        {
            OpenConsole();
        }

        private async void OnPollTick(object sender, EventArgs e)
        {
            if (_disposed || _isTransitioning || _isPolling) return;
            try
            {
                await PollOnceAsync();
            }
            catch
            {
            }
        }

        private async Task<bool> PollOnceAsync()
        {
            if (_disposed) return false;
            _isPolling = true;
            try
            {
                HubEnvironment env = DiscoverEnvironment(_cfg, false);
                _lastPort = env.Port;
                _lastAdminPort = env.AdminPort;

                HealthCheckResult hr = await CheckHealthAsync(env.Port);
                if (_disposed) return hr.Healthy;
                if (hr.Healthy)
                {
                    _lastVersion = hr.Version;
                    if (!_isTransitioning) ApplyVisualState(HubVisualState.Running);
                    return true;
                }

                if (!_isTransitioning) ApplyVisualState(HubVisualState.Stopped);
                return false;
            }
            finally
            {
                _isPolling = false;
            }
        }

        private void ApplyVisualState(HubVisualState state)
        {
            if (_disposed) return;
            _visualState = state;
            if (state == HubVisualState.Running)
            {
                _notifyIcon.Icon = _iconRunning;
                string verPart = string.IsNullOrEmpty(_lastVersion) ? "" : (" v" + _lastVersion);
                _notifyIcon.Text = TruncateNotifyText(string.Format("Gemini Hub{0} · 运行中 (:{1})", verPart, _lastPort));
                _statusItem.Text = string.Format("● 运行中{0} · 127.0.0.1:{1}", verPart, _lastPort);
                _startItem.Enabled = false;
                _stopItem.Enabled = true;
                _restartItem.Enabled = true;
                _consoleItem.Enabled = true;
            }
            else if (state == HubVisualState.Busy)
            {
                _notifyIcon.Icon = _iconBusy;
                _notifyIcon.Text = "Gemini Hub · 正在切换...";
                _statusItem.Text = "◌ 正在切换服务状态...";
                _startItem.Enabled = false;
                _stopItem.Enabled = false;
                _restartItem.Enabled = false;
                _consoleItem.Enabled = false;
            }
            else
            {
                _notifyIcon.Icon = _iconStopped;
                _notifyIcon.Text = "Gemini Hub · 已停止";
                _statusItem.Text = "○ 服务已停止";
                _startItem.Enabled = true;
                _stopItem.Enabled = false;
                _restartItem.Enabled = false;
                _consoleItem.Enabled = false;
            }
        }

        private static string TruncateNotifyText(string text)
        {
            if (text.Length <= 63) return text;
            return text.Substring(0, 60) + "...";
        }

        private async void OnStartClick(object sender, EventArgs e)
        {
            try { await StartHubAsync(false); } catch { }
        }
        private async void OnStopClick(object sender, EventArgs e)
        {
            try { await StopHubAsync(false); } catch { }
        }
        private async void OnRestartClick(object sender, EventArgs e)
        {
            try { await RestartHubAsync(); } catch { }
        }
        private void OnOpenConsoleClick(object sender, EventArgs e) { OpenConsole(); }

        private async void OnModeOptionClick(object sender, EventArgs e)
        {
            try
            {
                ToolStripMenuItem item = sender as ToolStripMenuItem;
                if (item == null || item.Tag == null) return;
                string newMode = item.Tag.ToString();
                if (_cfg.tunnelMode == newMode) return;

                _cfg.tunnelMode = newMode;
                SaveLauncherConfig(_cfg);
                SyncModeChecks();

                if (_visualState == HubVisualState.Running)
                {
                    DialogResult res = MessageBox.Show(
                        "已切换启动隧道模式，是否立即重启服务生效？",
                        "Gemini Hub 启动器",
                        MessageBoxButtons.YesNo,
                        MessageBoxIcon.Question);
                    if (res == DialogResult.Yes)
                    {
                        await RestartHubAsync();
                    }
                }
            }
            catch
            {
            }
        }

        private void OnOpenProjectDirClick(object sender, EventArgs e)
        {
            HubEnvironment env = DiscoverEnvironment(_cfg, false);
            string target = !string.IsNullOrEmpty(env.ProjectRoot) && Directory.Exists(env.ProjectRoot)
                ? env.ProjectRoot
                : env.DataDir;
            if (!string.IsNullOrEmpty(target) && Directory.Exists(target))
            {
                Process.Start("explorer.exe", "\"" + target + "\"");
            }
            else
            {
                ShowBalloon("未定位到 Hub 目录", "请通过右键菜单「选择 Hub 目录...」指定安装位置。", ToolTipIcon.Warning);
            }
        }

        private void OnSelectProjectDirClick(object sender, EventArgs e)
        {
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择 Gemini Local Master Hub 项目根目录（含 hub\\run-all.mjs 或 run-all.mjs）";
                dlg.ShowNewFolderButton = false;
                HubEnvironment curEnv = DiscoverEnvironment(_cfg, false);
                if (!string.IsNullOrEmpty(curEnv.ProjectRoot) && Directory.Exists(curEnv.ProjectRoot))
                {
                    dlg.SelectedPath = curEnv.ProjectRoot;
                }
                if (dlg.ShowDialog() != DialogResult.OK || string.IsNullOrEmpty(dlg.SelectedPath))
                {
                    return;
                }
                string chosen = Path.GetFullPath(dlg.SelectedPath);
                if (!HasRunAllScript(chosen))
                {
                    ShowBalloon("目录无效", "所选目录未找到 hub\\run-all.mjs 或 run-all.mjs。", ToolTipIcon.Warning);
                    return;
                }
                _cfg.projectRoot = chosen;
                SaveLauncherConfig(_cfg);
                InvalidateConfigCache();
                ShowBalloon("Hub 目录已更新", chosen, ToolTipIcon.Info);
            }
        }

        private void OnOpenLogClick(object sender, EventArgs e)
        {
            HubEnvironment env = DiscoverEnvironment(_cfg, false);
            string outLog = Path.Combine(env.LogsDir, "daemon.out.log");
            string errLog = Path.Combine(env.LogsDir, "daemon.err.log");
            string target = File.Exists(outLog) ? outLog : (File.Exists(errLog) ? errLog : null);
            if (target == null)
            {
                ShowBalloon("暂无日志", "尚未找到 daemon.out.log，请先启动一次服务。", ToolTipIcon.Info);
                return;
            }
            try
            {
                Process.Start("notepad.exe", "\"" + target + "\"");
            }
            catch (Exception ex)
            {
                ShowBalloon("打开日志失败", ex.Message, ToolTipIcon.Error);
            }
        }

        private void OnToggleAutoStartServiceClick(object sender, EventArgs e)
        {
            _cfg.autoStartServiceOnLaunch = !_cfg.autoStartServiceOnLaunch;
            SaveLauncherConfig(_cfg);
            _autoStartServiceItem.Checked = _cfg.autoStartServiceOnLaunch;
            ShowBalloon(
                "启动设置已更新",
                _cfg.autoStartServiceOnLaunch ? "打开托盘程序时将自动拉起 Hub 服务。" : "打开托盘程序时仅检测状态，不自动拉起服务。",
                ToolTipIcon.Info);
        }

        private void OnToggleAutoStartBootClick(object sender, EventArgs e)
        {
            bool next = !IsAutoStartEnabled();
            try
            {
                SetAutoStartEnabled(next);
                _autoStartBootItem.Checked = next;
                ShowBalloon(
                    "开机自启动已更新",
                    next ? "已开启随 Windows 登录自动启动托盘与服务。" : "已关闭开机自启动。",
                    ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                ShowBalloon("设置开机自启动失败", ex.Message, ToolTipIcon.Error);
            }
        }

        private void OnExitTrayOnlyClick(object sender, EventArgs e)
        {
            ShutdownTray();
        }

        private async void OnStopAndExitClick(object sender, EventArgs e)
        {
            try
            {
                HubEnvironment env = DiscoverEnvironment(_cfg, false);
                bool hasProcesses = await Task.Run(() => FindHubProcessIds(env.HubDir, env.DataDir).Count > 0);
                if (_visualState == HubVisualState.Running || hasProcesses)
                {
                    await StopHubAsync(true);
                }
            }
            catch
            {
            }
            finally
            {
                ShutdownTray();
            }
        }

        private void ShutdownTray()
        {
            if (_disposed) return;
            _disposed = true;
            try { _pollTimer.Stop(); } catch { }
            try { _notifyIcon.Visible = false; } catch { }
            try { _notifyIcon.Dispose(); } catch { }
            try { _menu.Dispose(); } catch { }
            try { _iconRunning.Dispose(); } catch { }
            try { _iconStopped.Dispose(); } catch { }
            try { _iconBusy.Dispose(); } catch { }
            ExitThread();
        }

        private void OpenConsole()
        {
            HubEnvironment env = DiscoverEnvironment(_cfg, false);
            OpenBrowserUrl(string.Format("http://127.0.0.1:{0}", env.AdminPort));
        }

        internal static void OpenBrowserUrl(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch
            {
            }
        }

        private async Task<bool> StartHubAsync(bool silent)
        {
            if (_isTransitioning) return false;
            _isTransitioning = true;
            ApplyVisualState(HubVisualState.Busy);
            bool res = false;
            try
            {
                HubEnvironment env = DiscoverEnvironment(_cfg);
                if (string.IsNullOrEmpty(env.NodePath) || !File.Exists(env.NodePath))
                {
                    ShowBalloon("未找到 Node.js", "未能定位 node.exe，请确认 Node.js 已安装并在 PATH 中。", ToolTipIcon.Error);
                    return false;
                }
                if (string.IsNullOrEmpty(env.RunAllPath) || !File.Exists(env.RunAllPath))
                {
                    ShowBalloon("未找到 Hub 程序", "请将启动器放在仓库目录内，或右键「选择 Hub 目录...」指定位置。", ToolTipIcon.Error);
                    return false;
                }

                HealthCheckResult existing = await CheckHealthAsync(env.Port);
                if (existing.Healthy)
                {
                    _lastVersion = existing.Version;
                    res = true;
                }
                else
                {
                    Directory.CreateDirectory(env.LogsDir);
                    string args = BuildDaemonArguments(env.RunAllPath, _cfg.tunnelMode);
                    string errMsg;
                    if (!Win32ProcessLauncher.StartDetached(
                        env.NodePath,
                        args,
                        env.ProjectRoot,
                        Path.Combine(env.LogsDir, "daemon.out.log"),
                        Path.Combine(env.LogsDir, "daemon.err.log"),
                        out errMsg))
                    {
                        ShowBalloon("启动服务失败", errMsg, ToolTipIcon.Error);
                        res = false;
                    }
                    else
                    {
                        bool becameHealthy = await WaitForHealthAsync(env.Port, true, 12000);
                        if (becameHealthy)
                        {
                            if (!silent)
                            {
                                ShowBalloon("服务已启动", string.Format("MCP :{0} · 控制面板 :{1}", env.Port, env.AdminPort), ToolTipIcon.Info);
                            }
                            res = true;
                        }
                        else
                        {
                            ShowBalloon("启动超时", "进程已拉起但健康检查暂未响应，可通过「查看运行日志」排查。", ToolTipIcon.Warning);
                            res = false;
                        }
                    }
                }
            }
            finally
            {
                _isTransitioning = false;
            }
            await PollOnceAsync();
            return res;
        }

        private async Task<bool> StopHubAsync(bool silent)
        {
            if (_isTransitioning) return false;
            _isTransitioning = true;
            ApplyVisualState(HubVisualState.Busy);
            bool res = false;
            try
            {
                HubEnvironment env = DiscoverEnvironment(_cfg, false);
                await Task.Run(() => KillHubProcesses(env.HubDir, env.DataDir));
                await WaitForHealthAsync(env.Port, false, 5000);
                await Task.Run(() => TryDeleteStaleLock(env.HubDir, env.DataDir));

                if (!silent)
                {
                    ShowBalloon("服务已关闭", "已停止本项目 Gemini Local Master Hub 服务。", ToolTipIcon.Info);
                }
                res = true;
            }
            catch (Exception ex)
            {
                ShowBalloon("停止服务失败", ex.Message, ToolTipIcon.Error);
                res = false;
            }
            finally
            {
                _isTransitioning = false;
            }
            await PollOnceAsync();
            return res;
        }

        private async Task RestartHubAsync()
        {
            if (_isTransitioning) return;
            _isTransitioning = true;
            ApplyVisualState(HubVisualState.Busy);
            try
            {
                HubEnvironment env = DiscoverEnvironment(_cfg, true);
                await Task.Run(() => KillHubProcesses(env.HubDir, env.DataDir));
                await WaitForHealthAsync(env.Port, false, 5000);
                await Task.Delay(400);
                await Task.Run(() => TryDeleteStaleLock(env.HubDir, env.DataDir));

                if (string.IsNullOrEmpty(env.NodePath) || string.IsNullOrEmpty(env.RunAllPath))
                {
                    ShowBalloon("重启失败", "未能定位 node.exe 或 run-all.mjs。", ToolTipIcon.Error);
                }
                else
                {
                    Directory.CreateDirectory(env.LogsDir);
                    string args = BuildDaemonArguments(env.RunAllPath, _cfg.tunnelMode);
                    string errMsg;
                    if (!Win32ProcessLauncher.StartDetached(
                        env.NodePath,
                        args,
                        env.ProjectRoot,
                        Path.Combine(env.LogsDir, "daemon.out.log"),
                        Path.Combine(env.LogsDir, "daemon.err.log"),
                        out errMsg))
                    {
                        ShowBalloon("重启失败", errMsg, ToolTipIcon.Error);
                    }
                    else
                    {
                        bool becameHealthy = await WaitForHealthAsync(env.Port, true, 12000);
                        if (becameHealthy)
                        {
                            ShowBalloon("重启完成", string.Format("服务已恢复运行（:{0} / :{1}）", env.Port, env.AdminPort), ToolTipIcon.Info);
                        }
                        else
                        {
                            ShowBalloon("重启超时", "服务启动较慢或异常，请查看运行日志。", ToolTipIcon.Warning);
                        }
                    }
                }
            }
            finally
            {
                _isTransitioning = false;
            }
            await PollOnceAsync();
        }

        private void ShowBalloon(string title, string text, ToolTipIcon icon)
        {
            if (_disposed) return;
            try
            {
                _notifyIcon.BalloonTipTitle = title;
                _notifyIcon.BalloonTipText = text;
                _notifyIcon.BalloonTipIcon = icon;
                _notifyIcon.ShowBalloonTip(2500);
            }
            catch
            {
            }
        }

        private static string BuildDaemonArguments(string runAllPath, string tunnelMode)
        {
            string flag = "";
            string m = string.IsNullOrEmpty(tunnelMode) ? "local" : tunnelMode.Trim().ToLowerInvariant();
            if (m == "local") flag = " --local";
            else if (m == "tailscale") flag = " --tailscale";
            else if (m == "quick") flag = " --quick";
            else if (m == "named") flag = " --named";
            else if (m == "ngrok") flag = " --ngrok";
            return "\"" + runAllPath + "\"" + flag;
        }

        private static async Task<bool> WaitForHealthAsync(int port, bool expectedHealthy, int timeoutMs)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                HealthCheckResult hr = await CheckHealthAsync(port);
                if (hr.Healthy == expectedHealthy) return true;
                await Task.Delay(350);
            }
            return false;
        }

        private static void KillPidTree(int pid)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("taskkill.exe", "/PID " + pid + " /T /F");
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                using (Process p = Process.Start(psi))
                {
                    if (p != null) p.WaitForExit(3000);
                }
            }
            catch
            {
            }
        }

        private static void KillHubProcesses(string hubDir, string dataDir)
        {
            // 1. Kill run-all.mjs parent daemon processes first so they cannot respawn server.mjs mid-shutdown
            List<int> daemonPids = FindHubProcessIds(hubDir, dataDir, true, false);
            for (int i = 0; i < daemonPids.Count; i++)
            {
                KillPidTree(daemonPids[i]);
            }

            // 2. Kill any remaining server.mjs processes under this hubDir
            List<int> serverPids = FindHubProcessIds(hubDir, dataDir, false, true);
            for (int i = 0; i < serverPids.Count; i++)
            {
                KillPidTree(serverPids[i]);
            }
        }

        private static int ReadLockDaemonPid(string dataDir)
        {
            if (string.IsNullOrEmpty(dataDir)) return 0;
            try
            {
                string lockPath = Path.Combine(dataDir, "hub-daemon.lock");
                if (!File.Exists(lockPath)) return 0;
                string raw = File.ReadAllText(lockPath, Encoding.UTF8).TrimStart('\uFEFF');
                JavaScriptSerializer js = new JavaScriptSerializer();
                Dictionary<string, object> parsed = js.Deserialize<Dictionary<string, object>>(raw);
                if (parsed != null && parsed.ContainsKey("pid") && parsed["pid"] != null)
                {
                    return Convert.ToInt32(parsed["pid"]);
                }
            }
            catch
            {
            }
            return 0;
        }

        private static bool IsTargetHubCommand(string normalizedCmd, string normHubDir, bool matchDaemon, bool matchServer)
        {
            if (string.IsNullOrEmpty(normalizedCmd) || string.IsNullOrEmpty(normHubDir)) return false;
            // Never kill non-daemon Hub CLI/test/stdio invocations
            if (normalizedCmd.IndexOf("--stdio", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            if (normalizedCmd.IndexOf("ask-gemini-mcp.mjs", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            if (normalizedCmd.IndexOf("doctor.mjs", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            if (normalizedCmd.IndexOf(" --test", StringComparison.OrdinalIgnoreCase) >= 0) return false;

            string runAllScript = Path.Combine(normHubDir, "run-all.mjs");
            string serverScript = Path.Combine(normHubDir, "server.mjs");

            if (matchDaemon)
            {
                int idx = normalizedCmd.IndexOf(runAllScript, StringComparison.OrdinalIgnoreCase);
                if (idx >= 0)
                {
                    string tail = normalizedCmd.Substring(idx + runAllScript.Length).TrimStart('"', ' ');
                    // Exclude one-shot CLI subcommands invoked through run-all.mjs
                    if (tail.StartsWith("doctor", StringComparison.OrdinalIgnoreCase) ||
                        tail.StartsWith("install-rule", StringComparison.OrdinalIgnoreCase))
                    {
                        return false;
                    }
                    return true;
                }
            }
            if (matchServer && normalizedCmd.IndexOf(serverScript, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return true;
            }
            return false;
        }

        internal static List<int> FindHubProcessIds(string hubDir, string dataDir)
        {
            return FindHubProcessIds(hubDir, dataDir, true, true);
        }

        internal static List<int> FindHubProcessIds(string hubDir, string dataDir, bool includeDaemon, bool includeServer)
        {
            List<int> pids = new List<int>();
            HashSet<int> seen = new HashSet<int>();
            string normHubDir = (hubDir ?? "").Replace('/', '\\').TrimEnd('\\');
            string normDataDir = string.IsNullOrEmpty(dataDir) ? normHubDir : dataDir.Replace('/', '\\').TrimEnd('\\');
            if (string.IsNullOrEmpty(normHubDir) && string.IsNullOrEmpty(normDataDir)) return pids;

            int lockPid = includeDaemon ? ReadLockDaemonPid(normDataDir) : 0;

            try
            {
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'node.exe'"))
                using (ManagementObjectCollection results = searcher.Get())
                {
                    foreach (ManagementObject obj in results)
                    {
                        object pidObj = obj["ProcessId"];
                        if (pidObj == null) continue;
                        int pid = Convert.ToInt32(pidObj);
                        object cmdObj = obj["CommandLine"];
                        string cmd = (cmdObj != null ? cmdObj.ToString() : "").Replace('/', '\\');

                        bool matched = IsTargetHubCommand(cmd, normHubDir, includeDaemon, includeServer);
                        if (!matched && includeDaemon && lockPid > 0 && pid == lockPid)
                        {
                            // Also match relative-path run-all.mjs if verified by hub-daemon.lock PID
                            if (cmd.IndexOf("run-all.mjs", StringComparison.OrdinalIgnoreCase) >= 0 &&
                                cmd.IndexOf("--stdio", StringComparison.OrdinalIgnoreCase) < 0)
                            {
                                matched = true;
                            }
                        }

                        if (matched && seen.Add(pid))
                        {
                            pids.Add(pid);
                        }
                    }
                }
            }
            catch
            {
            }
            return pids;
        }

        private static void TryDeleteStaleLock(string hubDir, string dataDir)
        {
            string lockDir = string.IsNullOrEmpty(dataDir) ? hubDir : dataDir;
            if (string.IsNullOrEmpty(lockDir)) return;
            try
            {
                string lockPath = Path.Combine(lockDir, "hub-daemon.lock");
                if (File.Exists(lockPath) && FindHubProcessIds(hubDir, dataDir).Count == 0)
                {
                    File.Delete(lockPath);
                }
            }
            catch
            {
            }
        }

        internal static async Task<HealthCheckResult> CheckHealthAsync(int port)
        {
            HealthCheckResult result = new HealthCheckResult();
            result.Healthy = false;
            result.Version = "";
            try
            {
                string url = string.Format("http://127.0.0.1:{0}/health", port);
                using (HttpResponseMessage resp = await Http.GetAsync(url))
                {
                    if (!resp.IsSuccessStatusCode) return result;
                    string body = await resp.Content.ReadAsStringAsync();
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> dict = js.Deserialize<Dictionary<string, object>>(body);
                    if (dict == null) return result;

                    bool ok = dict.ContainsKey("ok") && Convert.ToBoolean(dict["ok"]);
                    string svc = dict.ContainsKey("service") && dict["service"] != null ? dict["service"].ToString() : "";
                    if (dict.ContainsKey("version") && dict["version"] != null)
                    {
                        result.Version = dict["version"].ToString();
                    }
                    result.Healthy = ok && svc == "gemini-local-master-hub";
                    return result;
                }
            }
            catch
            {
                return result;
            }
        }

        internal static Icon LoadEmbeddedIcon(string resourceName)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(resourceName))
            {
                if (stream == null)
                {
                    throw new InvalidOperationException("Missing embedded icon resource: " + resourceName);
                }
                return new Icon(stream, SystemInformation.SmallIconSize);
            }
        }

        private static void InvalidateConfigCache()
        {
            lock (CacheLock)
            {
                _cachedConfigPath = "";
                _cachedConfigMtimeUtc = DateTime.MinValue;
                _cachedConfigLength = -1;
            }
        }

        private static bool HasRunAllScript(string dir)
        {
            if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) return false;
            return File.Exists(Path.Combine(dir, "hub", "run-all.mjs")) || File.Exists(Path.Combine(dir, "run-all.mjs"));
        }

        private static string ResolveHubDirFromRoot(string root)
        {
            if (string.IsNullOrEmpty(root)) return "";
            if (File.Exists(Path.Combine(root, "hub", "run-all.mjs")))
            {
                return Path.Combine(root, "hub");
            }
            if (File.Exists(Path.Combine(root, "run-all.mjs")))
            {
                return root;
            }
            return Path.Combine(root, "hub");
        }

        private static string DetectProjectRoot(LauncherConfig cfg, string exeDir)
        {
            if (cfg != null && !string.IsNullOrEmpty(cfg.projectRoot) && HasRunAllScript(cfg.projectRoot))
            {
                return Path.GetFullPath(cfg.projectRoot);
            }

            // Walk up from exeDir (supports tray-launcher/, scripts/tray-launcher/, tools/tray-launcher/, or repo root)
            string cur = exeDir;
            for (int depth = 0; depth < 4 && !string.IsNullOrEmpty(cur); depth++)
            {
                if (HasRunAllScript(cur))
                {
                    return Path.GetFullPath(cur);
                }
                DirectoryInfo parent = Directory.GetParent(cur);
                cur = parent != null ? parent.FullName : "";
            }

            // Global npm installation fallback (%APPDATA%\npm\node_modules\gemini-local-master-hub)
            string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            if (!string.IsNullOrEmpty(appData))
            {
                string npmPkg = Path.Combine(appData, "npm", "node_modules", "gemini-local-master-hub");
                if (HasRunAllScript(npmPkg))
                {
                    return Path.GetFullPath(npmPkg);
                }
            }

            return "";
        }

        private static string ResolveDataDir(string hubDir)
        {
            string envDataDir = Environment.GetEnvironmentVariable("GEMINI_HUB_DATA_DIR");
            if (!string.IsNullOrEmpty(envDataDir) && envDataDir.Trim().Length > 0)
            {
                try
                {
                    return Path.GetFullPath(envDataDir.Trim());
                }
                catch
                {
                    return envDataDir.Trim();
                }
            }

            string userHome = Environment.GetEnvironmentVariable("USERPROFILE");
            if (string.IsNullOrEmpty(userHome))
            {
                userHome = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            }

            bool isNpmPkg = !string.IsNullOrEmpty(hubDir) &&
                hubDir.Replace('/', '\\').IndexOf(@"\node_modules\", StringComparison.OrdinalIgnoreCase) >= 0;

            if ((isNpmPkg || string.IsNullOrEmpty(hubDir)) && !string.IsNullOrEmpty(userHome))
            {
                return Path.Combine(userHome, ".gemini-local-master-hub");
            }
            return hubDir ?? "";
        }

        internal static HubEnvironment DiscoverEnvironment(LauncherConfig cfg)
        {
            return DiscoverEnvironment(cfg, true);
        }

        internal static HubEnvironment DiscoverEnvironment(LauncherConfig cfg, bool resolveNode)
        {
            HubEnvironment env = new HubEnvironment();
            string exeDir = Path.GetDirectoryName(Application.ExecutablePath) ?? Environment.CurrentDirectory;
            env.ExeDir = exeDir;
            env.LogsDir = Path.Combine(exeDir, "logs");

            env.ProjectRoot = DetectProjectRoot(cfg, exeDir);
            env.HubDir = !string.IsNullOrEmpty(env.ProjectRoot) ? ResolveHubDirFromRoot(env.ProjectRoot) : "";
            env.DataDir = ResolveDataDir(env.HubDir);
            env.RunAllPath = !string.IsNullOrEmpty(env.HubDir) ? Path.Combine(env.HubDir, "run-all.mjs") : "";
            env.ConfigPath = !string.IsNullOrEmpty(env.DataDir) ? Path.Combine(env.DataDir, "config.json") : "";
            env.Port = 28790;
            env.AdminPort = 28791;
            env.ConfigTunnelMode = "";

            if (!string.IsNullOrEmpty(env.ConfigPath) && File.Exists(env.ConfigPath))
            {
                try
                {
                    FileInfo fi = new FileInfo(env.ConfigPath);
                    DateTime mtimeUtc = fi.LastWriteTimeUtc;
                    long len = fi.Length;
                    bool cacheHit = false;
                    lock (CacheLock)
                    {
                        if (string.Equals(_cachedConfigPath, env.ConfigPath, StringComparison.OrdinalIgnoreCase) &&
                            _cachedConfigMtimeUtc == mtimeUtc &&
                            _cachedConfigLength == len)
                        {
                            env.Port = _cachedConfigPort;
                            env.AdminPort = _cachedConfigAdminPort;
                            env.ConfigTunnelMode = _cachedConfigTunnelMode;
                            cacheHit = true;
                        }
                    }

                    if (!cacheHit)
                    {
                        string raw = File.ReadAllText(env.ConfigPath, Encoding.UTF8).TrimStart('\uFEFF');
                        JavaScriptSerializer js = new JavaScriptSerializer();
                        Dictionary<string, object> parsed = js.Deserialize<Dictionary<string, object>>(raw);
                        if (parsed != null)
                        {
                            if (parsed.ContainsKey("port") && parsed["port"] != null)
                            {
                                int p = Convert.ToInt32(parsed["port"]);
                                if (p > 0) env.Port = p;
                            }
                            if (parsed.ContainsKey("adminPort") && parsed["adminPort"] != null)
                            {
                                int ap = Convert.ToInt32(parsed["adminPort"]);
                                if (ap > 0) env.AdminPort = ap;
                            }
                            else
                            {
                                env.AdminPort = env.Port + 1;
                            }
                            if (parsed.ContainsKey("tunnelMode") && parsed["tunnelMode"] != null)
                            {
                                env.ConfigTunnelMode = parsed["tunnelMode"].ToString();
                            }
                        }
                        lock (CacheLock)
                        {
                            _cachedConfigPath = env.ConfigPath;
                            _cachedConfigMtimeUtc = mtimeUtc;
                            _cachedConfigLength = len;
                            _cachedConfigPort = env.Port;
                            _cachedConfigAdminPort = env.AdminPort;
                            _cachedConfigTunnelMode = env.ConfigTunnelMode;
                        }
                    }
                }
                catch
                {
                }
            }

            env.NodePath = resolveNode ? FindNodeExe() : _cachedNodePath;
            return env;
        }

        private static string FindNodeExe()
        {
            lock (CacheLock)
            {
                if (!string.IsNullOrEmpty(_cachedNodePath) && File.Exists(_cachedNodePath))
                {
                    return _cachedNodePath;
                }
            }
            string found = "";
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] parts = pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < parts.Length; i++)
            {
                try
                {
                    string candidate = Path.Combine(parts[i].Trim(), "node.exe");
                    if (File.Exists(candidate)) { found = candidate; break; }
                }
                catch
                {
                }
            }
            if (string.IsNullOrEmpty(found))
            {
                string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
                string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
                string[] fallbacks = new string[]
                {
                    Path.Combine(pf, "nodejs", "node.exe"),
                    Path.Combine(pf86, "nodejs", "node.exe"),
                    @"C:\Program Files\nodejs\node.exe"
                };
                for (int i = 0; i < fallbacks.Length; i++)
                {
                    if (File.Exists(fallbacks[i])) { found = fallbacks[i]; break; }
                }
            }
            if (!string.IsNullOrEmpty(found))
            {
                lock (CacheLock)
                {
                    _cachedNodePath = found;
                }
            }
            return found;
        }

        internal static string GetLauncherConfigPath()
        {
            string exeDir = Path.GetDirectoryName(Application.ExecutablePath);
            return Path.Combine(exeDir ?? Environment.CurrentDirectory, "launcher-config.json");
        }

        internal static LauncherConfig LoadLauncherConfig()
        {
            JavaScriptSerializer js = new JavaScriptSerializer();
            string cfgPath = GetLauncherConfigPath();
            if (File.Exists(cfgPath))
            {
                try
                {
                    string raw = File.ReadAllText(cfgPath, Encoding.UTF8).TrimStart('\uFEFF');
                    LauncherConfig loaded = js.Deserialize<LauncherConfig>(raw);
                    if (loaded != null)
                    {
                        if (string.IsNullOrEmpty(loaded.tunnelMode)) loaded.tunnelMode = "local";
                        return loaded;
                    }
                }
                catch
                {
                }
            }
            LauncherConfig def = new LauncherConfig();
            SaveLauncherConfigStatic(def, js);
            return def;
        }

        private void SaveLauncherConfig(LauncherConfig cfg)
        {
            SaveLauncherConfigStatic(cfg, _json);
        }

        private static void SaveLauncherConfigStatic(LauncherConfig cfg, JavaScriptSerializer js)
        {
            try
            {
                string raw = js.Serialize(cfg);
                File.WriteAllText(GetLauncherConfigPath(), raw, new UTF8Encoding(false));
            }
            catch
            {
            }
        }

        internal static bool IsAutoStartEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunKeyPath, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(RunValueName);
                    if (val == null) return false;
                    return val.ToString().IndexOf(Application.ExecutablePath, StringComparison.OrdinalIgnoreCase) >= 0;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void SetAutoStartEnabled(bool enabled)
        {
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(RunKeyPath))
            {
                if (key == null) throw new InvalidOperationException("Cannot open HKCU Run key.");
                if (enabled)
                {
                    key.SetValue(RunValueName, "\"" + Application.ExecutablePath + "\" --autostart", RegistryValueKind.String);
                }
                else
                {
                    if (key.GetValue(RunValueName) != null)
                    {
                        key.DeleteValue(RunValueName, false);
                    }
                }
            }
        }

        private static bool IsSystemDarkMode()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", false))
                {
                    if (key != null)
                    {
                        object val = key.GetValue("SystemUsesLightTheme");
                        if (val != null)
                        {
                            return Convert.ToInt32(val) == 0;
                        }
                    }
                }
            }
            catch
            {
            }
            return true;
        }
    }

    internal static class Win32ProcessLauncher
    {
        private const uint GENERIC_READ = 0x80000000;
        private const uint GENERIC_WRITE = 0x40000000;
        private const uint FILE_SHARE_READ = 0x00000001;
        private const uint FILE_SHARE_WRITE = 0x00000002;
        private const uint FILE_SHARE_DELETE = 0x00000004;
        private const uint CREATE_ALWAYS = 2;
        private const uint OPEN_EXISTING = 3;
        private const uint OPEN_ALWAYS = 4;
        private const uint FILE_APPEND_DATA = 0x00000004;
        private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;

        private const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
        private const uint CREATE_NO_WINDOW = 0x08000000;
        private const int STARTF_USESHOWWINDOW = 0x00000001;
        private const int STARTF_USESTDHANDLES = 0x00000100;
        private const short SW_HIDE = 0;
        private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            [MarshalAs(UnmanagedType.Bool)]
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            uint dwShareMode,
            ref SECURITY_ATTRIBUTES lpSecurityAttributes,
            uint dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CloseHandle(IntPtr hObject);

        private static IntPtr OpenLogHandle(string logPath, ref SECURITY_ATTRIBUTES sa)
        {
            uint share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
            IntPtr h = CreateFileW(logPath, GENERIC_WRITE, share, ref sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
            if (h != INVALID_HANDLE_VALUE) return h;
            // Fallback to append mode if an existing handle prevents truncation
            h = CreateFileW(logPath, FILE_APPEND_DATA, share, ref sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
            if (h != INVALID_HANDLE_VALUE) return h;
            // Last resort: NUL so a locked log file never prevents the Hub from starting
            return CreateFileW("NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        }

        public static bool StartDetached(
            string exePath,
            string arguments,
            string workingDir,
            string stdoutLogPath,
            string stderrLogPath,
            out string errorMessage)
        {
            errorMessage = "";
            SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
            sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
            sa.lpSecurityDescriptor = IntPtr.Zero;
            sa.bInheritHandle = true;

            IntPtr hIn = INVALID_HANDLE_VALUE;
            IntPtr hOut = INVALID_HANDLE_VALUE;
            IntPtr hErr = INVALID_HANDLE_VALUE;

            try
            {
                hIn = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
                hOut = OpenLogHandle(stdoutLogPath, ref sa);
                hErr = OpenLogHandle(stderrLogPath, ref sa);

                if (hIn == INVALID_HANDLE_VALUE || hOut == INVALID_HANDLE_VALUE || hErr == INVALID_HANDLE_VALUE)
                {
                    errorMessage = "CreateFileW failed with Win32 error " + Marshal.GetLastWin32Error();
                    return false;
                }

                STARTUPINFO si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
                si.wShowWindow = SW_HIDE;
                si.hStdInput = hIn;
                si.hStdOutput = hOut;
                si.hStdError = hErr;

                PROCESS_INFORMATION pi;
                StringBuilder cmdLine = new StringBuilder("\"" + exePath + "\" " + arguments);
                uint flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;

                bool ok = CreateProcessW(
                    exePath,
                    cmdLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    true,
                    flags,
                    IntPtr.Zero,
                    workingDir,
                    ref si,
                    out pi);

                if (!ok)
                {
                    errorMessage = "CreateProcessW failed with Win32 error " + Marshal.GetLastWin32Error();
                    return false;
                }

                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                return true;
            }
            finally
            {
                if (hIn != INVALID_HANDLE_VALUE) CloseHandle(hIn);
                if (hOut != INVALID_HANDLE_VALUE) CloseHandle(hOut);
                if (hErr != INVALID_HANDLE_VALUE) CloseHandle(hErr);
            }
        }
    }

    internal static class Program
    {
        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("kernel32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool AttachConsole(int dwProcessId);

        private static void EnableDpiAwareness()
        {
            try
            {
                SetProcessDpiAwarenessContext(new IntPtr(-4)); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
                return;
            }
            catch
            {
            }
            try
            {
                SetProcessDPIAware();
            }
            catch
            {
            }
        }

        [STAThread]
        public static int Main(string[] args)
        {
            EnableDpiAwareness();

            bool isSelfTest = false;
            bool launchedAtBoot = false;
            string outFile = "";

            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--self-test") isSelfTest = true;
                else if (args[i] == "--autostart") launchedAtBoot = true;
                else if (args[i] == "--out" && i + 1 < args.Length)
                {
                    outFile = args[i + 1];
                    i++;
                }
            }

            if (isSelfTest)
            {
                return RunSelfTest(outFile);
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, @"Local\GeminiHubLocalLauncher_v1", out createdNew))
            {
                if (!createdNew)
                {
                    // Re-clicking pinned taskbar icon while already running opens Mission Control
                    LauncherConfig cfg = TrayAppContext.LoadLauncherConfig();
                    HubEnvironment env = TrayAppContext.DiscoverEnvironment(cfg);
                    TrayAppContext.OpenBrowserUrl(string.Format("http://127.0.0.1:{0}", env.AdminPort));
                    return 0;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayAppContext(launchedAtBoot));
            }
            return 0;
        }

        private static int RunSelfTest(string outFile)
        {
            bool iconsLoaded = false;
            string iconError = "";
            try
            {
                using (Icon r = TrayAppContext.LoadEmbeddedIcon("hub-running.ico"))
                using (Icon s = TrayAppContext.LoadEmbeddedIcon("hub-stopped.ico"))
                using (Icon b = TrayAppContext.LoadEmbeddedIcon("hub-busy.ico"))
                {
                    iconsLoaded = (r.Width > 0 && s.Width > 0 && b.Width > 0);
                }
            }
            catch (Exception ex)
            {
                iconError = ex.Message;
            }

            LauncherConfig cfg = TrayAppContext.LoadLauncherConfig();
            HubEnvironment env = TrayAppContext.DiscoverEnvironment(cfg);
            string ver = "";
            bool healthOk = false;
            try
            {
                Task<HealthCheckResult> t = Task.Run(async () =>
                {
                    return await TrayAppContext.CheckHealthAsync(env.Port);
                });
                if (t.Wait(2000))
                {
                    healthOk = t.Result.Healthy;
                    ver = t.Result.Version;
                }
            }
            catch
            {
                healthOk = false;
            }

            bool ok = iconsLoaded
                && !string.IsNullOrEmpty(env.NodePath) && File.Exists(env.NodePath)
                && !string.IsNullOrEmpty(env.RunAllPath) && File.Exists(env.RunAllPath);

            Dictionary<string, object> report = new Dictionary<string, object>();
            report["ok"] = ok;
            report["iconsLoaded"] = iconsLoaded;
            report["iconError"] = iconError;
            report["projectRoot"] = env.ProjectRoot;
            report["hubDir"] = env.HubDir;
            report["dataDir"] = env.DataDir;
            report["nodePath"] = env.NodePath;
            report["runAllPath"] = env.RunAllPath;
            report["configPath"] = env.ConfigPath;
            report["logsDir"] = env.LogsDir;
            report["port"] = env.Port;
            report["adminPort"] = env.AdminPort;
            report["tunnelMode"] = cfg.tunnelMode;
            report["autoStartServiceOnLaunch"] = cfg.autoStartServiceOnLaunch;
            report["healthOk"] = healthOk;
            report["version"] = ver;
            report["matchedDaemonPids"] = TrayAppContext.FindHubProcessIds(env.HubDir, env.DataDir, true, false);
            report["matchedServerPids"] = TrayAppContext.FindHubProcessIds(env.HubDir, env.DataDir, false, true);
            report["autoStartBoot"] = TrayAppContext.IsAutoStartEnabled();
            report["launcherConfigPath"] = TrayAppContext.GetLauncherConfigPath();

            JavaScriptSerializer js = new JavaScriptSerializer();
            string json = js.Serialize(report);

            if (!string.IsNullOrEmpty(outFile))
            {
                Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outFile)));
                File.WriteAllText(outFile, json, new UTF8Encoding(false));
            }
            try
            {
                AttachConsole(-1);
                Console.WriteLine(json);
            }
            catch
            {
            }

            return ok ? 0 : 1;
        }
    }
}
