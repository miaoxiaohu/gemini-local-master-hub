/**
 * Lightweight runtime connection & client telemetry tracker for the Custom Argon Overview tab.
 * Isolated from hub/server.mjs to keep upstream merges conflict-free.
 */
export function createRuntimeTracker() {
  const startedAt = Date.now();
  const activeConnections = new Map();
  const recentClients = new Map();
  let totalHttpCalls = 0;
  let totalAuthFailures = 0;
  let nextConnSeq = 1;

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
    const rpcMethod = String(body?.method || "unknown");
    const rpcTool = rpcMethod === "tools/call" ? String(body?.params?.name || "") : "";
    const connId = `c_${nextConnSeq++}`;
    totalHttpCalls += 1;
    activeConnections.set(connId, {
      id: connId,
      principal,
      userNote: userNote || "",
      method: rpcMethod,
      toolName: rpcTool,
      ip,
      startedAt: new Date().toISOString()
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
    return {
      startedAt,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      nodeVersion: process.version,
      activeConnections: Array.from(activeConnections.values()),
      recentClients: Array.from(recentClients.values())
        .sort((a, b) => String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || "")))
        .slice(0, 12),
      totalHttpCalls,
      totalAuthFailures
    };
  }

  return {
    beginRequest,
    endRequest,
    recordAuthFailure,
    getOverview
  };
}
