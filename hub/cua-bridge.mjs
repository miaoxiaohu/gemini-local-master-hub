import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sanitizeChildEnv } from "./mcp-hub.mjs";
import { execFileAsync, killProcessTreeBestEffort } from "./lib/exec-utils.mjs";

function defaultCuaPath() {
  if (process.env.CUA_DRIVER_PATH) return process.env.CUA_DRIVER_PATH;
  const userHome = process.env.USERPROFILE || process.env.HOME || "";
  const localAppData = process.env.LOCALAPPDATA || path.join(userHome, "AppData", "Local");
  const primary = path.join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe");
  if (fs.existsSync(primary)) return primary;
  const alt = userHome ? path.join(userHome, ".cua-driver", "bin", process.platform === "win32" ? "cua-driver.exe" : "cua-driver") : "";
  if (alt && fs.existsSync(alt)) return alt;
  return primary;
}

let client = null;
let transport = null;
let connectingPromise = null;
let connectedVersion = null;
let configuredPath = defaultCuaPath();
let configuredSocket = "auto";
let attachedSocket = null;
let recentStderr = "";
let connectGeneration = 0;
let cuaCallQueue = Promise.resolve();

export function configureCuaBridge(cuaDriverPath, cuaSocketPath) {
  let changed = false;
  if (cuaDriverPath && typeof cuaDriverPath === "string" && cuaDriverPath.trim()) {
    const nextPath = cuaDriverPath.trim();
    if (nextPath !== configuredPath) {
      configuredPath = nextPath;
      changed = true;
    }
  }
  if (cuaSocketPath && typeof cuaSocketPath === "string" && cuaSocketPath.trim()) {
    const nextSocket = cuaSocketPath.trim();
    if (nextSocket !== configuredSocket) {
      configuredSocket = nextSocket;
      changed = true;
    }
  }
  if (changed && (client || connectingPromise)) {
    connectGeneration += 1;
    connectingPromise = null;
    resetClient();
  }
}

async function detectRunningCuaSocket(binPath) {
  try {
    const { stdout } = await execFileAsync(binPath, ["status"], {
      timeout: 2500,
      env: sanitizeChildEnv()
    });
    if (stdout) {
      const m = stdout.match(/^\s*socket:\s*(.+)$/im);
      if (m && m[1] && m[1].trim()) return m[1].trim();
    }
  } catch {}
  return null;
}

