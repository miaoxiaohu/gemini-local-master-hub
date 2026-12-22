# Gemini Hub Windows 托盘启动器（Tray Launcher）

[English](./README_EN.md) | 简体中文

面向 **Gemini Local Master Hub** 的零第三方依赖 Windows 任务栏 / 系统托盘启动器。源码仓库仅保留纯文本代码（不提交 `.exe`、`.ico` 等二进制产物），使用 Windows 10/11 原生内置的 `.NET Framework 4.x`（`csc.exe`）一键本地编译。

## 核心特性

- **零依赖原生程序**：纯 C# + WinForms，无需 Electron / Visual Studio / .NET SDK，本地 1 秒编译出单文件 `GeminiHubLauncher.exe`。
- **直观三态图标**：
  - **蓝紫青渐变 + 绿点**：服务运行中（`/health` 正常）
  - **灰色 + 灰点**：服务已停止
  - **深蓝灰 + 黄点**：正在启动 / 停止 / 重启切换中
- **右键托盘菜单**：
  - **开启服务 / 关闭服务 / 重启服务**：仅精准管理当前 Hub 目录下的 `run-all.mjs` 与 `server.mjs`（先停守护进程再清残余服务，不误杀 `--stdio`、`ask-gemini-mcp`、`doctor` 或测试进程）。
  - **打开控制面板 (Mission Control)**：双击托盘图标或再次点击已固定的任务栏图标，直接打开 `http://127.0.0.1:<adminPort>`。
  - **启动隧道模式**：一键切换 `仅本地 (--local)` / `Tailscale Funnel (--tailscale)` / `Cloudflare Quick (--quick)` / `Cloudflare Named (--named)` / `ngrok (--ngrok)` / `跟随 config.json 默认`。
  - **打开项目目录 / 选择 Hub 目录... / 查看运行日志**：日志输出在 `tray-launcher\logs\daemon.out.log`。
  - **启动托盘时自动拉起服务** / **开机自启动**（写入当前用户 `HKCU\...\Run`）。
  - **退出托盘（保持服务运行）** / **关闭服务并退出**（异常卡死态也会清理残余进程）。
- **完整对齐 Hub 目录与环境变量约定**：
  - 自动向上探测仓库根目录（支持放在 `tray-launcher/`、`scripts/tray-launcher/` 等位置），也支持全局 `npm install -g gemini-local-master-hub` 安装路径，并可在菜单中手动「选择 Hub 目录...」。
  - 优先读取 `GEMINI_HUB_DATA_DIR` 环境变量定位 `config.json` 与 `hub-daemon.lock`；未设置时自动遵循 Hub 约定（npm 包默认 `~/.gemini-local-master-hub`，源码模式默认 `hub/`）。

## 快速构建与使用

在仓库根目录执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tray-launcher\build.ps1
```

> CI 或无需生成桌面/任务栏快捷方式时，可附加 `-NoShortcut` 参数。

构建完成后：
1. 双击运行 `tray-launcher\GeminiHubLauncher.exe`（或将生成的 `Gemini Hub 启动器.lnk` 固定到任务栏）。
2. 如需命令行自检（含图标加载、目录与 `GEMINI_HUB_DATA_DIR` 识别、健康检查和进程匹配）：

```powershell
.\tray-launcher\GeminiHubLauncher.exe --self-test --out "$env:TEMP\tray-selftest.json"
Get-Content "$env:TEMP\tray-selftest.json"
```

## 源码结构（纯源码提交）

- `src/Program.cs`：托盘应用主程序、进程管理、环境与 `GEMINI_HUB_DATA_DIR` 发现、`--self-test`
- `src/IconGen.cs`：多分辨率（16–256px）三态 `.ico` 图标生成器
- `build.ps1`：Windows 原生 `csc.exe` 一键构建脚本
- `.gitignore`：排除本地构建产物（`*.exe`、`*.lnk`、`assets/`、`logs/`、`launcher-config.json`），保持仓库零二进制
- `README.md` / `README_EN.md`：中英双语说明
