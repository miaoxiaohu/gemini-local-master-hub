#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
HUB_DIR="${ROOT_DIR}/hub"
DATA_DIR="${GEMINI_HUB_DATA_DIR:-${HUB_DIR}}"
CONFIG_PATH="${DATA_DIR}/config.json"

echo "=== Gemini Local Master Hub — macOS / Linux Setup ==="

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js 20+ not found. Please install Node.js 20+ first."
  exit 1
fi
NODE_MAJOR="$(node -p "parseInt(process.versions.node.split('.')[0], 10)")"
if [ "${NODE_MAJOR}" -lt 20 ]; then
  echo "[ERROR] Node.js 20+ is required (detected $(node -v)). Please upgrade Node.js."
  exit 1
fi
echo "[OK] Node.js: $(node -v)"

echo "[1/3] Installing npm dependencies..."
(cd "${HUB_DIR}" && npm ci --omit=dev)

if [ ! -f "${CONFIG_PATH}" ]; then
  mkdir -p "${DATA_DIR}"
  CONFIG_PATH="${CONFIG_PATH}" node -e '
    const fs = require("fs"), os = require("os"), crypto = require("crypto");
    const home = process.env.HOME || os.homedir() || process.cwd();
    const cfg = {
      host: "127.0.0.1",
      port: 28790,
      adminPort: 28791,
      secretPath: "/mcp-" + crypto.randomBytes(16).toString("hex"),
      bearerToken: crypto.randomBytes(24).toString("hex"),
      requireBearerHeader: false,
      authMode: "legacy",
      secretShield: true,
      sensitivePathGuard: true,
      readOnlyMode: false,
      disableShell: false,
      allowAllPaths: false,
      allowedRoots: [home],
      defaultWorkspaceDir: home,
      defaultCwd: home,
      tunnelMode: "",
      agents: {},
      chromeDevtoolsBrowserUrl: "auto",
      maxOutputChars: 32000
    };
    fs.writeFileSync(process.env.CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    console.log("[OK] Created initial config at " + process.env.CONFIG_PATH);
  '
else
  echo "[OK] Keeping existing ${CONFIG_PATH}"
fi

echo "[2/3] Scanning locally installed CLI agents..."
node -e '
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const presets = [
  { id: "agy", cmds: ["agy"] },
  { id: "gemini", cmds: ["gemini"] },
  { id: "claude", cmds: ["claude"] },
  { id: "codex", cmds: ["codex"] },
  { id: "cline", cmds: ["cline-cli", "cline"] },
  { id: "opencode", cmds: ["opencode"] },
  { id: "aider", cmds: ["aider"] },
  { id: "dsh", cmds: ["dsh"] }
];
const extraDirs = ["/opt/homebrew/bin","/usr/local/bin","/usr/bin", path.join(process.env.HOME||"",".local","bin"), path.join(process.env.HOME||"",".npm-global","bin")];
for (const { id, cmds } of presets) {
  let found = "";
  for (const cmd of cmds) {
    const r = spawnSync("which", [cmd], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) { found = r.stdout.trim().split("\n")[0]; break; }
    for (const d of extraDirs) {
      const p = path.join(d, cmd);
      if (fs.existsSync(p)) { found = p; break; }
    }
    if (found) break;
  }
  console.log(`  - ${id.padEnd(10)} : ${found ? "INSTALLED (" + found + ")" : "not installed"}`);
}
'

echo "[3/3] Checking tunnel tools..."
if command -v tailscale >/dev/null 2>&1 || [ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]; then
  echo "  [OK] tailscale found (recommended for free permanent HTTPS via Tailscale Funnel)"
else
  echo "  [INFO] tailscale not found (install from https://tailscale.com for free permanent HTTPS)"
fi
command -v cloudflared >/dev/null 2>&1 && echo "  [OK] cloudflared found" || echo "  [INFO] cloudflared not found (optional)"
command -v ngrok >/dev/null 2>&1 && echo "  [OK] ngrok found" || echo "  [INFO] ngrok not found (optional)"

echo ""
echo "Setup complete! Start with:"
echo "  bash scripts/start.sh                # Interactive tunnel picker + Admin Console"
echo "  node hub/run-all.mjs --tailscale --open-ui"
echo "  node hub/server.mjs --stdio          # Standard stdio MCP for Claude/Cursor/VS Code"
echo ""
echo "Tip: Enable/disable local agents & security policies visually in Admin Console (http://127.0.0.1:28791)."
