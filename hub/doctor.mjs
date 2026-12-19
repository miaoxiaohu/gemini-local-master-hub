import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function checkBinary(candidates = []) {
  const probeCmd = process.platform === "win32" ? "where.exe" : "which";
  for (const c of candidates) {
    if (!c) continue;
    if (path.isAbsolute(c)) {
      if (fs.existsSync(c)) return c;
      continue;
    }
    try {
      const r = spawnSync(probeCmd, [c], { encoding: "utf8", windowsHide: true, timeout: 3000 });
      if (r.status === 0 && r.stdout.trim()) {
        return r.stdout.trim().split(/\r?\n/)[0].trim();
      }
    } catch {}
  }
  return null;
}

async function probeJson(url, timeoutMs = 1200) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, data: await res.json() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function probeHttpOk(url, timeoutMs = 1200) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function runDoctor({ dataDir = process.cwd(), rootDir = dataDir } = {}) {
  const checks = [];
  const add = (name, level, detail) => checks.push({ name, level, detail });

  // 1. Node.js version
  const nodeVer = process.versions.node;
  const major = Number(nodeVer.split(".")[0]);
  add("node", major >= 20 ? "OK" : "FAIL", `v${nodeVer} (requires >=20.0.0)`);

  // 2. Config
  const cfgPath = path.join(String(dataDir || process.cwd()), "config.json");
  let cfg = {};
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("config.json root must be a JSON object");
      }
      cfg = parsed;
      add("config", "OK", `loaded (${cfgPath}), authMode=${cfg.authMode || "legacy"}, profile=${cfg.securityProfile || "power"}, pauseWrites=${Boolean(cfg.pauseWrites)}`);
    } catch (err) {
      cfg = {};
      add("config", "FAIL", `invalid JSON in ${cfgPath}: ${err?.message || err}`);
    }
  } else {
    add("config", "WARN", `missing ${cfgPath} (run setup or start hub once to generate)`);
  }

  const port = cfg.port || 28790;
  const adminPort = cfg.adminPort || (port + 1);

  // 3. Hub /health & Admin Console
  const health = await probeJson(`http://127.0.0.1:${port}/health`);
  if (health.ok && health.data?.ok) {
    add("hub_health", "OK", `listening on :${port} (v${health.data.version}, platform=${health.data.platform})`);
  } else {
    add("hub_health", "WARN", `not reachable on http://127.0.0.1:${port}/health (${health.error || "offline"})`);
  }

  if (cfg.disableAdminConsole) {
    add("admin_console", "OK", "disabled via config.disableAdminConsole=true");
  } else {
    const adminHealth = await probeHttpOk(`http://127.0.0.1:${adminPort}/`);
    add("admin_console", adminHealth.ok ? "OK" : "WARN", adminHealth.ok ? `listening on http://127.0.0.1:${adminPort}` : `not reachable on :${adminPort}`);
  }

  // 4. Tunnels
  const binDir = path.join(rootDir || dataDir, "bin");
  const dataBinDir = path.join(dataDir, "bin");
  const cfBin = checkBinary([
    path.join(binDir, "cloudflared.exe"),
    path.join(binDir, "cloudflared"),
    path.join(dataBinDir, "cloudflared.exe"),
    path.join(dataBinDir, "cloudflared"),
    "cloudflared",
    "cloudflared.exe"
  ]);
  const tsBin = checkBinary([
    "tailscale",
    "tailscale.exe",
    ...(process.platform === "win32"
      ? [
          path.join(process.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe"),
          path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Tailscale", "tailscale.exe"),
          path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Tailscale", "tailscale.exe")
        ]
      : [
          "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
          "/opt/homebrew/bin/tailscale",
          "/usr/local/bin/tailscale"
        ])
  ]);
  const ngBin = checkBinary(["ngrok", "ngrok.exe"]);
  const urlFile = path.join(dataDir, "current-public-url.txt");
  const tunnelCfg = path.join(dataDir, "tunnel-config.yml");
  const ngrokApi = await probeJson("http://127.0.0.1:4040/api/tunnels", 600);
  const activeNgrokUrl = ngrokApi.ok ? (ngrokApi.data?.tunnels?.find((t) => /^https:/i.test(t.public_url))?.public_url || null) : null;
  add(
    "tunnels",
    (cfBin || tsBin || ngBin) ? "OK" : "WARN",
    `tailscale=${tsBin ? "yes" : "no"}, cloudflared=${cfBin ? "yes" : "no"}, ngrok=${ngBin ? "yes" : "no"}${activeNgrokUrl ? `, activeNgrok=${activeNgrokUrl}` : ""}${fs.existsSync(tunnelCfg) ? ", namedCfg=yes" : ""}${fs.existsSync(urlFile) ? ", urlFile=yes" : ""}`
  );

  // 5. Chrome CDP 9222
  const cdp = await probeJson("http://127.0.0.1:9222/json/version", 600);
  if (cdp.ok) {
    add("chrome_cdp", "OK", `127.0.0.1:9222 (${cdp.data?.Browser || "Chrome"})`);
  } else {
    add("chrome_cdp", "WARN", "127.0.0.1:9222 not open (browser_devtools will auto-launch dedicated profile when needed)");
  }

  // 6. Enabled agents
  const agents = cfg.agents && typeof cfg.agents === "object" ? cfg.agents : {};
  const enabledIds = Object.entries(agents).filter(([, v]) => v?.enabled).map(([k]) => k);
  const setupHint = process.platform === "win32" ? "scripts/setup.ps1 -ScanAgents" : "scripts/setup.sh";
  add("agents", "OK", enabledIds.length ? `enabled: ${enabledIds.join(", ")}` : `none enabled yet (configure via Admin Console or ${setupHint})`);

  const hasFail = checks.some((c) => c.level === "FAIL");
  return { ok: !hasFail, rootDir: rootDir || null, dataDir, checks };
}

