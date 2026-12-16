import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function killChildTreeBestEffort(pid) {
  if (!pid || !Number.isFinite(Number(pid))) return;
  if (process.platform === "win32") {
    execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () => {});
  } else {
    try { process.kill(-Number(pid), "SIGKILL"); } catch {}
    try { process.kill(Number(pid), "SIGKILL"); } catch {}
  }
}

function isSelfRecursiveCommand(command, args = []) {
  const joined = `${String(command || "")} ${(args || []).join(" ")}`.toLowerCase();
  return /gemini-local-master-hub|gemini-hub[\\/](?:server|run-all)\.mjs/i.test(joined);
}

const STRIP_ENV_PREFIXES = [
  "GEMINI_HUB_",
  "OPENAI_",
  "ANTHROPIC_",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AWS_SECRET",
  "AWS_SESSION",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "NPM_CONFIG_"
];

function sanitizeChildEnv(extraEnv = {}) {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (STRIP_ENV_PREFIXES.some((p) => upper.startsWith(p))) continue;
    if (v !== undefined) out[k] = v;
  }
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  const nextDepth = (Number(process.env.GEMINI_HUB_DEPTH) || 0) + 1;
  out.GEMINI_HUB_DEPTH = String(nextDepth);
  return out;
}

export function scanLocalMcpConfigs({ userHome = os.homedir() } = {}) {
  const candidates = [
    { source: "antigravity", file: path.join(userHome, ".gemini", "antigravity", "mcp_config.json") },
    { source: "claude", file: path.join(userHome, ".claude.json") },
    { source: "cursor", file: path.join(userHome, ".cursor", "mcp.json") },
    { source: "windsurf", file: path.join(userHome, ".codeium", "windsurf", "mcp_config.json") }
  ];

  const discovered = [];
  const seen = new Set();
  for (const { source, file } of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      const servers = parsed?.mcpServers || parsed?.servers || {};
      for (const [name, cfg] of Object.entries(servers)) {
        if (!cfg || typeof cfg !== "object" || !cfg.command) continue;
        if (/gemini-local-master-hub|gemini-hub/i.test(name)) continue;
        const id = String(name).trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        discovered.push({
          id,
          source,
          command: String(cfg.command),
          args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
          envKeys: cfg.env && typeof cfg.env === "object" ? Object.keys(cfg.env) : [],
          cwd: cfg.cwd ? String(cfg.cwd) : null
        });
      }
    } catch {}
  }
  return discovered;
}

