import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const HOME_DIR = process.env.USERPROFILE || process.env.HOME || "";
const LOCAL_APPDATA = process.env.LOCALAPPDATA || (HOME_DIR ? path.join(HOME_DIR, "AppData", "Local") : "");
const APPDATA_DIR = process.env.APPDATA || (HOME_DIR ? path.join(HOME_DIR, "AppData", "Roaming") : "");
const HUB_DIR = path.resolve(import.meta.dirname);
const DEFAULT_USER_DATA_DIR = path.join(HOME_DIR || os.tmpdir(), ".cache", "gemini-hub-chrome-profile");

function getDevtoolsScriptCandidates() {
  const list = [];
  const pushPkgCandidates = (baseNodeModulesDir) => {
    if (!baseNodeModulesDir) return;
    list.push(
      path.join(baseNodeModulesDir, "chrome-devtools-mcp", "build", "src", "index.js"),
      path.join(baseNodeModulesDir, "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js")
    );
  };
  if (HOME_DIR) {
    list.push(
      path.join(HOME_DIR, ".gemini", "config", "mcp-chrome-devtools", "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js"),
      path.join(HOME_DIR, ".gemini", "config", "mcp-chrome-devtools", "node_modules", "chrome-devtools-mcp", "build", "src", "index.js")
    );
  }
  pushPkgCandidates(path.join(HUB_DIR, "node_modules"));
  if (APPDATA_DIR) {
    pushPkgCandidates(path.join(APPDATA_DIR, "npm", "node_modules"));
  }
  const npmPrefix = String(process.env.npm_config_prefix || "").trim();
  if (npmPrefix) {
    pushPkgCandidates(path.join(npmPrefix, "lib", "node_modules"));
    pushPkgCandidates(path.join(npmPrefix, "node_modules"));
  }
  if (process.platform !== "win32") {
    pushPkgCandidates("/usr/local/lib/node_modules");
    pushPkgCandidates("/opt/homebrew/lib/node_modules");
    if (HOME_DIR) {
      pushPkgCandidates(path.join(HOME_DIR, ".npm-global", "lib", "node_modules"));
      pushPkgCandidates(path.join(HOME_DIR, ".local", "lib", "node_modules"));
    }
  }
  return list;
}

function findDefaultDevtoolsScript() {
  const candidates = getDevtoolsScriptCandidates();
  return candidates.find((p) => fs.existsSync(p)) || candidates[0] || "";
}

export function findLocalChromeExecutable(preferredPath = "", channel = "stable") {
  const preferred = String(preferredPath || "").trim();
  if (preferred && fs.existsSync(preferred)) return preferred;
  const ch = normalizeChromeChannel(channel) || "stable";
  let candidates = [];
  if (process.platform === "win32") {
    const folder = ch === "canary" ? "Chrome SxS" : (ch === "beta" ? "Chrome Beta" : (ch === "dev" ? "Chrome Dev" : "Chrome"));
    candidates = [
      `C:\\Program Files\\Google\\${folder}\\Application\\chrome.exe`,
      `C:\\Program Files (x86)\\Google\\${folder}\\Application\\chrome.exe`,
      LOCAL_APPDATA ? path.join(LOCAL_APPDATA, "Google", folder, "Application", "chrome.exe") : ""
    ];
  } else if (process.platform === "darwin") {
    const appName = ch === "canary" ? "Google Chrome Canary.app" : (ch === "beta" ? "Google Chrome Beta.app" : (ch === "dev" ? "Google Chrome Dev.app" : "Google Chrome.app"));
    const binName = appName.replace(/\.app$/, "");
    candidates = [`/Applications/${appName}/Contents/MacOS/${binName}`];
  } else {
    candidates = ch === "beta"
      ? ["/usr/bin/google-chrome-beta", "/usr/bin/chromium"]
      : (ch === "dev" || ch === "canary")
        ? ["/usr/bin/google-chrome-unstable", "/usr/bin/chromium"]
        : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  }
  return candidates.filter(Boolean).find((p) => fs.existsSync(p)) || "";
}

