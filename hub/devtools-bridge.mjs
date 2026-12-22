import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sanitizeChildEnv } from "./mcp-hub.mjs";
import { killProcessTreeBestEffort } from "./lib/exec-utils.mjs";

const HOME_DIR = process.env.USERPROFILE || process.env.HOME || "";
const LOCAL_APPDATA = process.env.LOCALAPPDATA || (HOME_DIR ? path.join(HOME_DIR, "AppData", "Local") : "");
const APPDATA_DIR = process.env.APPDATA || (HOME_DIR ? path.join(HOME_DIR, "AppData", "Roaming") : "");
const HUB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const IS_NPM_PKG = /node_modules[\\/]/.test(HUB_DIR);
const DEFAULT_USER_DATA_DIR =
  String(process.env.GEMINI_HUB_CHROME_PROFILE_DIR || "").trim() ||
  (String(process.env.GEMINI_HUB_DATA_DIR || "").trim()
    ? path.join(String(process.env.GEMINI_HUB_DATA_DIR).trim(), "chrome-profile")
    : (IS_NPM_PKG
      ? path.join(HOME_DIR || os.tmpdir(), ".gemini-local-master-hub", "chrome-profile")
      : path.join(HUB_DIR, "chrome-profile")));

function getDevtoolsScriptCandidates() {
  const list = [];
  if (HOME_DIR) {
    list.push(
      path.join(HOME_DIR, ".gemini", "config", "mcp-chrome-devtools", "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js"),
      path.join(HOME_DIR, ".gemini", "config", "mcp-chrome-devtools", "node_modules", "chrome-devtools-mcp", "build", "src", "index.js")
    );
  }
  list.push(
    path.join(HUB_DIR, "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js"),
    path.join(HUB_DIR, "node_modules", "chrome-devtools-mcp", "build", "src", "index.js")
  );
  if (APPDATA_DIR) {
    list.push(
      path.join(APPDATA_DIR, "npm", "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js"),
      path.join(APPDATA_DIR, "npm", "node_modules", "chrome-devtools-mcp", "build", "src", "index.js")
    );
  }
  return list;
}

function scriptSupportsNoPageIdRouting(scriptPath) {
  if (!scriptPath) return false;
  let dir = path.dirname(path.resolve(scriptPath));
  for (let i = 0; i < 8; i++) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg?.name === "chrome-devtools-mcp" && typeof pkg?.version === "string") {
          const major = Number.parseInt(pkg.version.split(".")[0], 10);
          if (Number.isFinite(major)) return major >= 1;
        }
      } catch {}
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return /[\\/]out[\\/]Default[\\/]/i.test(scriptPath);
}

function findDefaultDevtoolsScript() {
  const candidates = getDevtoolsScriptCandidates();
  return candidates.find((p) => fs.existsSync(p)) || candidates[0] || "";
}