export function createMcpHubManager({
  getServersConfig = () => ({}),
  redactText = (s) => s,
  idleTimeoutMs = 600_000,
  maxOutputChars = 48_000
} = {}) {
  const runtimes = new Map();

  function getNormalizedConfig() {
    const raw = getServersConfig() || {};
    const out = {};
    for (const [id, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== "object" || !entry.command) continue;
      out[id] = {
        id,
        enabled: entry.enabled !== false,
        mode: entry.mode === "direct" ? "direct" : "catalog",
        command: String(entry.command),
        args: Array.isArray(entry.args) ? entry.args.map(String) : [],
        cwd: entry.cwd ? String(entry.cwd) : undefined,
        env: entry.env && typeof entry.env === "object" ? entry.env : {},
        keepAlive: Boolean(entry.keepAlive)
      };
    }
    return out;
  }

  function getOrCreateRuntime(id) {
    if (!runtimes.has(id)) {
      runtimes.set(id, {
        client: null,
        transport: null,
        tools: [],
        connecting: null,
        lastUsedAt: 0,
        crashes: [],
        circuitUntil: 0,
        idleTimer: null
      });
    }
    return runtimes.get(id);
  }

  function recordCrash(rt) {
    const now = Date.now();
    rt.crashes = rt.crashes.filter((t) => now - t < 300_000);
    rt.crashes.push(now);
    if (rt.crashes.length >= 3) {
      rt.circuitUntil = now + 300_000;
    }
  }

  function closeRuntime(id) {
    const rt = runtimes.get(id);
    if (!rt) return;
    if (rt.idleTimer) {
      clearTimeout(rt.idleTimer);
      rt.idleTimer = null;
    }
    const tr = rt.transport;
    const inflightTr = rt.connectingTransport;
    rt.client = null;
    rt.transport = null;
    rt.connecting = null;
    rt.connectingTransport = null;
    for (const t of [tr, inflightTr]) {
      if (!t) continue;
      const childPid = t?._process?.pid || t?.pid || null;
      t.close().catch(() => {});
      if (childPid) {
        setTimeout(() => killChildTreeBestEffort(childPid), 350).unref();
      }
    }
  }

  function syncConfig() {
    const all = getNormalizedConfig();
    for (const id of Array.from(runtimes.keys())) {
      if (!all[id] || !all[id].enabled) {
        closeRuntime(id);
        runtimes.delete(id);
      }
    }
  }

  function touchIdleTimer(id, cfg) {
    const rt = runtimes.get(id);
    if (!rt) return;
    rt.lastUsedAt = Date.now();
    if (rt.idleTimer) clearTimeout(rt.idleTimer);
    if (cfg.keepAlive || idleTimeoutMs <= 0) return;
    rt.idleTimer = setTimeout(() => {
      if (Date.now() - rt.lastUsedAt >= idleTimeoutMs - 500) {
        closeRuntime(id);
      }
    }, idleTimeoutMs);
    if (typeof rt.idleTimer.unref === "function") rt.idleTimer.unref();
  }

  async function ensureConnected(id) {
    const all = getNormalizedConfig();
    const cfg = all[id];
    if (!cfg) throw new Error(`External MCP server not configured: "${id}"`);
    if (!cfg.enabled) throw new Error(`External MCP server "${id}" is disabled`);
    if ((Number(process.env.GEMINI_HUB_DEPTH) || 0) >= 1 || isSelfRecursiveCommand(cfg.command, cfg.args)) {
      throw new Error(`Blocked recursive external MCP launch for "${id}" (self-nesting guard).`);
    }

    const rt = getOrCreateRuntime(id);
    if (rt.circuitUntil > Date.now()) {
      const waitSec = Math.ceil((rt.circuitUntil - Date.now()) / 1000);
      throw new Error(`External MCP server "${id}" circuit breaker open after repeated crashes (retry in ${waitSec}s).`);
    }
    if (rt.client) {
      touchIdleTimer(id, cfg);
      return rt;
    }
    if (rt.connecting) return rt.connecting;

    const CONNECT_TIMEOUT_MS = 25000;
    const withTimeout = (promise, label) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} timed out after ${CONNECT_TIMEOUT_MS}ms`)), CONNECT_TIMEOUT_MS);
      if (typeof t.unref === "function") t.unref();
      promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });

    const connectPromise = (async () => {
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args,
        cwd: cfg.cwd,
        env: sanitizeChildEnv(cfg.env),
        stderr: "pipe"
      });
      rt.connectingTransport = transport;
      const client = new Client({ name: "gemini-hub-aggregator", version: "1.0.0" }, { capabilities: {} });

      transport.onclose = () => {
        if (rt.transport === transport) {
          rt.client = null;
          rt.transport = null;
          recordCrash(rt);
        }
      };
      transport.onerror = () => {};

      try {
        await withTimeout(client.connect(transport), `connect("${id}")`);
        const listRes = await withTimeout(client.listTools(), `listTools("${id}")`);
        if (rt.connecting !== connectPromise) {
          const orphanPid = transport?._process?.pid || transport?.pid || null;
          transport.close().catch(() => {});
          if (orphanPid) setTimeout(() => killChildTreeBestEffort(orphanPid), 200).unref();
          throw new Error(`External MCP "${id}" connection superseded by reconnect/close.`);
        }
        rt.client = client;
        rt.transport = transport;
        rt.connectingTransport = null;
        rt.tools = Array.isArray(listRes?.tools) ? listRes.tools : [];
        touchIdleTimer(id, cfg);
        return rt;
      } catch (err) {
        if (rt.connectingTransport === transport) rt.connectingTransport = null;
        const failedPid = transport?._process?.pid || transport?.pid || null;
        transport.close().catch(() => {});
        if (failedPid) setTimeout(() => killChildTreeBestEffort(failedPid), 200).unref();
        recordCrash(rt);
        throw new Error(`Failed to connect external MCP "${id}": ${err?.message || err}`);
      }
    })();
    rt.connecting = connectPromise;

    try {
      return await connectPromise;
    } finally {
      if (rt.connecting === connectPromise) rt.connecting = null;
    }
  }

  async function searchTools({ query = "", server = "", limit = 25 } = {}) {
    const all = getNormalizedConfig();
    const targetIds = server
      ? (all[server] ? [server] : [])
      : Object.values(all).filter((s) => s.enabled).map((s) => s.id);

    const q = String(query || "").trim().toLowerCase();
    const matches = [];
    const errors = [];

    for (const id of targetIds) {
      try {
        const rt = await ensureConnected(id);
        for (const t of rt.tools) {
          const hay = `${id} ${t.name || ""} ${t.description || ""}`.toLowerCase();
          if (!q || hay.includes(q)) {
            matches.push({
              server: id,
              mode: all[id].mode,
              tool: t.name,
              description: String(t.description || "").slice(0, 300),
              inputSchema: t.inputSchema || { type: "object", properties: {} }
            });
            if (matches.length >= limit) break;
          }
        }
      } catch (err) {
        errors.push({ server: id, error: err?.message || String(err) });
      }
      if (matches.length >= limit) break;
    }

    return { count: matches.length, matches, ...(errors.length ? { errors } : {}) };
  }

  async function callTool({ server, tool, arguments: toolArgs = {}, timeoutMs = 60_000 } = {}) {
    if (!server || !tool) throw new Error("Both server and tool are required.");
    const rt = await ensureConnected(server);
    const res = await rt.client.callTool(
      { name: tool, arguments: toolArgs || {} },
      undefined,
      { timeout: timeoutMs }
    );
    const latestCfg = getNormalizedConfig()[server];
    if (latestCfg) touchIdleTimer(server, latestCfg);

    const content = Array.isArray(res?.content) ? res.content : [];
    let totalChars = 0;
    const safeContent = content.map((block) => {
      if (block?.type === "text" && typeof block.text === "string") {
        let txt = redactText(block.text);
        const rem = Math.max(0, maxOutputChars - totalChars);
        if (txt.length > rem) {
          txt = txt.slice(0, rem) + `\n... [truncated at ${maxOutputChars} chars by mcp_hub]`;
        }
        totalChars += txt.length;
        return { ...block, text: txt };
      }
      return block;
    });

    if (!safeContent.length) {
      let fallbackTxt = redactText(JSON.stringify(res ?? {}));
      if (fallbackTxt.length > maxOutputChars) {
        fallbackTxt = fallbackTxt.slice(0, maxOutputChars) + `\n... [truncated at ${maxOutputChars} chars by mcp_hub]`;
      }
      safeContent.push({ type: "text", text: fallbackTxt });
    }

    return {
      content: safeContent,
      ...(res?.isError ? { isError: true } : {})
    };
  }

  function listServers() {
    const all = getNormalizedConfig();
    return Object.values(all).map((cfg) => {
      const rt = runtimes.get(cfg.id);
      return {
        id: cfg.id,
        enabled: cfg.enabled,
        mode: cfg.mode,
        command: cfg.command,
        args: cfg.args,
        keepAlive: cfg.keepAlive,
        connected: Boolean(rt?.client),
        toolCount: rt?.tools?.length || 0,
        circuitOpen: Boolean(rt && rt.circuitUntil > Date.now())
      };
    });
  }

  async function reconnect(server) {
    if (server) {
      closeRuntime(server);
      const rt = runtimes.get(server);
      if (rt) {
        rt.crashes = [];
        rt.circuitUntil = 0;
      }
      const r = await ensureConnected(server);
      return { id: server, connected: true, toolCount: r.tools.length };
    }
    for (const [id, rt] of runtimes.entries()) {
      closeRuntime(id);
      if (rt) {
        rt.crashes = [];
        rt.circuitUntil = 0;
      }
    }
    const direct = await warmDirectServers();
    return { reconnected: true, direct };
  }

  function sanitizeToolSegment(s) {
    return String(s || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "x";
  }

  function getDirectTools() {
    const all = getNormalizedConfig();
    const out = [];
    for (const cfg of Object.values(all)) {
      if (!cfg.enabled || cfg.mode !== "direct") continue;
      const rt = runtimes.get(cfg.id);
      if (!rt || !Array.isArray(rt.tools) || !rt.tools.length) continue;
      for (const t of rt.tools) {
        if (!t?.name) continue;
        out.push({
          mcpName: `mcp_ext_${sanitizeToolSegment(cfg.id)}__${sanitizeToolSegment(t.name)}`,
          server: cfg.id,
          tool: t.name,
          description: `[External MCP: ${cfg.id}] ${String(t.description || t.name).slice(0, 260)}`,
          inputSchema: t.inputSchema || { type: "object", properties: {} }
        });
      }
    }
    return out;
  }

  async function warmDirectServers() {
    const all = getNormalizedConfig();
    const directIds = Object.values(all).filter((s) => s.enabled && s.mode === "direct").map((s) => s.id);
    const results = [];
    for (const id of directIds) {
      try {
        const rt = await ensureConnected(id);
        results.push({ id, ok: true, toolCount: rt.tools.length });
      } catch (err) {
        results.push({ id, ok: false, error: err?.message || String(err) });
      }
    }
    return results;
  }

  function closeAll() {
    for (const id of [...runtimes.keys()]) closeRuntime(id);
  }

  return { listServers, searchTools, callTool, reconnect, syncConfig, closeAll, scanLocalMcpConfigs, getDirectTools, warmDirectServers };
}