function normalizeChromeChannel(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (!v) return "";
  if (v === "chrome" || v === "google-chrome" || v === "google chrome") return "stable";
  return v;
}

let client = null;
let transport = null;
let connectingPromise = null;
let connectedVersion = null;
let configuredScript = findDefaultDevtoolsScript();
let configuredNode = process.execPath || "node";
let configuredBrowserUrl = "auto";
let configuredWsEndpoint = "";
let configuredAutoConnect = false;
let configuredChannel = "stable";
let configuredExecutablePath = findLocalChromeExecutable();
let configuredFallbackToLaunch = true;
let configuredUserDataDir = DEFAULT_USER_DATA_DIR;
let configuredIsolated = false;
let configuredPageIdRouting = false;
let activeAttachMode = "disconnected";
let activeAttachedUrl = null;
let recentStderr = "";
const clientPageBindings = new Map();
let lastActiveDevtoolsClient = null;

const PAGE_SCOPED_TOOLS = new Set([
  "navigate_page", "take_snapshot", "take_screenshot", "click", "hover", "drag",
  "fill", "fill_form", "type_text", "press_key", "upload_file", "evaluate_script",
  "list_console_messages", "get_console_message", "list_network_requests",
  "get_network_request", "wait_for", "handle_dialog", "emulate", "resize_page",
  "get_css_styles", "lighthouse_audit", "performance_start_trace",
  "performance_stop_trace", "take_heapsnapshot", "set_logpoints",
  "screencast_start", "screencast_stop"
]);