export function getCuaStatus() {
  return {
    binaryPath: configuredPath,
    binaryExists: Boolean(configuredPath) && fs.existsSync(configuredPath),
    connected: Boolean(client),
    attachedSocket,
    serverVersion: connectedVersion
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
  attachedSocket = null;
  return closeTransportWithKillFallback(oldTransport);
}

async function ensureConnected() {
  if (client) return client;
  if (connectingPromise) return connectingPromise;

  const myGen = ++connectGeneration;
  const p = (async () => {
    if (!configuredPath || !fs.existsSync(configuredPath)) {
      throw new Error(`cua-driver binary not found at: ${configuredPath}`);
    }

    recentStderr = "";
    let socketToUse = null;
    if (configuredSocket === "auto") {
      socketToUse = await detectRunningCuaSocket(configuredPath);
    } else if (configuredSocket && configuredSocket !== "direct" && configuredSocket !== "none") {
      socketToUse = configuredSocket;
    }
    if (myGen !== connectGeneration) {
      throw new Error("CUA connection superseded by reconfigure/close.");
    }
    const mcpArgs = socketToUse ? ["mcp", "--socket", socketToUse] : ["mcp"];
    const nextTransport = new StdioClientTransport({
      command: configuredPath,
      args: mcpArgs,
      env: sanitizeChildEnv(),
      stderr: "pipe"
    });
    if (nextTransport.stderr) {
      nextTransport.stderr.on("data", (chunk) => {
        recentStderr = (recentStderr + chunk.toString("utf8")).slice(-2048);
      });
    }

    const nextClient = new Client(
      { name: "gemini-local-master-hub-cua-bridge", version: "1.0.0" },
      { capabilities: {} }
    );

    nextTransport.onclose = () => {
      if (transport === nextTransport) {
        client = null;
        transport = null;
        connectedVersion = null;
        attachedSocket = null;
      }
    };
    nextTransport.onerror = (err) => {
      console.error("[cua-bridge] transport error:", err?.message || err);
    };

    const connectWithTimeout = (cli, tr, ms = 15000) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`cua-driver MCP handshake timed out after ${ms}ms`)), ms);
      if (typeof t.unref === "function") t.unref();
      cli.connect(tr).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
    try {
      await connectWithTimeout(nextClient, nextTransport, 15000);
    } catch (connectErr) {
      closeTransportWithKillFallback(nextTransport);
      if (myGen !== connectGeneration) {
        throw new Error("CUA connection superseded by reconfigure/close.");
      }
      if (socketToUse && configuredSocket === "auto") {
        // Auto-detected socket may be stale; retry once in direct mode
        recentStderr = "";
        const directTransport = new StdioClientTransport({
          command: configuredPath,
          args: ["mcp"],
          env: sanitizeChildEnv(),
          stderr: "pipe"
        });
        if (directTransport.stderr) {
          directTransport.stderr.on("data", (chunk) => {
            recentStderr = (recentStderr + chunk.toString("utf8")).slice(-2048);
          });
        }
        const directClient = new Client({ name: "gemini-local-master-hub-cua-bridge", version: "1.0.0" }, { capabilities: {} });
        directTransport.onclose = () => {
          if (transport === directTransport) {
            client = null;
            transport = null;
            connectedVersion = null;
            attachedSocket = null;
          }
        };
        directTransport.onerror = (err) => console.error("[cua-bridge] transport error:", err?.message || err);
        try {
          await connectWithTimeout(directClient, directTransport, 15000);
          if (myGen !== connectGeneration) {
            closeTransportWithKillFallback(directTransport);
            throw new Error("CUA connection superseded by reconfigure/close.");
          }
          client = directClient;
          transport = directTransport;
          connectedVersion = directClient.getServerVersion?.()?.version || "unknown";
          attachedSocket = null;
          console.error(`[cua-bridge] Connected to cua-driver ${connectedVersion} (direct runtime fallback after stale socket)`);
          return client;
        } catch (directErr) {
          closeTransportWithKillFallback(directTransport);
          const stderrNote = recentStderr.trim() ? ` | stderr: ${recentStderr.trim().slice(-600)}` : "";
          throw new Error(`${directErr?.message || directErr}${stderrNote}`);
        }
      }
      const stderrNote = recentStderr.trim() ? ` | stderr: ${recentStderr.trim().slice(-600)}` : "";
      throw new Error(`${connectErr?.message || connectErr}${stderrNote}`);
    }
    if (myGen !== connectGeneration) {
      closeTransportWithKillFallback(nextTransport);
      throw new Error("CUA connection superseded by reconfigure/close.");
    }
    client = nextClient;
    transport = nextTransport;
    connectedVersion = nextClient.getServerVersion?.()?.version || "unknown";
    attachedSocket = socketToUse;
    console.error(`[cua-bridge] Connected to cua-driver ${connectedVersion}${socketToUse ? ` (shared socket: ${socketToUse})` : " (direct runtime)"}`);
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

function stripUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const STRUCTURED_TEXT_TOOLS = new Set([
  "clipboard_read",
  "clipboard_write",
  "bring_to_front",
  "launch_app",
  "kill_app",
  "set_window_frame",
  "browser_prepare",
  "browser_dialog",
  "browser_download",
  "browser_set_input_files",
  "browser_pointer",
  "browser_motion_policy",
  "start_recording",
  "stop_recording",
  "get_recording_state",
  "replay_trajectory",
  "list_apps",
  "verify_state",
  "health_report",
  "check_permissions",
  "get_screen_size",
  "get_cursor_position",
  "debug_window_info"
]);

export async function callCuaTool(toolName, rawArgs = {}, timeoutMs = 60000) {
  const prev = cuaCallQueue;
  let release;
  cuaCallQueue = new Promise((r) => { release = r; });
  await prev;
  try {
    return await callCuaToolInner(toolName, rawArgs, timeoutMs);
  } finally {
    release();
  }
}

async function callCuaToolInner(toolName, rawArgs = {}, timeoutMs = 60000) {
  const cleanArgs = stripUndefined(rawArgs);
  try {
    recentStderr = "";
    const c = await ensureConnected();
    const res = await c.callTool(
      { name: toolName, arguments: cleanArgs },
      undefined,
      { timeout: timeoutMs }
    );
    const baseContent = Array.isArray(res.content) && res.content.length > 0
      ? [...res.content]
      : [{ type: "text", text: JSON.stringify(res) }];
    if (res.structuredContent !== undefined && res.structuredContent !== null) {
      const existingText = baseContent.filter((item) => item?.type === "text").map((item) => item.text || "").join("\n");
      const shouldAppendStructured =
        STRUCTURED_TEXT_TOOLS.has(toolName) ||
        /\bstructuredContent\b/i.test(existingText);
      if (shouldAppendStructured) {
        const structuredJson = JSON.stringify(res.structuredContent, null, 2);
        if (structuredJson.length <= 16000 || toolName === "clipboard_read") {
          baseContent.push({ type: "text", text: structuredJson });
        }
      }
    }
    // Collapse multiple text blocks into one so clients that render only the last text block never drop earlier UIA/summary text
    const textParts = [];
    const nonTextBlocks = [];
    for (const item of baseContent) {
      if (item?.type === "text" && typeof item.text === "string") {
        if (item.text.length > 0) textParts.push(item.text);
      } else if (item) {
        nonTextBlocks.push(item);
      }
    }
    const mergedContent = [
      ...(textParts.length ? [{ type: "text", text: textParts.join("\n\n") }] : []),
      ...nonTextBlocks
    ];
    return {
      content: mergedContent.length ? mergedContent : [{ type: "text", text: "" }],
      ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
      isError: Boolean(res.isError)
    };
  } catch (err) {
    // If the persistent child died or timed out mid-call, reset so next call reconnects cleanly
    const msg = err?.message || String(err);
    const stderrNote = recentStderr.trim() ? ` | stderr: ${recentStderr.trim().slice(-400)}` : "";
    if (/closed|EPIPE|EOF|not connected|transport|timed?\s*out|timeout/i.test(msg)) {
      await resetClient();
    }
    return {
      content: [{ type: "text", text: `[cua-bridge error calling ${toolName}] ${msg}${stderrNote}` }],
      isError: true
    };
  }
}

export function closeCuaBridge() {
  connectGeneration += 1;
  connectingPromise = null;
  return resetClient();
}
