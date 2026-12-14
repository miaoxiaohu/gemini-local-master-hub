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

function getLocalDayInfo(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, "0");
  const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  d.setHours(0, 0, 0, 0);
  return { dayStartMs: d.getTime(), dateStr };
}

const MAX_AUDIT_TAIL_BYTES = 8 * 1024 * 1024;
const AUDIT_STATS_CACHE = new Map();

function createEmptyAuditAgg(dayStartMs, dateStr) {
  return {
    dayStartMs,
    dateStr,
    ino: 0,
    size: 0,
    mtimeMs: 0,
    lastOffset: 0,
    total: 0,
    ok: 0,
    err: 0,
    blocked: 0,
    durSum: 0,
    durCnt: 0,
    toolMap: new Map()
  };
}

function applyAuditRecord(agg, rec) {
  if (!rec || !rec.tool) return;
  const tsMs = Date.parse(rec.ts || "");
  if (!Number.isFinite(tsMs) || tsMs < agg.dayStartMs) return;
  agg.total += 1;
  if (rec.blockedBy) agg.blocked += 1;
  else if (rec.ok === false) agg.err += 1;
  else agg.ok += 1;
  if (typeof rec.durationMs === "number") {
    agg.durSum += rec.durationMs;
    agg.durCnt += 1;
  }
  const name = String(rec.tool || "unknown");
  const cur = agg.toolMap.get(name) || { tool: name, count: 0, errCount: 0, durSum: 0, durCnt: 0 };
  cur.count += 1;
  if (rec.ok === false || rec.blockedBy) cur.errCount += 1;
  if (typeof rec.durationMs === "number") {
    cur.durSum += rec.durationMs;
    cur.durCnt += 1;
  }
  agg.toolMap.set(name, cur);
}

function buildCallStatsFromAgg(agg) {
  const topTools = Array.from(agg.toolMap.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 6)
    .map((t) => ({
      tool: t.tool,
      count: t.count,
      errCount: t.errCount,
      avgMs: t.durCnt ? Math.round(t.durSum / t.durCnt) : 0
    }));
  return {
    scope: "today",
    date: agg.dateStr,
    total: agg.total,
    ok: agg.ok,
    err: agg.err,
    blocked: agg.blocked,
    avgDurationMs: agg.durCnt ? Math.round(agg.durSum / agg.durCnt) : 0,
    topTools
  };
}

function readAuditRangeSync(auditFile, startPos, endPos) {
  const len = endPos - startPos;
  if (len <= 0) return { bytesRead: 0, text: "" };
  const fd = fs.openSync(auditFile, "r");
  const buf = Buffer.alloc(len);
  try {
    fs.readSync(fd, buf, 0, len, startPos);
  } finally {
    fs.closeSync(fd);
  }
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl === -1) {
    // Wait until a full newline-terminated JSONL record is written if reading incrementally
    return { completeBytes: 0, text: "", buf };
  }
  const completeBytes = lastNl + 1;
  return { completeBytes, text: buf.subarray(0, completeBytes).toString("utf8") };
}

