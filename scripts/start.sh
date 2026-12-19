#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
HUB_DIR="${ROOT_DIR}/hub"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js 20+ is required. Install via Homebrew (brew install node) or https://nodejs.org"
  exit 1
fi

if [ ! -d "${HUB_DIR}/node_modules" ]; then
  echo "[setup] Installing hub dependencies..."
  (cd "${HUB_DIR}" && npm ci --omit=dev)
fi

if [ $# -gt 0 ]; then
  exec node "${HUB_DIR}/run-all.mjs" "$@"
fi

echo "============================================================"
echo " Gemini Local Master Hub — Cross-Platform Launcher"
echo "============================================================"
echo "  [1] Tailscale Funnel (Recommended: free permanent *.ts.net HTTPS, no domain needed)"
echo "  [2] Cloudflare Quick Tunnel (Instant temporary trycloudflare.com URL)"
echo "  [3] Cloudflare Named Tunnel (Your own domain via tunnel-config.yml)"
echo "  [4] Local Only + Admin Console (127.0.0.1:28790 & 127.0.0.1:28791)"
echo "  [5] ngrok HTTPS Tunnel (Requires ngrok in PATH)"
echo ""
read -r -p "Select tunnel mode [1-5] (default 1): " choice || choice="1"
choice="${choice:-1}"

case "${choice}" in
  1) MODE="--tailscale" ;;
  2) MODE="--quick" ;;
  3) MODE="--named" ;;
  4) MODE="--local" ;;
  5) MODE="--ngrok" ;;
  *) MODE="--tailscale" ;;
esac

echo "[launch] Starting Gemini Local Master Hub (${MODE} --open-ui)..."
exec node "${HUB_DIR}/run-all.mjs" "${MODE}" --open-ui
