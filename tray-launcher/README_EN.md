# Gemini Hub Windows Tray Launcher

English | [简体中文](./README.md)

A zero-dependency Windows taskbar and system-tray launcher for **Gemini Local Master Hub**. Kept strictly **source-only** in Git (no precompiled `.exe`, `.lnk`, or `.ico` binary artifacts) and compiled locally in seconds using the `.NET Framework 4.x` C# compiler (`csc.exe`) built into Windows 10/11.

## Features

- **Zero External Dependencies**: Pure C# + WinForms compiled with built-in Windows `csc.exe` — no Electron, Visual Studio, or .NET SDK required.
- **3-State Visual Tray Icons** (auto-generated in 16–256px resolutions during build):
  - **Indigo/Cyan + Green Dot**: Hub running and `/health` OK
  - **Gray + Gray Dot**: Hub stopped
  - **Slate + Amber Dot**: Starting / stopping / restarting
- **Context Menu & Taskbar Integration**:
  - **Start / Stop / Restart Hub**: Targets only this Hub's `run-all.mjs` and `server.mjs` processes (stopping the daemon parent before any remaining server process, and never touching `--stdio`, `ask-gemini-mcp`, `doctor`, or test runs).
  - **Open Mission Control**: Double-click the tray icon or re-click the pinned taskbar shortcut to open `http://127.0.0.1:<adminPort>`.
  - **Tunnel Mode Switcher**: Switch between `--local`, `--tailscale`, `--quick`, `--named`, `--ngrok`, or `config.json` default.
  - **Open Project Folder / Select Hub Directory / View Logs** (`tray-launcher\logs\daemon.out.log`).
  - **Auto-start Hub on tray launch** and **Start with Windows** (`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`).
  - **Exit Tray Only** vs **Stop Hub and Exit** (also cleans up lingering/unhealthy Hub processes).
- **Full Hub Directory & `GEMINI_HUB_DATA_DIR` Parity**:
  - Auto-discovers the repository root (works from `tray-launcher/`, `scripts/tray-launcher/`, etc.), falls back to global npm installations (`%APPDATA%\npm\node_modules\gemini-local-master-hub`), or lets users pick any Hub folder from the menu.
  - Honors `GEMINI_HUB_DATA_DIR` for `config.json` and `hub-daemon.lock`, matching `hub/run-all.mjs` (`~/.gemini-local-master-hub` for npm installs, `hub/` for source clones).

## Build & Run

From the repository root on Windows 10/11:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tray-launcher\build.ps1
```

> Pass `-NoShortcut` in CI or when you do not want a `.lnk` shortcut generated.

After building:
1. Run `tray-launcher\GeminiHubLauncher.exe` (or pin the generated `.lnk` shortcut to your taskbar).
2. Optional headless self-test (verifies embedded icons, path & `GEMINI_HUB_DATA_DIR` resolution, health probe, and Hub PID matching):

```powershell
.\tray-launcher\GeminiHubLauncher.exe --self-test --out "$env:TEMP\tray-selftest.json"
Get-Content "$env:TEMP\tray-selftest.json"
```

## Source Layout (Source-Only)

- `src/Program.cs`: Tray app, process lifecycle manager, Hub & `GEMINI_HUB_DATA_DIR` discovery, `--self-test`
- `src/IconGen.cs`: Multi-resolution (16–256px) 3-state `.ico` generator
- `build.ps1`: Native Windows `csc.exe` build script
- `.gitignore`: Excludes all local build outputs and runtime files (`*.exe`, `*.lnk`, `assets/`, `logs/`, `launcher-config.json`)
- `README.md` / `README_EN.md`: Bilingual documentation