const RULE_START = "<!-- GEMINI-LOCAL-MASTER-HUB:START -->";
const RULE_END = "<!-- GEMINI-LOCAL-MASTER-HUB:END -->";

export function buildAgentRuleContent({ mention = "GeminiHub", lang = "zh", agent = "antigravity" } = {}) {
  const app = String(mention || "GeminiHub").trim();
  const isZh = String(lang || "zh").toLowerCase().startsWith("zh");
  const body = isZh
    ? [
        `## Gemini Local Master Hub 使用规范（\`@${app}\`）`,
        "",
        `- **按需激活**：在 Gemini Web/Desktop 中通过 \`@${app}\` 挂载本地工具。`,
        "- **批量优先**：读多文件用 `batch_read`、多检索用 `batch_search`、多改码用 `batch_edit(rollbackOnFail=true)`。",
        "- **安全边界**：切勿读取/输出 `.ssh`、`config.json`、`oauth-state.json` 等凭证；长耗时任务用异步 `wait_task` 轮询。",
        "- **故障恢复**：若远程改码验证失败或需要回退，调用 `fs_manage(action='list_checkpoints' | 'restore_checkpoint')`。"
      ].join("\n")
    : [
        `## Gemini Local Master Hub Delegation Rule (\`@${app}\`)`,
        "",
        `- **Activation**: Reference \`@${app}\` in Gemini Web/Desktop to enable local MCP tools.`,
        "- **Batch First**: Prefer `batch_read`, `batch_search`, and `batch_edit(rollbackOnFail=true)` to save context and verify edits.",
        "- **Safety Boundaries**: Never read or expose `.ssh`, `config.json`, or `oauth-state.json`; use `wait_task` for long-running jobs.",
        "- **Recovery**: Use `fs_manage(action='list_checkpoints' | 'restore_checkpoint')` to inspect or roll back recent edits."
      ].join("\n");

  if (agent === "antigravity") {
    return `---\ntrigger: always_on\n---\n\n${body}\n`;
  }
  if (agent === "cursor") {
    return `---\ndescription: Gemini Local Master Hub usage & safety rules\nalwaysApply: true\n---\n\n${body}\n`;
  }
  return `${RULE_START}\n${body}\n${RULE_END}\n`;
}

export function installAgentRule({
  agent = "antigravity",
  mention = "GeminiHub",
  lang = "zh",
  scope = "global",
  projectDir = process.cwd(),
  userHome = os.homedir(),
  dryRun = false,
  outputPath = ""
} = {}) {
  const normAgent = String(agent || "antigravity").toLowerCase();
  if (!["antigravity", "claude", "cursor"].includes(normAgent)) {
    throw new Error(`Unsupported agent "${agent}". Expected: antigravity | claude | cursor`);
  }

  let targetFile = outputPath ? path.resolve(outputPath) : "";
  if (!targetFile) {
    if (normAgent === "antigravity") {
      targetFile = scope === "project"
        ? path.join(projectDir, ".gemini", "rules", "gemini-hub.md")
        : path.join(userHome, ".gemini", "config", "rules", "gemini-hub.md");
    } else if (normAgent === "claude") {
      targetFile = scope === "project"
        ? path.join(projectDir, "CLAUDE.md")
        : path.join(userHome, ".claude", "CLAUDE.md");
    } else {
      targetFile = path.join(projectDir, ".cursor", "rules", "gemini-hub.mdc");
    }
  }

  const snippet = buildAgentRuleContent({ mention, lang, agent: normAgent });
  let finalContent = snippet;

  if (normAgent === "claude" && fs.existsSync(targetFile)) {
    const existing = fs.readFileSync(targetFile, "utf8");
    const startIdx = existing.indexOf(RULE_START);
    const endIdx = existing.indexOf(RULE_END);
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      finalContent = existing.slice(0, startIdx) + snippet.trimEnd() + existing.slice(endIdx + RULE_END.length);
    } else {
      finalContent = existing.trimEnd() + "\n\n" + snippet;
    }
  }

  if (!dryRun) {
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, finalContent, "utf8");
  }

  const effectiveScope = normAgent === "cursor" ? "project" : scope;
  return { ok: true, agent: normAgent, scope: effectiveScope, dryRun, targetFile, bytes: Buffer.byteLength(finalContent, "utf8") };
}