function extractPageIdFromResult(res) {
  const txt = (res?.content || []).map((c) => c?.text || "").join("\n");
  const selMatch = txt.match(/(?:^|\n)\s*(\d+):\s+[^\n]*\[selected\]/i);
  if (selMatch) return Number(selMatch[1]);
  const idMatch = txt.match(/pageId["']?\s*[:=]\s*(\d+)/i);
  if (idMatch) return Number(idMatch[1]);
  return null;
}

export function configureDevtoolsBridge(scriptPathOrOpts, nodeExe) {
  if (scriptPathOrOpts && typeof scriptPathOrOpts === "object") {
    const o = scriptPathOrOpts;
    if (typeof o.scriptPath === "string") {
      configuredScript = o.scriptPath.trim() || findDefaultDevtoolsScript();
    }
    if (typeof o.nodeExe === "string" && o.nodeExe.trim()) configuredNode = o.nodeExe.trim();
    if (typeof o.wsEndpoint === "string") {
      configuredWsEndpoint = o.wsEndpoint.trim();
    } else if (typeof o.browserUrl === "string" && o.browserUrl.trim()) {
      // Explicit browserUrl without wsEndpoint clears any stale wsEndpoint override
      configuredWsEndpoint = "";
    }
    if (typeof o.browserUrl === "string") configuredBrowserUrl = o.browserUrl.trim();
    if (typeof o.autoConnect === "boolean") configuredAutoConnect = o.autoConnect;
    if (typeof o.channel === "string") configuredChannel = normalizeChromeChannel(o.channel) || "stable";
    if (typeof o.executablePath === "string") {
      configuredExecutablePath = findLocalChromeExecutable(o.executablePath, configuredChannel);
    } else if (!configuredExecutablePath) {
      configuredExecutablePath = findLocalChromeExecutable("", configuredChannel);
    }
    if (typeof o.fallbackToLaunch === "boolean") configuredFallbackToLaunch = o.fallbackToLaunch;
    if (typeof o.userDataDir === "string") {
      configuredUserDataDir = o.userDataDir.trim() || DEFAULT_USER_DATA_DIR;
    }
    if (typeof o.isolated === "boolean") configuredIsolated = o.isolated;
    if (typeof o.pageIdRouting === "boolean") configuredPageIdRouting = o.pageIdRouting;
    return;
  }
  if (typeof scriptPathOrOpts === "string" && scriptPathOrOpts.trim()) {
    configuredScript = scriptPathOrOpts.trim();
  }
  if (typeof nodeExe === "string" && nodeExe.trim()) {
    configuredNode = nodeExe.trim();
  }
}

export function getDevtoolsStatus() {
  const effectiveScript = (configuredScript && fs.existsSync(configuredScript))
    ? configuredScript
    : findDefaultDevtoolsScript();
  const effectiveChrome = findLocalChromeExecutable(configuredExecutablePath, configuredChannel);
  return {
    scriptPath: effectiveScript,
    scriptExists: Boolean(effectiveScript) && fs.existsSync(effectiveScript),
    chromePath: effectiveChrome,
    chromeExists: Boolean(effectiveChrome) && fs.existsSync(effectiveChrome),
    configuredChannel,
    connected: Boolean(client),
    serverVersion: connectedVersion,
    attachMode: activeAttachMode,
    attachedUrl: activeAttachedUrl,
    clientPageBindings: Object.fromEntries(clientPageBindings.entries()),
    configuredBrowserUrl,
    configuredWsEndpoint: Boolean(configuredWsEndpoint),
    configuredAutoConnect,
    configuredUserDataDir,
    configuredIsolated
  };
}

function resetClient() {
  const oldTransport = transport;
  client = null;
  transport = null;
  connectedVersion = null;
  activeAttachMode = "disconnected";
  activeAttachedUrl = null;
  clientPageBindings.clear();
  lastActiveDevtoolsClient = null;
  if (oldTransport) {
    oldTransport.close().catch(() => {});
  }
}

async function probeChromeDebugUrl(browserUrl, timeoutMs = 500) {
  const rawUrl = String(browserUrl || "");
  let end = rawUrl.length;
  while (end > 0 && rawUrl[end - 1] === "/") end--;
  const base = rawUrl.slice(0, end);
  if (!/^https?:\/\//i.test(base)) return null;
  try {
    const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && (data.webSocketDebuggerUrl || data.Browser)) {
      return { base, browser: data.Browser || "Chrome", ws: data.webSocketDebuggerUrl || null };
    }
  } catch {}
  return null;
}

function getChromeActivePortPath(channel = "stable") {
  const ch = normalizeChromeChannel(channel) || "stable";
  if (process.platform === "win32") {
    const base = LOCAL_APPDATA || (HOME_DIR ? path.join(HOME_DIR, "AppData", "Local") : "");
    const folder = ch === "canary" ? "Chrome SxS" : (ch === "beta" ? "Chrome Beta" : (ch === "dev" ? "Chrome Dev" : "Chrome"));
    return base ? path.join(base, "Google", folder, "User Data", "DevToolsActivePort") : "";
  }
  if (process.platform === "darwin") {
    const folder = ch === "canary" ? "Chrome Canary" : (ch === "beta" ? "Chrome Beta" : (ch === "dev" ? "Chrome Dev" : "Chrome"));
    return HOME_DIR ? path.join(HOME_DIR, "Library", "Application Support", "Google", folder, "DevToolsActivePort") : "";
  }
  const folder = ch === "beta" ? "google-chrome-beta" : (ch === "dev" || ch === "canary" ? "google-chrome-unstable" : "google-chrome");
  return HOME_DIR ? path.join(HOME_DIR, ".config", folder, "DevToolsActivePort") : "";
}

function testLoopbackPort(port, timeoutMs = 250) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return resolve(false);
    const sock = net.createConnection({ host: "127.0.0.1", port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

async function probeAutoConnectReady(channel = "stable") {
  const portFile = getChromeActivePortPath(channel);
  if (!portFile || !fs.existsSync(portFile)) {
    return { ready: false, reason: "DevToolsActivePort not found", portFile };
  }
  try {
    const lines = fs.readFileSync(portFile, "utf8").trim().split(/\r?\n/);
    const port = Number.parseInt(lines[0] || "", 10);
    if (!Number.isInteger(port) || port <= 0) {
      return { ready: false, reason: "Invalid port in DevToolsActivePort", portFile };
    }
    const listening = await testLoopbackPort(port, 300);
    return listening
      ? { ready: true, port, portFile }
      : { ready: false, reason: `Port ${port} in DevToolsActivePort is not listening (Chrome may be closed)`, portFile };
  } catch (err) {
    return { ready: false, reason: err?.message || "Cannot read DevToolsActivePort", portFile };
  }
}

async function resolveDevtoolsArgs({ forceIsolated = false } = {}) {
  const args = [configuredScript, "--no-usage-statistics"];
  if (!configuredPageIdRouting) {
    args.push("--no-page-id-routing");
  }

  if (!forceIsolated && configuredWsEndpoint) {
    args.push("--wsEndpoint", configuredWsEndpoint);
    return { args, attachMode: "wsEndpoint", attachedUrl: configuredWsEndpoint };
  }

  if (!forceIsolated && configuredBrowserUrl && configuredBrowserUrl.toLowerCase() !== "auto") {
    const probed = await probeChromeDebugUrl(configuredBrowserUrl, 700);
    if (probed) {
      args.push("--browserUrl", probed.base);
      return { args, attachMode: "browserUrl", attachedUrl: probed.base };
    }
    if (!configuredFallbackToLaunch) {
      args.push("--browserUrl", configuredBrowserUrl);
      return { args, attachMode: "browserUrl-unverified", attachedUrl: configuredBrowserUrl };
    }
    console.error(`[devtools-bridge] Debug endpoint ${configuredBrowserUrl} not reachable; falling back to default launch.`);
  } else if (!forceIsolated && configuredBrowserUrl.toLowerCase() === "auto") {
    const probed9222 = await probeChromeDebugUrl("http://127.0.0.1:9222", 400);
    if (probed9222) {
      args.push("--browserUrl", probed9222.base);
      return { args, attachMode: "auto-9222", attachedUrl: probed9222.base };
    }
  }

  if (!forceIsolated && configuredAutoConnect) {
    const autoProbe = await probeAutoConnectReady(configuredChannel);
    if (autoProbe.ready || !configuredFallbackToLaunch) {
      args.push("--autoConnect");
      if (configuredChannel) args.push("--channel", configuredChannel);
      return { args, attachMode: "autoConnect", attachedUrl: autoProbe.ready ? `http://127.0.0.1:${autoProbe.port}` : null };
    }
    console.error(`[devtools-bridge] Daily Chrome autoConnect not ready (${autoProbe.reason}); falling back to dedicated Chrome profile.`);
  }

  const effectiveChrome = findLocalChromeExecutable(configuredExecutablePath, configuredChannel);
  if (effectiveChrome && (!configuredChannel || configuredChannel === "stable")) {
    args.push("--executablePath", effectiveChrome);
  } else if (configuredChannel) {
    args.push("--channel", configuredChannel);
  }
  if (forceIsolated || configuredIsolated) {
    args.push("--isolated");
    return { args, attachMode: "launched-isolated", attachedUrl: null };
  }
  if (configuredUserDataDir) {
    args.push("--userDataDir", configuredUserDataDir);
  }
  return { args, attachMode: "launched", attachedUrl: null };
}

let connectGeneration = 0;
let devtoolsCallQueue = Promise.resolve();

async function ensureConnected({ forceIsolated = false } = {}) {
  if (forceIsolated && client && activeAttachMode !== "launched-isolated") {
    resetClient();
  }
  if (client) return client;
  if (connectingPromise) return connectingPromise;

  const myGen = ++connectGeneration;
  const p = (async () => {
    if (!configuredScript || !fs.existsSync(configuredScript)) {
      const autoFound = findDefaultDevtoolsScript();
      if (autoFound && fs.existsSync(autoFound)) {
        configuredScript = autoFound;
      }
    }
    if (!configuredScript || !fs.existsSync(configuredScript)) {
      throw new Error(
        `chrome-devtools-mcp script not found (checked: ${configuredScript}). Install via "npm install -g chrome-devtools-mcp" or "cd hub && npm install chrome-devtools-mcp", or set chromeDevtoolsScript in hub/config.json.`
      );
    }

    const { args, attachMode, attachedUrl } = await resolveDevtoolsArgs({ forceIsolated });
    recentStderr = "";
    const nextTransport = new StdioClientTransport({
      command: configuredNode,
      args,
      env: { ...process.env },
      stderr: "pipe"
    });
    if (nextTransport.stderr) {
      nextTransport.stderr.on("data", (chunk) => {
        recentStderr = (recentStderr + chunk.toString("utf8")).slice(-2048);
      });
    }

    const nextClient = new Client(
      { name: "gemini-local-master-hub-devtools-bridge", version: "1.1.0" },
      { capabilities: {} }
    );

    nextTransport.onclose = () => {
      if (transport === nextTransport) {
        client = null;
        transport = null;
        connectedVersion = null;
        activeAttachMode = "disconnected";
        activeAttachedUrl = null;
        clientPageBindings.clear();
        lastActiveDevtoolsClient = null;
      }
    };
    nextTransport.onerror = (err) => {
      console.error("[devtools-bridge] transport error:", err?.message || err);
    };

    try {
      await nextClient.connect(nextTransport);
    } catch (connectErr) {
      nextTransport.close().catch(() => {});
      const stderrNote = recentStderr.trim() ? ` | stderr: ${recentStderr.trim().slice(-600)}` : "";
      throw new Error(`${connectErr?.message || connectErr}${stderrNote}`);
    }
    if (myGen !== connectGeneration) {
      nextTransport.close().catch(() => {});
      throw new Error("DevTools connection superseded by reconnect.");
    }
    client = nextClient;
    transport = nextTransport;
    connectedVersion = nextClient.getServerVersion?.()?.version || "unknown";
    activeAttachMode = attachMode;
    activeAttachedUrl = attachedUrl;
    console.error(`[devtools-bridge] Connected to chrome-devtools-mcp ${connectedVersion} (mode=${attachMode}${attachedUrl ? `, url=${attachedUrl}` : ""})`);
    return client;
  })();
  connectingPromise = p;

  try {
    return await p;
  } catch (err) {
    if (myGen === connectGeneration) resetClient();
    throw err;
  } finally {
    if (connectingPromise === p) connectingPromise = null;
  }
}

export async function reconnectDevtoolsBridge(overrideOpts = {}) {
  if (overrideOpts && typeof overrideOpts === "object") {
    configureDevtoolsBridge(overrideOpts);
  }
  connectGeneration += 1;
  connectingPromise = null;
  resetClient();
  await ensureConnected();
  return getDevtoolsStatus();
}

function stripUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function isProfileLockError(text) {
  const lower = String(text || "").toLowerCase();
  if (lower.includes("use --isolated")) return true;
  const idx = lower.indexOf("already running");
  if (idx === -1) return false;
  const tail = lower.slice(idx + "already running".length);
  return (
    tail.includes("profile") ||
    tail.includes("user-data-dir") ||
    tail.includes("userdatadir") ||
    tail.includes("user-datadir") ||
    tail.includes("userdata-dir")
  );
}

export async function callDevtoolsTool(toolName, rawArgs = {}, timeoutMs = 60000, { clientId = "" } = {}) {
  const runSerialized = async () => callDevtoolsToolInner(toolName, rawArgs, timeoutMs, { clientId });
  const prev = devtoolsCallQueue;
  let release;
  devtoolsCallQueue = new Promise((r) => { release = r; });
  await prev;
  try {
    return await runSerialized();
  } finally {
    release();
  }
}

async function callDevtoolsToolInner(toolName, rawArgs = {}, timeoutMs = 60000, { clientId = "" } = {}) {
  const cleanArgs = stripUndefined(rawArgs);
  const who = String(clientId || "").trim();
  const invokeOnce = async (forceIsolated = false) => {
    const c = await ensureConnected({ forceIsolated });
    if (
      who &&
      PAGE_SCOPED_TOOLS.has(toolName) &&
      lastActiveDevtoolsClient &&
      lastActiveDevtoolsClient !== who &&
      clientPageBindings.has(who)
    ) {
      const boundPageId = clientPageBindings.get(who);
      try {
        const selRes = await c.callTool({ name: "select_page", arguments: { pageId: boundPageId } }, undefined, { timeout: 8000 });
        if (selRes?.isError) {
          clientPageBindings.delete(who);
          return {
            content: [{ type: "text", text: `[browser_devtools] Bound pageId ${boundPageId} for client "${who}" could not be re-selected (tab may have closed). Call list_pages / select_page to choose a valid tab before retrying.` }],
            isError: true
          };
        }
      } catch (err) {
        clientPageBindings.delete(who);
        return {
          content: [{ type: "text", text: `[browser_devtools] Failed to confirm bound pageId ${boundPageId} for client "${who}": ${err?.message || err}. Aborting to avoid acting on another client's tab.` }],
          isError: true
        };
      }
    }
    const res = await c.callTool(
      { name: toolName, arguments: cleanArgs },
      undefined,
      { timeout: timeoutMs }
    );
      const rawContent = Array.isArray(res.content) && res.content.length > 0
        ? res.content
        : [{ type: "text", text: JSON.stringify(res) }];
      const dtTextParts = [];
      const dtNonText = [];
      for (const item of rawContent) {
        if (item?.type === "text" && typeof item.text === "string") {
          if (item.text.length > 0) dtTextParts.push(item.text);
        } else if (item) {
          dtNonText.push(item);
        }
      }
      const mergedDt = [
        ...(dtTextParts.length ? [{ type: "text", text: dtTextParts.join("\n\n") }] : []),
        ...dtNonText
      ];
      const wrapped = {
        content: mergedDt.length ? mergedDt : [{ type: "text", text: "" }],
        ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
        isError: Boolean(res.isError)
      };
    if (who && !wrapped.isError) {
      lastActiveDevtoolsClient = who;
      if (toolName === "select_page" && cleanArgs.pageId !== undefined) {
        clientPageBindings.set(who, Number(cleanArgs.pageId));
      } else if (toolName === "new_page") {
        const pid = extractPageIdFromResult(wrapped);
        if (pid !== null) clientPageBindings.set(who, pid);
      } else if (toolName === "close_page" && cleanArgs.pageId !== undefined) {
        for (const [k, v] of clientPageBindings.entries()) {
          if (v === Number(cleanArgs.pageId)) clientPageBindings.delete(k);
        }
      }
    }
    return wrapped;
  };

  try {
    const first = await invokeOnce(false);
    if (first.isError && activeAttachMode === "launched") {
      const firstText = first.content.map((item) => item?.text || "").join("\n");
      if (isProfileLockError(firstText)) {
        console.error("[devtools-bridge] Chrome profile locked; resetting bridge and retrying once with --isolated...");
        resetClient();
        return await invokeOnce(true);
      }
    }
    return first;
  } catch (err) {
    const msg = err?.message || String(err);
    const wasNonIsolatedLaunch = activeAttachMode === "launched";
    const stderrNote = recentStderr.trim() ? ` | stderr: ${recentStderr.trim().slice(-400)}` : "";
    if (wasNonIsolatedLaunch && isProfileLockError(`${msg}\n${recentStderr}`)) {
      try {
        console.error("[devtools-bridge] Chrome profile locked (exception); resetting bridge and retrying once with --isolated...");
        resetClient();
        return await invokeOnce(true);
      } catch (retryErr) {
        const retryMsg = retryErr?.message || String(retryErr);
        const retryStderr = recentStderr.trim() ? ` | stderr: ${recentStderr.trim().slice(-400)}` : "";
        resetClient();
        return {
          content: [{ type: "text", text: `[devtools-bridge error calling ${toolName} after --isolated retry] ${retryMsg}${retryStderr}` }],
          isError: true
        };
      }
    }
    if (/closed|EPIPE|EOF|not connected|transport|timed?\s*out|timeout/i.test(msg)) {
      resetClient();
    }
    return {
      content: [{ type: "text", text: `[devtools-bridge error calling ${toolName}] ${msg}${stderrNote}` }],
      isError: true
    };
  }
}

export function closeDevtoolsBridge() {
  resetClient();
}
