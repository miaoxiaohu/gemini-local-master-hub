import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { killProcessTreeBestEffort } from "./lib/exec-utils.mjs";

function isSelfRecursiveCommand(command, args = []) {
  const joined = `${String(command || "")} ${(args || []).join(" ")}`.toLowerCase();
  return /gemini-local-master-hub|ask-gemini-mcp|gemini-hub[\\/](?:server|run-all|ask-gemini-mcp)\.mjs/i.test(joined);
}

const STRIP_ENV_PREFIXES = [
  "GEMINI_HUB_",
  "GEMINI_CLI_API_KEY",
  "VISION_GEMINI_API_KEY",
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

export function sanitizeChildEnv(extraEnv = {}) {
  const out = {};
  const isWin = process.platform === "win32";
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (STRIP_ENV_PREFIXES.some((p) => upper.startsWith(p))) continue;
    if (v !== undefined) out[k] = v;
  }
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined || v === null) continue;
    if (isWin) {
      const targetUpper = k.toUpperCase();
      for (const existing of Object.keys(out)) {
        if (existing !== k && existing.toUpperCase() === targetUpper) {
          delete out[existing];
        }
      }
    }
    out[k] = String(v);
  }
  const nextDepth = (Number(process.env.GEMINI_HUB_DEPTH) || 0) + 1;
  out.GEMINI_HUB_DEPTH = String(nextDepth);
  return out;
}

