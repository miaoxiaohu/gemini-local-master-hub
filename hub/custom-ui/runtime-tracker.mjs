/**
 * Lightweight runtime connection, client telemetry & per-user time-series tracker
 * for the Custom Argon Overview tab.
 * Isolated from hub/server.mjs to keep upstream merges conflict-free.
 */
export function createRuntimeTracker() {
  const startedAt = Date.now();
  const activeConnections = new Map();
  const recentClients = new Map();
  let totalHttpCalls = 0;
  let totalAuthFailures = 0;
  let nextConnSeq = 1;

  // Per-user time-series buckets:
  // - realtime: 10s bucket, 30 points (last 5 minutes)
  // - hourly:   60s bucket, 60 points (last 60 minutes)
  const RT_BUCKET_MS = 10_000;
  const RT_POINTS = 30;
  const HR_BUCKET_MS = 60_000;
  const HR_POINTS = 60;
  const MAX_TRACKED_USERS = 24;

  // Map<userLabel, Map<bucketTs, count>>
  const realtimeBuckets = new Map();
  const hourlyBuckets = new Map();

  function resolveUserLabel(principal, userNote) {
    const note = String(userNote || "").trim();
    if (note) return note;
    const p = String(principal || "unknown").trim();
    if (p === "legacy:secretPath") return "SecretPath";
    if (p.startsWith("oauth:")) return p.slice(6) || "OAuth";
    return p || "unknown";
  }

  function incrementSeries(store, userLabel, nowMs, bucketMs, keepPoints) {
    const bucketTs = Math.floor(nowMs / bucketMs) * bucketMs;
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
    const cutoff = bucketTs - (keepPoints + 2) * bucketMs;
    for (const ts of userMap.keys()) {
      if (ts < cutoff) userMap.delete(ts);
    }
  }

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
    // Keep top 8 users, aggregate any remaining into "Others"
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
    incrementSeries(realtimeBuckets, userLabel, nowMs, RT_BUCKET_MS, RT_POINTS);
    incrementSeries(hourlyBuckets, userLabel, nowMs, HR_BUCKET_MS, HR_POINTS);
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