function readTodayAuditStats(dataDir, dayStartMs, dateStr) {
  if (!dataDir) return null;
  const auditFile = path.resolve(dataDir, "audit.jsonl");
  try {
    if (!fs.existsSync(auditFile)) {
      AUDIT_STATS_CACHE.delete(auditFile);
      return null;
    }
    const stat = fs.statSync(auditFile);
    const ino = Number(stat.ino || 0);
    const cached = AUDIT_STATS_CACHE.get(auditFile);

    if (
      cached &&
      cached.dayStartMs === dayStartMs &&
      cached.ino === ino &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs
    ) {
      return buildCallStatsFromAgg(cached);
    }

    // Incremental append fast path
    if (
      cached &&
      cached.dayStartMs === dayStartMs &&
      cached.ino === ino &&
      stat.size >= cached.lastOffset &&
      (stat.size - cached.lastOffset) < MAX_AUDIT_TAIL_BYTES
    ) {
      if (stat.size === cached.lastOffset) {
        cached.size = stat.size;
        cached.mtimeMs = stat.mtimeMs;
        return buildCallStatsFromAgg(cached);
      }
      const chunk = readAuditRangeSync(auditFile, cached.lastOffset, stat.size);
      if (chunk.completeBytes > 0) {
        for (const line of chunk.text.split(/\r?\n/)) {
          if (!line || line[0] !== "{") continue;
          try { applyAuditRecord(cached, JSON.parse(line)); } catch {}
        }
        cached.lastOffset += chunk.completeBytes;
      }
      cached.size = stat.size;
      cached.mtimeMs = stat.mtimeMs;
      return buildCallStatsFromAgg(cached);
    }

    // Full tail scan (initial load, midnight rollover, rotation, or >8MB burst)
    const agg = createEmptyAuditAgg(dayStartMs, dateStr);
    agg.ino = ino;
    agg.size = stat.size;
    agg.mtimeMs = stat.mtimeMs;
    const startPos = Math.max(0, stat.size - MAX_AUDIT_TAIL_BYTES);
    if (stat.size > startPos) {
      const fd = fs.openSync(auditFile, "r");
      const len = stat.size - startPos;
      const buf = Buffer.alloc(len);
      try {
        fs.readSync(fd, buf, 0, len, startPos);
      } finally {
        fs.closeSync(fd);
      }
      const lastNl = buf.lastIndexOf(0x0a);
      const completeLen = lastNl >= 0 ? lastNl + 1 : len;
      const lines = buf.subarray(0, completeLen).toString("utf8").split(/\r?\n/);
      if (startPos > 0) lines.shift();
      for (const line of lines) {
        if (!line || line[0] !== "{") continue;
        try { applyAuditRecord(agg, JSON.parse(line)); } catch {}
      }
      agg.lastOffset = startPos + (lastNl >= 0 ? lastNl + 1 : 0);
    }
    if (AUDIT_STATS_CACHE.size >= 8 && !AUDIT_STATS_CACHE.has(auditFile)) {
      const oldestKey = AUDIT_STATS_CACHE.keys().next().value;
      if (oldestKey !== undefined) AUDIT_STATS_CACHE.delete(oldestKey);
    }
    AUDIT_STATS_CACHE.set(auditFile, agg);
    return buildCallStatsFromAgg(agg);
  } catch {
    return null;
  }
}

/**
 * Handle custom Admin Console API routes without cluttering upstream admin-console.mjs.
 * Returns true if the request was handled.
 */
export function handleCustomAdminRoutes({ req, res, url, dataDir, readAuditRecent, getRuntimeOverview, writeJson }) {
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
    const { dayStartMs, dateStr } = getLocalDayInfo();
    const cachedStats = readTodayAuditStats(dataDir, dayStartMs, dateStr);
    const recent10 = typeof readAuditRecent === "function" ? readAuditRecent({ limit: 10 }) : [];

    let callStats = cachedStats;
    if (!callStats) {
      const entries = typeof readAuditRecent === "function"
        ? readAuditRecent({ limit: 200 }).filter((e) => {
            const ts = Date.parse(e?.ts || "");
            return !Number.isFinite(ts) || ts >= dayStartMs;
          })
        : [];
      const fallbackAgg = createEmptyAuditAgg(dayStartMs, dateStr);
      for (const e of entries) {
        if (!e || !e.tool) continue;
        fallbackAgg.total += 1;
        if (e.blockedBy) fallbackAgg.blocked += 1;
        else if (e.ok === false) fallbackAgg.err += 1;
        else fallbackAgg.ok += 1;
        if (typeof e.durationMs === "number") {
          fallbackAgg.durSum += e.durationMs;
          fallbackAgg.durCnt += 1;
        }
        const name = String(e.tool || "unknown");
        const cur = fallbackAgg.toolMap.get(name) || { tool: name, count: 0, errCount: 0, durSum: 0, durCnt: 0 };
        cur.count += 1;
        if (e.ok === false || e.blockedBy) cur.errCount += 1;
        if (typeof e.durationMs === "number") {
          cur.durSum += e.durationMs;
          cur.durCnt += 1;
        }
        fallbackAgg.toolMap.set(name, cur);
      }
      callStats = buildCallStatsFromAgg(fallbackAgg);
    }

    writeJson(res, 200, {
      runtime,
      callStats,
      recentCalls: recent10
    });
    return true;
  }

  return false;
}