export function scanLocalMcpConfigs({ userHome = os.homedir() } = {}) {
  const candidates = [
    { source: "antigravity", file: path.join(userHome, ".gemini", "config", "mcp_config.json") },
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
        if (/gemini-local-master-hub|gemini-hub|ask-gemini/i.test(name) || isSelfRecursiveCommand(cfg.command, cfg.args)) continue;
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

  function computeConfigHash(cfg) {
    return JSON.stringify({
      command: cfg.command,
      args: cfg.args,
      cwd: cfg.cwd || "",
      env: cfg.env || {},
      keepAlive: Boolean(cfg.keepAlive)
    });
  }

  function getOrCreateRuntime(id) {
    if (!runtimes.has(id)) {
      runtimes.set(id, {
        client: null,
        transport: null,
        tools: [],
        connecting: null,
        connectingTransport: null,
        configHash: null,
        recentStderr: "",
        lastUsedAt: 0,
        crashes: [],
        circuitUntil: 0,
        idleTimer: null
      });
    }
    return runtimes.get(id);
  }

  async function runWithConcurrency(items, concurrency, fn) {
    const out = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        out[idx] = await fn(items[idx], idx);
      }
    });
    await Promise.all(workers);
    return out;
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
    const closePromises = [];
    for (const t of [tr, inflightTr]) {
      if (!t) continue;
      const proc = t?._process || null;
      const childPid = proc?.pid || t?.pid || null;
      closePromises.push(t.close().catch(() => {}));
      if (childPid) {
        setTimeout(() => {
          if (proc && (proc.exitCode !== null || proc.signalCode !== null)) return;
          killProcessTreeBestEffort(childPid, proc);
        }, 350).unref();
      }
    }
    return Promise.allSettled(closePromises);
  }

  function syncConfig() {
    const all = getNormalizedConfig();
    for (const id of Array.from(runtimes.keys())) {
      const cfg = all[id];
      const rt = runtimes.get(id);
      if (!cfg || !cfg.enabled) {
        closeRuntime(id);
        runtimes.delete(id);
      } else if (rt?.configHash && rt.configHash !== computeConfigHash(cfg)) {
        closeRuntime(id);
        rt.configHash = null;
        rt.tools = [];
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
      rt.recentStderr = "";
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args,
        cwd: cfg.cwd,
        env: sanitizeChildEnv(cfg.env),
        stderr: "pipe"
      });
      if (transport.stderr) {
        transport.stderr.on("data", (chunk) => {
          rt.recentStderr = (rt.recentStderr + chunk.toString("utf8")).slice(-2048);
        });
        if (typeof transport.stderr.resume === "function") transport.stderr.resume();
      }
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

      let superseded = false;
      try {
        await withTimeout(client.connect(transport), `connect("${id}")`);
        const listRes = await withTimeout(client.listTools(), `listTools("${id}")`);
        if (rt.connecting !== connectPromise) {
          superseded = true;
          const orphanProc = transport?._process || null;
          const orphanPid = orphanProc?.pid || transport?.pid || null;
          transport.close().catch(() => {});
          if (orphanPid) {
            setTimeout(() => {
              if (orphanProc && (orphanProc.exitCode !== null || orphanProc.signalCode !== null)) return;
              killProcessTreeBestEffort(orphanPid, orphanProc);
            }, 200).unref();
          }
          throw new Error(`External MCP "${id}" connection superseded by reconnect/close.`);
        }
        rt.client = client;
        rt.transport = transport;
        rt.connectingTransport = null;
        rt.configHash = computeConfigHash(cfg);
        rt.tools = Array.isArray(listRes?.tools) ? listRes.tools : [];
        touchIdleTimer(id, cfg);
        return rt;
      } catch (err) {
        if (rt.connectingTransport === transport) rt.connectingTransport = null;
        const failedProc = transport?._process || null;
        const failedPid = failedProc?.pid || transport?.pid || null;
        transport.close().catch(() => {});
        if (failedPid) {
          setTimeout(() => {
            if (failedProc && (failedProc.exitCode !== null || failedProc.signalCode !== null)) return;
            killProcessTreeBestEffort(failedPid, failedProc);
          }, 200).unref();
        }
        if (!superseded) recordCrash(rt);
        const stderrNote = rt.recentStderr.trim()
          ? ` | stderr: ${redactText(rt.recentStderr.trim().slice(-400))}`
          : "";
        throw new Error(`Failed to connect external MCP "${id}": ${err?.message || err}${stderrNote}`);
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

    const perServer = await runWithConcurrency(targetIds, 4, async (id) => {
      try {
        const rt = await ensureConnected(id);
        return { id, ok: true, tools: rt.tools };
      } catch (err) {
        return { id, ok: false, error: err?.message || String(err) };
      }
    });

    for (const item of perServer) {
      if (!item.ok) {
        errors.push({ server: item.id, error: item.error });
        continue;
      }
      if (matches.length >= limit) continue;
      for (const t of item.tools) {
        const hay = `${item.id} ${t.name || ""} ${t.description || ""}`.toLowerCase();
        if (!q || hay.includes(q)) {
          matches.push({
            server: item.id,
            mode: all[item.id].mode,
            tool: t.name,
            description: String(t.description || "").slice(0, 300),
            inputSchema: t.inputSchema || { type: "object", properties: {} }
          });
          if (matches.length >= limit) break;
        }
      }
    }

    return { count: matches.length, matches, ...(errors.length ? { errors } : {}) };
  }

  async function callTool({ server, tool, arguments: toolArgs = {}, timeoutMs = 60_000 } = {}) {
    if (!server || !tool) throw new Error("Both server and tool are required.");
    const rt = await ensureConnected(server);
    let res;
    try {
      res = await rt.client.callTool(
        { name: tool, arguments: toolArgs || {} },
        undefined,
        { timeout: timeoutMs }
      );
    } catch (err) {
      const msg = err?.message || String(err);
      if (/closed|EPIPE|EOF|not connected|transport|timed?\s*out|timeout/i.test(msg)) {
        await closeRuntime(server);
        recordCrash(rt);
      }
      throw err;
    }
    const latestCfg = getNormalizedConfig()[server];
    if (latestCfg) touchIdleTimer(server, latestCfg);

    const content = Array.isArray(res?.content) ? res.content : [];
    let totalChars = 0;
    let truncatedBannerEmitted = false;
    const safeContent = [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") {
        const rem = Math.max(0, maxOutputChars - totalChars);
        if (rem === 0) {
          if (!truncatedBannerEmitted) {
            truncatedBannerEmitted = true;
            safeContent.push({ type: "text", text: `\n... [truncated at ${maxOutputChars} chars by mcp_hub]` });
          }
          continue;
        }
        let txt = redactText(block.text);
        if (txt.length > rem) {
          truncatedBannerEmitted = true;
          txt = txt.slice(0, rem) + `\n... [truncated at ${maxOutputChars} chars by mcp_hub]`;
          totalChars = maxOutputChars;
        } else {
          totalChars += txt.length;
        }
        safeContent.push({ ...block, text: txt });
        continue;
      }
      if (block?.type === "resource" && block.resource) {
        const safeResource = { ...block.resource };
        if (typeof safeResource.uri === "string") {
          safeResource.uri = redactText(safeResource.uri);
        }
        if (typeof safeResource.text === "string") {
          const rem = Math.max(0, maxOutputChars - totalChars);
          if (rem === 0) {
            if (!truncatedBannerEmitted) {
              truncatedBannerEmitted = true;
              safeContent.push({ type: "text", text: `\n... [truncated at ${maxOutputChars} chars by mcp_hub]` });
            }
            continue;
          }
          let rTxt = redactText(safeResource.text);
          if (rTxt.length > rem) {
            truncatedBannerEmitted = true;
            rTxt = rTxt.slice(0, rem) + `\n... [truncated at ${maxOutputChars} chars by mcp_hub]`;
            totalChars = maxOutputChars;
          } else {
            totalChars += rTxt.length;
          }
          safeResource.text = rTxt;
        }
        safeContent.push({ ...block, resource: safeResource });
        continue;
      }
      safeContent.push(block);
    }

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
      await closeRuntime(server);
      const rt = runtimes.get(server);
      if (rt) {
        rt.crashes = [];
        rt.circuitUntil = 0;
      }
      const r = await ensureConnected(server);
      return { id: server, connected: true, toolCount: r.tools.length };
    }
    await Promise.allSettled(
      [...runtimes.entries()].map(async ([id, rt]) => {
        await closeRuntime(id);
        if (rt) {
          rt.crashes = [];
          rt.circuitUntil = 0;
        }
      })
    );
    const direct = await warmDirectServers();
    return { reconnected: true, direct };
  }

  function sanitizeToolSegment(s) {
    return String(s || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "x";
  }

  function getDirectTools() {
    const all = getNormalizedConfig();
    const out = [];
    const seenNames = new Set();
    for (const cfg of Object.values(all)) {
      if (!cfg.enabled || cfg.mode !== "direct") continue;
      const rt = runtimes.get(cfg.id);
      if (!rt || !Array.isArray(rt.tools) || !rt.tools.length) continue;
      for (const t of rt.tools) {
        if (!t?.name) continue;
        const baseName = `mcp_ext_${sanitizeToolSegment(cfg.id)}__${sanitizeToolSegment(t.name)}`;
        let mcpName = baseName;
        let suffix = 2;
        while (seenNames.has(mcpName)) {
          mcpName = `${baseName}_${suffix++}`;
        }
        seenNames.add(mcpName);
        out.push({
          mcpName,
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
    return await runWithConcurrency(directIds, 4, async (id) => {
      try {
        const rt = await ensureConnected(id);
        return { id, ok: true, toolCount: rt.tools.length };
      } catch (err) {
        return { id, ok: false, error: err?.message || String(err) };
      }
    });
  }

  function closeAll() {
    return Promise.allSettled([...runtimes.keys()].map((id) => Promise.resolve(closeRuntime(id)).catch(() => {})));
  }

  return { listServers, searchTools, callTool, reconnect, syncConfig, closeAll, scanLocalMcpConfigs, getDirectTools, warmDirectServers };
}