export function findLocalChromeExecutable(preferredPath = "") {
  const preferred = String(preferredPath || "").trim();
  if (preferred && fs.existsSync(preferred)) return preferred;
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        LOCAL_APPDATA ? path.join(LOCAL_APPDATA, "Google", "Chrome", "Application", "chrome.exe") : ""
      ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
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
let connectedUsesLegacyPageIdx = false;
let activeAttachMode = "disconnected";
let lastAttemptedAttachMode = "disconnected";
let activeAttachedUrl = null;
let recentStderr = "";
const clientPageBindings = new Map();
const pageOwners = new Map();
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
  const idMatch = txt.match(/page(?:Id|Idx)["']?\s*[:=]\s*(\d+)/i);
  if (idMatch) return Number(idMatch[1]);
  const firstListed = txt.match(/(?:^|\n)\s*(\d+):\s+https?:\/\/|(?:^|\n)\s*(\d+):\s+about:/i);
  if (firstListed) return Number(firstListed[1] ?? firstListed[2]);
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
      configuredExecutablePath = findLocalChromeExecutable(o.executablePath);
    } else if (!configuredExecutablePath) {
      configuredExecutablePath = findLocalChromeExecutable();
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
  const effectiveChrome = findLocalChromeExecutable(configuredExecutablePath);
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

function closeTransportWithKillFallback(tr) {
  if (!tr) return Promise.resolve();
  const proc = tr?._process || null;
  const childPid = proc?.pid || tr?.pid || null;
  if (childPid) {
    setTimeout(() => {
      if (proc && (proc.exitCode !== null || proc.signalCode !== null)) return;
      killProcessTreeBestEffort(childPid, proc);
    }, 350).unref();
  }
  return tr.close().catch(() => {});
}

function resetClient() {
  const oldTransport = transport;
  client = null;
  transport = null;
  connectedVersion = null;
  connectedUsesLegacyPageIdx = false;
  activeAttachMode = "disconnected";
  activeAttachedUrl = null;
  clientPageBindings.clear();
  pageOwners.clear();
  lastActiveDevtoolsClient = null;
  return closeTransportWithKillFallback(oldTransport);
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

async function resolveDevtoolsArgs({ forceIsolated = false, omitNoPageIdRouting = false } = {}) {
  const args = [configuredScript, "--no-usage-statistics"];
  if (!configuredPageIdRouting && !omitNoPageIdRouting && scriptSupportsNoPageIdRouting(configuredScript)) {
    args.push("--no-page-id-routing");
  }

  if (!forceIsolated && configuredWsEndpoint) {
    args.push("--wsEndpoint", configuredWsEndpoint);
    return { args, attachMode: "wsEndpoint", attachedUrl: "wsEndpoint (configured)" };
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

  const effectiveChrome = findLocalChromeExecutable(configuredExecutablePath);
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

    const connectWithArgs = async (omitNoPageIdRouting = false) => {
      const { args, attachMode, attachedUrl } = await resolveDevtoolsArgs({ forceIsolated, omitNoPageIdRouting });
      lastAttemptedAttachMode = attachMode;
      recentStderr = "";
      const nextTransport = new StdioClientTransport({
        command: configuredNode,
        args,
        env: sanitizeChildEnv(),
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
          pageOwners.clear();
          lastActiveDevtoolsClient = null;
        }
      };
      nextTransport.onerror = (err) => {
        console.error("[devtools-bridge] transport error:", err?.message || err);
      };

      try {
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error("chrome-devtools-mcp handshake timed out after 25000ms")), 25000);
          if (typeof t.unref === "function") t.unref();
          nextClient.connect(nextTransport).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
        });
      } catch (connectErr) {
        closeTransportWithKillFallback(nextTransport);
        if (!omitNoPageIdRouting && args.includes("--no-page-id-routing") && !recentStderr.trim()) {
          await new Promise((r) => setTimeout(r, 60));
        }
        const stderrSnapshot = recentStderr.trim();
        if (!omitNoPageIdRouting && args.includes("--no-page-id-routing") && /unknown (?:argument|option)|no-page-id-routing/i.test(`${connectErr?.message || ""}\n${stderrSnapshot}`)) {
          console.error("[devtools-bridge] Legacy chrome-devtools-mcp rejected --no-page-id-routing; retrying without flag...");
          return await connectWithArgs(true);
        }
        const stderrNote = stderrSnapshot ? ` | stderr: ${stderrSnapshot.slice(-600)}` : "";
        throw new Error(`${connectErr?.message || connectErr}${stderrNote}`);
      }
      return { nextClient, nextTransport, attachMode, attachedUrl, usedLegacyFlagless: omitNoPageIdRouting || !scriptSupportsNoPageIdRouting(configuredScript) };
    };

    const { nextClient, nextTransport, attachMode, attachedUrl, usedLegacyFlagless } = await connectWithArgs(false);
    if (myGen !== connectGeneration) {
      closeTransportWithKillFallback(nextTransport);
      throw new Error("DevTools connection superseded by reconnect.");
    }
    client = nextClient;
    transport = nextTransport;
    connectedVersion = nextClient.getServerVersion?.()?.version || "unknown";
    connectedUsesLegacyPageIdx = Boolean(usedLegacyFlagless);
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
  const run = async () => {
    if (overrideOpts && typeof overrideOpts === "object") {
      configureDevtoolsBridge(overrideOpts);
    }
    connectGeneration += 1;
    connectingPromise = null;
    await resetClient();
    await ensureConnected();
    return getDevtoolsStatus();
  };
  const next = devtoolsCallQueue.then(run, run);
  devtoolsCallQueue = next.catch(() => {});
  return next;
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

export async function callDevtoolsTool(toolName, rawArgs = {}, timeoutMs = 60000, { clientId = "", reconnect = false, browserUrl = "", persistBrowserUrl = true } = {}) {
  const runSerialized = async () => {
    const prevBrowserUrl = configuredBrowserUrl;
    const prevWsEndpoint = configuredWsEndpoint;
    const temporaryOverride = Boolean(browserUrl && !persistBrowserUrl);
    if (reconnect || browserUrl) {
      try {
        if (browserUrl) configureDevtoolsBridge({ browserUrl });
        connectGeneration += 1;
        connectingPromise = null;
        await resetClient();
        await ensureConnected();
      } catch (err) {
        if (temporaryOverride) {
          configuredBrowserUrl = prevBrowserUrl;
          configuredWsEndpoint = prevWsEndpoint;
        }
        return {
          content: [{ type: "text", text: `[browser_devtools reconnect error] ${err?.message || err}` }],
          isError: true
        };
      }
    }
    try {
      return await callDevtoolsToolInner(toolName, rawArgs, timeoutMs, { clientId });
    } finally {
      if (temporaryOverride) {
        configuredBrowserUrl = prevBrowserUrl;
        configuredWsEndpoint = prevWsEndpoint;
        connectGeneration += 1;
        connectingPromise = null;
        await resetClient();
      }
    }
  };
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

function checkPageOwnershipError(who, rawPageId, toolName) {
  if (!who || rawPageId === undefined || rawPageId === null) return null;
  const pid = Number(rawPageId);
  if (!Number.isFinite(pid)) return null;
  const owner = pageOwners.get(pid);
  if (owner && owner !== who) {
    return {
      content: [{ type: "text", text: `[browser_devtools] Page ${pid} is owned by another client ("${owner}"). Refusing ${toolName} from client "${who}" to prevent cross-client tab interference. Open your own tab with new_page or select an unowned tab.` }],
      isError: true
    };
  }
  return null;
}

async function callDevtoolsToolInner(toolName, rawArgs = {}, timeoutMs = 60000, { clientId = "" } = {}) {
  const baseArgs = stripUndefined(rawArgs);
  const who = String(clientId || "").trim();
  const invokeOnce = async (forceIsolated = false) => {
    const cleanArgs = { ...baseArgs };
    recentStderr = "";
    const c = await ensureConnected({ forceIsolated });
    const acceptsLegacyPageIdx = toolName === "select_page" || toolName === "close_page";
    const effectivePageIdRouting = Boolean(configuredPageIdRouting && !connectedUsesLegacyPageIdx);
    if (!effectivePageIdRouting && PAGE_SCOPED_TOOLS.has(toolName) && cleanArgs.pageId !== undefined) {
      delete cleanArgs.pageId;
    }
    const rawExplicitPageId = cleanArgs.pageId !== undefined
      ? cleanArgs.pageId
      : (acceptsLegacyPageIdx ? cleanArgs.pageIdx : undefined);
    let explicitPageId;
    if (rawExplicitPageId !== undefined) {
      const s = rawExplicitPageId === null ? "" : String(rawExplicitPageId).trim();
      const parsed = s !== "" ? Number(s) : NaN;
      if (!Number.isInteger(parsed) || parsed < 0) {
        return {
          content: [{ type: "text", text: `[browser_devtools] Invalid pageId "${String(rawExplicitPageId)}" for ${toolName}. Expected a non-negative integer.` }],
          isError: true
        };
      }
      explicitPageId = parsed;
    }
    let resolvedClosePageId = explicitPageId;
    if (toolName === "close_page") {
      if (resolvedClosePageId === undefined) {
        if (who && clientPageBindings.has(who)) {
          resolvedClosePageId = clientPageBindings.get(who);
          const ownerErr = checkPageOwnershipError(who, resolvedClosePageId, toolName);
          if (ownerErr) return ownerErr;
          if (connectedUsesLegacyPageIdx) cleanArgs.pageIdx = resolvedClosePageId;
          else cleanArgs.pageId = resolvedClosePageId;
        } else {
          return {
            content: [{ type: "text", text: `[browser_devtools] close_page requires an explicit integer pageId (or an active tab bound to client "${who || "unknown"}"). Call list_pages first to confirm your tab ID.` }],
            isError: true
          };
        }
      }
    }
    if (who && (toolName === "select_page" || toolName === "close_page" || (effectivePageIdRouting && PAGE_SCOPED_TOOLS.has(toolName))) && explicitPageId !== undefined) {
      const ownerErr = checkPageOwnershipError(who, explicitPageId, toolName);
      if (ownerErr) return ownerErr;
    }
    const skipActiveTabSwitch = effectivePageIdRouting && explicitPageId !== undefined;
    if (
      who &&
      PAGE_SCOPED_TOOLS.has(toolName) &&
      !skipActiveTabSwitch &&
      lastActiveDevtoolsClient &&
      lastActiveDevtoolsClient !== who
    ) {
      if (clientPageBindings.has(who)) {
        const boundPageId = clientPageBindings.get(who);
        try {
          const selArgs = connectedUsesLegacyPageIdx ? { pageIdx: boundPageId } : { pageId: boundPageId };
          const selRes = await c.callTool({ name: "select_page", arguments: selArgs }, undefined, { timeout: 8000 });
          if (selRes?.isError) {
            clientPageBindings.delete(who);
            if (pageOwners.get(boundPageId) === who) pageOwners.delete(boundPageId);
            return {
              content: [{ type: "text", text: `[browser_devtools] Bound pageId ${boundPageId} for client "${who}" could not be re-selected (tab may have closed). Call list_pages / select_page to choose a valid tab before retrying.` }],
              isError: true
            };
          }
          lastActiveDevtoolsClient = who;
        } catch (err) {
          clientPageBindings.delete(who);
          if (pageOwners.get(boundPageId) === who) pageOwners.delete(boundPageId);
          return {
            content: [{ type: "text", text: `[browser_devtools] Failed to confirm bound pageId ${boundPageId} for client "${who}": ${err?.message || err}. Aborting to avoid acting on another client's tab.` }],
            isError: true
          };
        }
      } else {
        return {
          content: [{ type: "text", text: `[browser_devtools] Active tab currently belongs to client "${lastActiveDevtoolsClient}". Client "${who}" must call new_page or select_page on an unowned tab before running ${toolName}.` }],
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
      if ((PAGE_SCOPED_TOOLS.has(toolName) && !skipActiveTabSwitch) || toolName === "select_page" || toolName === "new_page") {
        lastActiveDevtoolsClient = who;
      }
      if (toolName === "select_page" && explicitPageId !== undefined) {
        const pid = Number(explicitPageId);
        if (Number.isFinite(pid)) {
          clientPageBindings.set(who, pid);
          if (!pageOwners.has(pid)) pageOwners.set(pid, who);
        }
      } else if (toolName === "new_page") {
        const pid = extractPageIdFromResult(wrapped);
        if (pid !== null) {
          clientPageBindings.set(who, pid);
          pageOwners.set(pid, who);
        }
      } else if (toolName === "close_page" && resolvedClosePageId !== undefined) {
        const pid = Number(resolvedClosePageId);
        if (Number.isFinite(pid)) {
          pageOwners.delete(pid);
          for (const [k, v] of clientPageBindings.entries()) {
            if (v === pid) clientPageBindings.delete(k);
          }
          const nextSelectedPid = extractPageIdFromResult(wrapped);
          if (nextSelectedPid !== null && pageOwners.has(nextSelectedPid)) {
            lastActiveDevtoolsClient = pageOwners.get(nextSelectedPid);
          } else if (lastActiveDevtoolsClient === who && !clientPageBindings.has(who)) {
            let fallbackOwner = null;
            for (const owner of pageOwners.values()) {
              if (owner && owner !== who) { fallbackOwner = owner; break; }
            }
            lastActiveDevtoolsClient = fallbackOwner;
          }
        }
      } else if (PAGE_SCOPED_TOOLS.has(toolName)) {
        if (effectivePageIdRouting && explicitPageId !== undefined && Number.isFinite(explicitPageId)) {
          if (!pageOwners.has(explicitPageId)) pageOwners.set(explicitPageId, who);
          if (!clientPageBindings.has(who)) clientPageBindings.set(who, explicitPageId);
        } else if (!clientPageBindings.has(who)) {
          let pid = null;
          // Query list_pages directly rather than parsing untrusted webpage DOM/console output
          try {
            const listRes = await c.callTool({ name: "list_pages", arguments: {} }, undefined, { timeout: 5000 });
            pid = extractPageIdFromResult(listRes);
          } catch {}
          if (pid !== null && Number.isFinite(pid) && !pageOwners.has(pid)) {
            clientPageBindings.set(who, pid);
            pageOwners.set(pid, who);
          }
        }
      }
    }
    return wrapped;
  };

  let attemptedNonIsolatedLaunch = false;
  try {
    const hasExplicitUrl = Boolean(configuredBrowserUrl && configuredBrowserUrl.toLowerCase() !== "auto");
    attemptedNonIsolatedLaunch = !configuredIsolated && !hasExplicitUrl && !configuredWsEndpoint && !configuredAutoConnect;
    const first = await invokeOnce(false);
    if (first.isError && (activeAttachMode === "launched" || lastAttemptedAttachMode === "launched" || attemptedNonIsolatedLaunch)) {
      const firstText = first.content.map((item) => item?.text || "").join("\n");
      if (isProfileLockError(firstText)) {
        console.error("[devtools-bridge] Chrome profile locked; resetting bridge and retrying once with --isolated...");
        await resetClient();
        return await invokeOnce(true);
      }
    }
    return first;
  } catch (err) {
    const msg = err?.message || String(err);
    const wasNonIsolatedLaunch = activeAttachMode === "launched" || lastAttemptedAttachMode === "launched" || attemptedNonIsolatedLaunch;
    const stderrNote = recentStderr.trim() ? ` | stderr: ${recentStderr.trim().slice(-400)}` : "";
    if (wasNonIsolatedLaunch && isProfileLockError(`${msg}\n${recentStderr}`)) {
      try {
        console.error("[devtools-bridge] Chrome profile locked (exception); resetting bridge and retrying once with --isolated...");
        await resetClient();
        return await invokeOnce(true);
      } catch (retryErr) {
        const retryMsg = retryErr?.message || String(retryErr);
        const retryStderr = recentStderr.trim() ? ` | stderr: ${recentStderr.trim().slice(-400)}` : "";
        await resetClient();
        return {
          content: [{ type: "text", text: `[devtools-bridge error calling ${toolName} after --isolated retry] ${retryMsg}${retryStderr}` }],
          isError: true
        };
      }
    }
    if (/closed|EPIPE|EOF|not connected|transport|timed?\s*out|timeout/i.test(msg)) {
      await resetClient();
    }
    return {
      content: [{ type: "text", text: `[devtools-bridge error calling ${toolName}] ${msg}${stderrNote}` }],
      isError: true
    };
  }
}

export function closeDevtoolsBridge() {
  connectGeneration += 1;
  connectingPromise = null;
  return resetClient();
}
