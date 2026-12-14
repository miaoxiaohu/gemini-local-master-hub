import fs from "node:fs";
import path from "node:path";

/**
 * Lightweight runtime connection, client telemetry & per-user time-series tracker
 * for the Custom Argon Overview tab.
 * Supports hydrating the last 60 minutes of call history from audit.jsonl on startup.
 * Isolated from hub/server.mjs to keep upstream merges conflict-free.
 */
export function createRuntimeTracker({ dataDir = "", getOAuthStatus = null } = {}) {
  const startedAt = Date.now();
  const activeConnections = new Map();
  const recentClients = new Map();
  let totalHttpCalls = 0;
  let totalAuthFailures = 0;
  let nextConnSeq = 1;

  // Per-user time-series buckets:
  // - realtime: 10s bucket, 30 points (last 5 minutes)
  // - hourly:   60s bucket, 60 points (last 60 minutes)
  // - today:    15m bucket, local 00:00 -> now (up to 96 points)
  const RT_BUCKET_MS = 10_000;
  const RT_POINTS = 30;
  const HR_BUCKET_MS = 60_000;
  const HR_POINTS = 60;
  const TODAY_BUCKET_MS = 15 * 60_000;
  const MAX_TRACKED_USERS = 24;

  // Map<userLabel, Map<bucketTs, count>>
  const realtimeBuckets = new Map();
  const hourlyBuckets = new Map();
  const todayBuckets = new Map();

  function getLocalDayStartMs(nowMs = Date.now()) {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function incrementTodaySeries(userLabel, tsMs, nowMs = tsMs) {
    const dayStart = getLocalDayStartMs(nowMs);
    if (tsMs < dayStart || tsMs > nowMs + 60_000) return;
    const bucketTs = dayStart + Math.floor((tsMs - dayStart) / TODAY_BUCKET_MS) * TODAY_BUCKET_MS;
    let userMap = todayBuckets.get(userLabel);
    if (!userMap) {
      if (todayBuckets.size >= MAX_TRACKED_USERS) {
        const oldestUser = todayBuckets.keys().next().value;
        if (oldestUser !== undefined) todayBuckets.delete(oldestUser);
      }
      userMap = new Map();
      todayBuckets.set(userLabel, userMap);
    }
    userMap.set(bucketTs, (userMap.get(bucketTs) || 0) + 1);
    for (const ts of userMap.keys()) {
      if (ts < dayStart) userMap.delete(ts);
    }
  }

  function resolveUserLabel(principal, userNote) {
    const note = String(userNote || "").trim();
    if (note) return note;
    const p = String(principal || "unknown").trim();
    if (p === "legacy:secretPath" || p === "legacy") return "SecretPath";
    if (p.startsWith("oauth:")) return p.slice(6) || "OAuth";
    return p || "unknown";
  }

  function incrementSeries(store, userLabel, tsMs, bucketMs, keepPoints, nowMs = tsMs) {
    const bucketTs = Math.floor(tsMs / bucketMs) * bucketMs;
    const latestBucket = Math.floor(nowMs / bucketMs) * bucketMs;
    const cutoff = latestBucket - (keepPoints + 2) * bucketMs;
    if (bucketTs < cutoff) return;
    let userMap = store.get(userLabel);
    if (!userMap) {
      if (store.size >= MAX_TRACKED_USERS) {
        const oldestUser = store.keys().next().value;
        if (oldestUser !== undefined) store.delete(oldestUser);
      }
      userMap = new Map();
      store.set(userLabel, userMap);
    }
    userMap.set(bucketTs, (userMap.get(bucketTs) || 0) + 1);
    for (const ts of userMap.keys()) {
      if (ts < cutoff) userMap.delete(ts);
    }
  }

  // Track bare labels hydrated from audit.jsonl without an explicit userNote
  // so that if a live call arrives with a userNote for the same OAuth principal
  // (and no unambiguous mapping was available at startup), we can merge cleanly.
  const hydratedBareLabels = new Set();

  function buildOAuthNoteLookup() {
    const byClient = new Map();
    if (typeof getOAuthStatus !== "function") return byClient;
    try {
      const status = getOAuthStatus();
      const tokens = Array.isArray(status?.activeTokens) ? status.activeTokens : [];
      for (const t of tokens) {
        const note = String(t?.userNote || "").trim();
        if (!note) continue;
        const keys = new Set();
        if (t?.client_name) keys.add(String(t.client_name).trim());
        if (t?.client_id) keys.add(String(t.client_id).trim());
        for (const k of keys) {
          if (!byClient.has(k)) byClient.set(k, new Set());
          byClient.get(k).add(note);
        }
      }
    } catch {
      // Ignore lookup errors
    }
    return byClient;
  }

  function mergeSeriesStore(store, fromLabel, toLabel) {
    if (!fromLabel || !toLabel || fromLabel === toLabel) return;
    const fromMap = store.get(fromLabel);
    if (!fromMap) return;
    let toMap = store.get(toLabel);
    if (!toMap) {
      toMap = new Map();
      store.set(toLabel, toMap);
    }
    for (const [ts, count] of fromMap.entries()) {
      toMap.set(ts, (toMap.get(ts) || 0) + count);
    }
    store.delete(fromLabel);
  }

  function hydrateFromAuditLog() {
    if (!dataDir) return;
    const auditFile = path.join(dataDir, "audit.jsonl");
    try {
      if (!fs.existsSync(auditFile)) return;
      const stat = fs.statSync(auditFile);
      const maxBytes = 8 * 1024 * 1024;
      const startPos = Math.max(0, stat.size - maxBytes);
      const len = stat.size - startPos;
      if (len <= 0) return;
      const fd = fs.openSync(auditFile, "r");
      const buf = Buffer.alloc(len);
      try {
        fs.readSync(fd, buf, 0, len, startPos);
      } finally {
        fs.closeSync(fd);
      }
      const lines = buf.toString("utf8").split(/\r?\n/);
      if (startPos > 0) lines.shift(); // Drop potentially truncated first line
      const nowMs = Date.now();
      const hourCutoff = nowMs - (HR_POINTS + 1) * HR_BUCKET_MS;
      const dayStart = getLocalDayStartMs(nowMs);
      const minCutoff = Math.min(hourCutoff, dayStart);
      const oauthNotesByClient = buildOAuthNoteLookup();
      for (const line of lines) {
        if (!line || line[0] !== "{") continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        const tsMs = Date.parse(rec.ts || "");
        if (!Number.isFinite(tsMs) || tsMs < minCutoff || tsMs > nowMs + 60_000) continue;
        if (!rec.tool) continue;
        // Skip system/lifecycle audit entries without an authenticated caller principal
        const rawPrincipal = String(rec.principal || rec.clientId || "").trim();
        if (!rawPrincipal) continue;
        let effectiveNote = String(rec.userNote || "").trim();
        if (!effectiveNote && rawPrincipal.startsWith("oauth:")) {
          const clientKey = rawPrincipal.slice(6).trim();
          const matchedNotes = oauthNotesByClient.get(clientKey);
          if (matchedNotes && matchedNotes.size === 1) {
            effectiveNote = matchedNotes.values().next().value;
          }
        }
        const userLabel = resolveUserLabel(rawPrincipal, effectiveNote);
        if (!effectiveNote && rawPrincipal.startsWith("oauth:")) {
          hydratedBareLabels.add(userLabel);
        }
        incrementSeries(realtimeBuckets, userLabel, tsMs, RT_BUCKET_MS, RT_POINTS, nowMs);
        incrementSeries(hourlyBuckets, userLabel, tsMs, HR_BUCKET_MS, HR_POINTS, nowMs);
        incrementTodaySeries(userLabel, tsMs, nowMs);
      }
    } catch {
      // Non-fatal: startup hydration failure must never block server startup
    }
  }

  hydrateFromAuditLog();

  function buildSeriesSnapshot(store, nowMs, bucketMs, points) {
    const latestBucket = Math.floor(nowMs / bucketMs) * bucketMs;
    const buckets = [];
    for (let i = points - 1; i >= 0; i--) {
      buckets.push(latestBucket - i * bucketMs);
    }
    const cutoff = buckets[0];
    const userSeries = [];
    for (const [user, userMap] of store.entries()) {
      for (const ts of userMap.keys()) {
        if (ts < cutoff) userMap.delete(ts);
      }
      const counts = buckets.map((ts) => userMap.get(ts) || 0);
      const total = counts.reduce((a, b) => a + b, 0);
      if (total > 0) {
        userSeries.push({ user, total, counts });
      }
    }
    userSeries.sort((a, b) => b.total - a.total);
    let series = userSeries;
    if (userSeries.length > 8) {
      const top = userSeries.slice(0, 8);
      const rest = userSeries.slice(8);
      const otherCounts = new Array(points).fill(0);
      let otherTotal = 0;
      for (const s of rest) {
        otherTotal += s.total;
        for (let i = 0; i < points; i++) otherCounts[i] += s.counts[i];
      }
      top.push({ user: "Others", total: otherTotal, counts: otherCounts });
      series = top;
    }
    return {
      bucketSec: Math.round(bucketMs / 1000),
      buckets,
      series
    };
  }

  function buildTodaySeriesSnapshot(nowMs) {
    const dayStart = getLocalDayStartMs(nowMs);
    const currentIdx = Math.max(0, Math.floor((nowMs - dayStart) / TODAY_BUCKET_MS));
    const numBuckets = Math.min(96, Math.max(4, currentIdx + 1));
    const buckets = [];
    for (let i = 0; i < numBuckets; i++) {
      buckets.push(dayStart + i * TODAY_BUCKET_MS);
    }
    const userSeries = [];
    for (const [user, userMap] of todayBuckets.entries()) {
      for (const ts of userMap.keys()) {
        if (ts < dayStart) userMap.delete(ts);
      }
      const counts = buckets.map((ts) => userMap.get(ts) || 0);
      const total = counts.reduce((a, b) => a + b, 0);
      if (total > 0) {
        userSeries.push({ user, total, counts });
      }
    }
    userSeries.sort((a, b) => b.total - a.total);
    let series = userSeries;
    if (userSeries.length > 8) {
      const top = userSeries.slice(0, 8);
      const rest = userSeries.slice(8);
      const otherCounts = new Array(buckets.length).fill(0);
      let otherTotal = 0;
      for (const s of rest) {
        otherTotal += s.total;
        for (let i = 0; i < buckets.length; i++) otherCounts[i] += s.counts[i];
      }
      top.push({ user: "Others", total: otherTotal, counts: otherCounts });
      series = top;
    }
    return {
      bucketSec: Math.round(TODAY_BUCKET_MS / 1000),
      dayStart,
      buckets,
      series
    };
  }

  function recordRecentClient({ principal, userNote, ip, toolLabel }) {
    const key = `${principal || "unknown"}|${userNote || ""}|${ip || ""}`;
    const existing = recentClients.get(key);
    const nowIso = new Date().toISOString();
    if (existing) {
      existing.lastSeenAt = nowIso;
      existing.callCount += 1;
      if (toolLabel) existing.lastTool = toolLabel;
      recentClients.delete(key);
      recentClients.set(key, existing);
      return;
    }
    if (recentClients.size >= 50) {
      const oldestKey = recentClients.keys().next().value;
      if (oldestKey !== undefined) recentClients.delete(oldestKey);
    }
    recentClients.set(key, {
      key,
      principal: principal || "unknown",
      userNote: userNote || "",
      ip: ip || "-",
      lastSeenAt: nowIso,
      callCount: 1,
      lastTool: toolLabel || ""
    });
  }

  function beginRequest({ principal, userNote, ip, body }) {
    const nowMs = Date.now();
    const rpcMethod = String(body?.method || "unknown");
    const rpcTool = rpcMethod === "tools/call" ? String(body?.params?.name || "") : "";
    const connId = `c_${nextConnSeq++}`;
    totalHttpCalls += 1;
    const userLabel = resolveUserLabel(principal, userNote);
    if (userNote && String(principal || "").startsWith("oauth:")) {
      const bareLabel = resolveUserLabel(principal, "");
      if (bareLabel !== userLabel && hydratedBareLabels.has(bareLabel)) {
        mergeSeriesStore(realtimeBuckets, bareLabel, userLabel);
        mergeSeriesStore(hourlyBuckets, bareLabel, userLabel);
        mergeSeriesStore(todayBuckets, bareLabel, userLabel);
        hydratedBareLabels.delete(bareLabel);
      }
    } else if (!userNote && hydratedBareLabels.has(userLabel)) {
      hydratedBareLabels.delete(userLabel);
    }
    if (rpcMethod === "tools/call") {
      incrementSeries(realtimeBuckets, userLabel, nowMs, RT_BUCKET_MS, RT_POINTS, nowMs);
      incrementSeries(hourlyBuckets, userLabel, nowMs, HR_BUCKET_MS, HR_POINTS, nowMs);
      incrementTodaySeries(userLabel, nowMs, nowMs);
    }
    activeConnections.set(connId, {
      id: connId,
      principal,
      userNote: userNote || "",
      method: rpcMethod,
      toolName: rpcTool,
      ip,
      startedAt: new Date(nowMs).toISOString()
    });
    recordRecentClient({
      principal,
      userNote: userNote || "",
      ip,
      toolLabel: rpcTool || rpcMethod
    });
    return connId;
  }

  function endRequest(connId) {
    if (connId) activeConnections.delete(connId);
  }

  function recordAuthFailure() {
    totalAuthFailures += 1;
  }

  function getOverview() {
    const nowMs = Date.now();
    return {
      startedAt,
      uptimeSec: Math.floor((nowMs - startedAt) / 1000),
      memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      nodeVersion: process.version,
      activeConnections: Array.from(activeConnections.values()),
      recentClients: Array.from(recentClients.values())
        .sort((a, b) => String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || "")))
        .slice(0, 12),
      totalHttpCalls,
      totalAuthFailures,
      callSeries: {
        today: buildTodaySeriesSnapshot(nowMs),
        realtime: buildSeriesSnapshot(realtimeBuckets, nowMs, RT_BUCKET_MS, RT_POINTS),
        hourly: buildSeriesSnapshot(hourlyBuckets, nowMs, HR_BUCKET_MS, HR_POINTS)
      }
    };
  }

  return {
    beginRequest,
    endRequest,
    recordAuthFailure,
    getOverview
  };
}
