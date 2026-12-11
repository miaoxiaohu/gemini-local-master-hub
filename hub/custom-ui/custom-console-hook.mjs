import fs from "node:fs";
import path from "node:path";

const CUSTOM_HTML_PATH = path.resolve(import.meta.dirname, "console.html");

/**
 * Load custom LuCI Argon Console HTML if present (supports hot-reload on browser refresh).
 * Set GEMINI_HUB_USE_OFFICIAL_UI=1 to temporarily bypass and view upstream default UI.
 */
export function loadCustomConsoleHtml(csrfToken) {
  if (process.env.GEMINI_HUB_USE_OFFICIAL_UI === "1") return null;
  try {
    if (!fs.existsSync(CUSTOM_HTML_PATH)) return null;
    const tpl = fs.readFileSync(CUSTOM_HTML_PATH, "utf8");
    return tpl.replace("__CSRF_TOKEN_JSON__", () => JSON.stringify(csrfToken));
  } catch (err) {
    console.error("[custom-ui] Failed to load console.html, falling back to default UI:", err?.message || err);
    return null;
  }
}

/**
 * Handle custom Admin Console API routes without cluttering upstream admin-console.mjs.
 * Returns true if the request was handled.
 */
export function handleCustomAdminRoutes({ req, res, url, readAuditRecent, getRuntimeOverview, writeJson }) {
  if (url.pathname === "/api/overview" && req.method === "GET") {
    const runtime = typeof getRuntimeOverview === "function"
      ? getRuntimeOverview()
      : {
          startedAt: Date.now(),
          uptimeSec: 0,
          memoryMb: 0,
          nodeVersion: process.version,
          activeConnections: [],
          recentClients: [],
          totalHttpCalls: 0,
          totalAuthFailures: 0
        };
    const entries = typeof readAuditRecent === "function" ? readAuditRecent({ limit: 200 }) : [];
    let ok = 0;
    let err = 0;
    let blocked = 0;
    let durSum = 0;
    let durCnt = 0;
    const toolMap = new Map();
    for (const e of entries) {
      if (e.blockedBy) blocked += 1;
      else if (e.ok === false) err += 1;
      else ok += 1;
      if (typeof e.durationMs === "number") {
        durSum += e.durationMs;
        durCnt += 1;
      }
      const name = String(e.tool || "unknown");
      const cur = toolMap.get(name) || { tool: name, count: 0, errCount: 0, durSum: 0, durCnt: 0 };
      cur.count += 1;
      if (e.ok === false || e.blockedBy) cur.errCount += 1;
      if (typeof e.durationMs === "number") {
        cur.durSum += e.durationMs;
        cur.durCnt += 1;
      }
      toolMap.set(name, cur);
    }
    const topTools = Array.from(toolMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 6)
      .map((t) => ({
        tool: t.tool,
        count: t.count,
        errCount: t.errCount,
        avgMs: t.durCnt ? Math.round(t.durSum / t.durCnt) : 0
      }));
    writeJson(res, 200, {
      runtime,
      callStats: {
        total: entries.length,
        ok,
        err,
        blocked,
        avgDurationMs: durCnt ? Math.round(durSum / durCnt) : 0,
        topTools
      },
      recentCalls: entries.slice(0, 10)
    });
    return true;
  }

  return false;
}
