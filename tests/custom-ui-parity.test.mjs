import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadCustomConsoleHtml } from "../hub/custom-ui/custom-console-hook.mjs";
import { createRuntimeTracker } from "../hub/custom-ui/runtime-tracker.mjs";
import { startAdminConsole } from "../hub/admin-console.mjs";
import { findLocalChromeExecutable } from "../hub/devtools-bridge.mjs";

const REPO_DIR = path.resolve(import.meta.dirname, "..");
const ADMIN_CONSOLE_PATH = path.join(REPO_DIR, "hub", "admin-console.mjs");
const CUSTOM_HTML_PATH = path.join(REPO_DIR, "hub", "custom-ui", "console.html");

// Upstream endpoints intentionally replaced or not needed in the custom Argon UI
const IGNORED_UPSTREAM_APIS = new Set([
  "/api/pick-folder" // Replaced by in-browser folder picker modal (/api/fs-dirs)
]);

// Upstream data-action handlers intentionally replaced or omitted
const IGNORED_UPSTREAM_ACTIONS = new Set([]);

test("custom-ui parity: all upstream /api/* endpoints and data-actions are wired into hub/custom-ui/console.html", () => {
  const upstreamSrc = fs.readFileSync(ADMIN_CONSOLE_PATH, "utf8");
  const customHtml = fs.readFileSync(CUSTOM_HTML_PATH, "utf8");

  // 1. Scan upstream backend routes: url.pathname === "/api/..."
  const apiMatches = [...upstreamSrc.matchAll(/url\.pathname\s*===\s*["'](\/api\/[a-z0-9/_-]+)["']/gi)].map((m) => m[1]);
  const upstreamApis = [...new Set(apiMatches)].sort();
  const missingApis = upstreamApis.filter((ep) => !IGNORED_UPSTREAM_APIS.has(ep) && !customHtml.includes(ep));
  assert.deepEqual(
    missingApis,
    [],
    `发现上游新增 API 尚未接入 hub/custom-ui/console.html: ${missingApis.join(", ")}。请查看 docs/CUSTOM_UI_UPGRADE.md 按需补充对应卡片或加入 IGNORED_UPSTREAM_APIS。`
  );

  // 2. Scan upstream default UI data-action="..."
  const actionMatches = [...upstreamSrc.matchAll(/data-action=["']([a-z0-9_-]+)["']/gi)].map((m) => m[1]);
  const upstreamActions = [...new Set(actionMatches)].sort();
  const missingActions = upstreamActions.filter(
    (act) => !IGNORED_UPSTREAM_ACTIONS.has(act) && !customHtml.includes(`"${act}"`) && !customHtml.includes(`'${act}'`)
  );
  assert.deepEqual(
    missingActions,
    [],
    `发现上游新增 UI 动作 (data-action) 尚未接入 hub/custom-ui/console.html: ${missingActions.join(", ")}。`
  );
});

test("custom-ui integrity: console.html inline <script> parses cleanly and serves / + /api/overview", async () => {
  const rendered = loadCustomConsoleHtml("test-csrf-token-123");
  assert.ok(rendered && rendered.includes("LuCI Argon Console"), "Expected custom Argon HTML");
  assert.ok(rendered.includes('"test-csrf-token-123"'), "Expected injected CSRF token");

  // Syntax-check inline <script>
  const match = rendered.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, "Expected inline <script> block in console.html");
  const tmpJs = path.join(os.tmpdir(), `custom_ui_check_${process.pid}.js`);
  fs.writeFileSync(tmpJs, match[1], "utf8");
  try {
    execFileSync(process.execPath, ["--check", tmpJs], { stdio: "pipe" });
  } finally {
    try { fs.unlinkSync(tmpJs); } catch {}
  }

  // Live HTTP smoke test on ephemeral port
  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "2.0.6",
    dataDir: path.join(REPO_DIR, "hub"),
    getConfig: () => ({ readOnlyMode: false, disableShell: false, secretShield: true, sensitivePathGuard: true, authMode: "legacy", allowedRoots: [] }),
    updateConfig: (p) => p,
    rotateSecretPath: () => ({ masked: "/mcp-***" }),
    getOAuthStatus: () => ({ pin: "ABCD-1234-5678", pinNote: "", activeTokens: [] }),
    rotatePin: () => "WXYZ-9876-5432",
    revokeAllTokens: () => ({ revokedTokens: 0 }),
    revokeToken: () => true,
    getAgents: () => [],
    setAgentEnabled: () => {},
    readAuditRecent: () => [],
    getRuntimeOverview: () => ({ startedAt: Date.now(), uptimeSec: 5, memoryMb: 40, nodeVersion: process.version, activeConnections: [], recentClients: [], totalHttpCalls: 1, totalAuthFailures: 0 }),
    maskSecretPath: (p) => p || "/***"
  });

  await new Promise((r) => handle.server.once("listening", r));
  const port = handle.server.address().port;
  try {
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes("LuCI Argon Console"));

    const ovRes = await fetch(`http://127.0.0.1:${port}/api/overview`, {
      headers: { "X-CSRF-Token": handle.csrfToken }
    });
    assert.equal(ovRes.status, 200);
    const ovJson = await ovRes.json();
    assert.equal(ovJson.runtime.totalHttpCalls, 1);
    assert.ok(Array.isArray(ovJson.recentCalls));
  } finally {
    handle.close();
  }
});

test("runtime-tracker: records per-user realtime & hourly callSeries buckets accurately", () => {
  const tracker = createRuntimeTracker();
  const c1 = tracker.beginRequest({ principal: "oauth:Gemini", userNote: "手机 Gemini", ip: "1.2.3.4", body: { method: "tools/call", params: { name: "list_dir" } } });
  const c2 = tracker.beginRequest({ principal: "oauth:Gemini", userNote: "手机 Gemini", ip: "1.2.3.4", body: { method: "tools/call", params: { name: "read_file" } } });
  const c3 = tracker.beginRequest({ principal: "legacy:secretPath", userNote: "", ip: "127.0.0.1", body: { method: "tools/call", params: { name: "git_inspect" } } });
  tracker.endRequest(c1);
  tracker.endRequest(c2);
  tracker.endRequest(c3);

  const ov = tracker.getOverview();
  assert.equal(ov.totalHttpCalls, 3);
  assert.equal(ov.callSeries.realtime.buckets.length, 30);
  assert.equal(ov.callSeries.hourly.buckets.length, 60);
  assert.equal(ov.callSeries.realtime.series.length, 2);
  assert.equal(ov.callSeries.realtime.series[0].user, "手机 Gemini");
  assert.equal(ov.callSeries.realtime.series[0].total, 2);
  assert.equal(ov.callSeries.realtime.series[1].user, "SecretPath");
  assert.equal(ov.callSeries.realtime.series[1].total, 1);

  // Verify startup hydration from audit.jsonl
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-tracker-"));
  try {
    const nowIso = new Date().toISOString();
    const tenMinAgoIso = new Date(Date.now() - 10 * 60_000).toISOString();
    const twoHoursAgoIso = new Date(Date.now() - 120 * 60_000).toISOString();
    const lines = [
      JSON.stringify({ ts: nowIso, tool: "list_dir", principal: "oauth:Gemini", userNote: "办公室电脑" }),
      JSON.stringify({ ts: tenMinAgoIso, tool: "read_file", principal: "oauth:Gemini", userNote: "办公室电脑" }),
      JSON.stringify({ ts: twoHoursAgoIso, tool: "old_call", principal: "oauth:Old", userNote: "旧记录" })
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(tmpDir, "audit.jsonl"), lines, "utf8");

    const hydrated = createRuntimeTracker({ dataDir: tmpDir }).getOverview();
    assert.equal(hydrated.callSeries.hourly.series.length, 1);
    assert.equal(hydrated.callSeries.hourly.series[0].user, "办公室电脑");
    assert.equal(hydrated.callSeries.hourly.series[0].total, 2);
    assert.equal(hydrated.callSeries.realtime.series.length, 1);
    assert.equal(hydrated.callSeries.realtime.series[0].total, 1);

    // Verify audit.jsonl entries without userNote merge cleanly with active OAuth userNote
    // and system audit lines without principal do not create a phantom SecretPath curve
    const linesNoNote = [
      JSON.stringify({ ts: nowIso, tool: "read_file", principal: "oauth:Google" }),
      JSON.stringify({ ts: tenMinAgoIso, tool: "list_dir", principal: "oauth:Google" }),
      JSON.stringify({ ts: nowIso, event: "oauth_approved", detail: "system event without principal" })
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(tmpDir, "audit.jsonl"), linesNoNote, "utf8");

    const trackerWithOAuth = createRuntimeTracker({
      dataDir: tmpDir,
      getOAuthStatus: () => ({ activeTokens: [{ client_name: "Google", userNote: "主账号" }] })
    });
    const cLive = trackerWithOAuth.beginRequest({
      principal: "oauth:Google",
      userNote: "主账号",
      ip: "127.0.0.1",
      body: { method: "tools/call", params: { name: "git_inspect" } }
    });
    trackerWithOAuth.endRequest(cLive);
    const ovMerged = trackerWithOAuth.getOverview();
    assert.equal(ovMerged.callSeries.hourly.series.length, 1);
    assert.equal(ovMerged.callSeries.hourly.series[0].user, "主账号");
    assert.equal(ovMerged.callSeries.hourly.series[0].total, 3);

    // Verify dynamic merge fallback even when getOAuthStatus is omitted
    const trackerFallback = createRuntimeTracker({ dataDir: tmpDir });
    const cLive2 = trackerFallback.beginRequest({
      principal: "oauth:Google",
      userNote: "主账号",
      ip: "127.0.0.1",
      body: { method: "tools/call", params: { name: "git_inspect" } }
    });
    trackerFallback.endRequest(cLive2);
    const ovFallback = trackerFallback.getOverview();
    assert.equal(ovFallback.callSeries.hourly.series.length, 1);
    assert.equal(ovFallback.callSeries.hourly.series[0].user, "主账号");
    assert.equal(ovFallback.callSeries.hourly.series[0].total, 3);
    assert.ok(ovFallback.callSeries.today, "Expected today callSeries");
    assert.equal(ovFallback.callSeries.today.bucketSec, 900);
    assert.equal(ovFallback.callSeries.today.series.length, 1);
    assert.equal(ovFallback.callSeries.today.series[0].user, "主账号");
    assert.equal(ovFallback.callSeries.today.series[0].total, 3);

    // Verify today's stats are NOT capped at 200 and exclude yesterday's entries
    const d0 = new Date();
    d0.setHours(0, 0, 0, 0);
    const yesterdayIso = new Date(d0.getTime() - 3600_000).toISOString();
    const bulkLines = [JSON.stringify({ ts: yesterdayIso, tool: "old_tool", ok: true, durationMs: 10, principal: "oauth:Google" })];
    for (let i = 0; i < 235; i++) {
      bulkLines.push(JSON.stringify({ ts: nowIso, tool: i % 2 === 0 ? "read_file" : "run_script", ok: true, durationMs: 20, principal: "oauth:Google" }));
    }
    fs.writeFileSync(path.join(tmpDir, "audit.jsonl"), bulkLines.join("\n") + "\n", "utf8");
    const todayTracker = createRuntimeTracker({
      dataDir: tmpDir,
      getOAuthStatus: () => ({ activeTokens: [{ client_name: "Google", userNote: "主账号" }] })
    });
    const ov235 = todayTracker.getOverview();
    assert.equal(ov235.callSeries.today.series[0].total, 235);

    // Verify initialize / tools/list increment totalHttpCalls & recentClients WITHOUT inflating callSeries,
    // whereas tools/call DOES increment callSeries
    const trackerRpc = createRuntimeTracker({ dataDir: tmpDir });
    const cInit = trackerRpc.beginRequest({
      principal: "oauth:Google",
      userNote: "主账号",
      ip: "127.0.0.1",
      body: { method: "initialize" }
    });
    trackerRpc.endRequest(cInit);
    const cList = trackerRpc.beginRequest({
      principal: "oauth:Google",
      userNote: "主账号",
      ip: "127.0.0.1",
      body: { method: "tools/list" }
    });
    trackerRpc.endRequest(cList);
    const ovRpc1 = trackerRpc.getOverview();
    assert.equal(ovRpc1.totalHttpCalls, 2);
    assert.equal(ovRpc1.recentClients.length, 1);
    assert.equal(ovRpc1.callSeries.today.series[0].total, 235);

    const cCall = trackerRpc.beginRequest({
      principal: "oauth:Google",
      userNote: "主账号",
      ip: "127.0.0.1",
      body: { method: "tools/call", params: { name: "read_file" } }
    });
    trackerRpc.endRequest(cCall);
    const ovRpc2 = trackerRpc.getOverview();
    assert.equal(ovRpc2.totalHttpCalls, 3);
    assert.equal(ovRpc2.callSeries.today.series[0].total, 236);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("/api/overview incremental cache & /api/fs-dirs safe errors", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-ov-cache-"));
  const auditFile = path.join(tmpDir, "audit.jsonl");
  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    auditFile,
    [
      JSON.stringify({ ts: nowIso, tool: "read_file", ok: true, durationMs: 10 }),
      JSON.stringify({ ts: nowIso, tool: "list_dir", ok: false, durationMs: 30 })
    ].join("\n") + "\n",
    "utf8"
  );

  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "2.10.0",
    dataDir: tmpDir,
    getConfig: () => ({ readOnlyMode: false, disableShell: false, secretShield: true, sensitivePathGuard: true, authMode: "legacy", allowedRoots: [] }),
    updateConfig: (p) => p,
    rotateSecretPath: () => ({ masked: "/mcp-***" }),
    getOAuthStatus: () => ({ pin: "ABCD-1234-5678", pinNote: "", activeTokens: [] }),
    rotatePin: () => "WXYZ-9876-5432",
    revokeAllTokens: () => ({ revokedTokens: 0 }),
    revokeToken: () => true,
    getAgents: () => [],
    setAgentEnabled: () => {},
    readAuditRecent: () => [],
    getRuntimeOverview: () => ({ startedAt: Date.now(), uptimeSec: 1, memoryMb: 30, nodeVersion: process.version, activeConnections: [], recentClients: [], totalHttpCalls: 0, totalAuthFailures: 0 }),
    maskSecretPath: (p) => p || "/***"
  });
  await new Promise((r) => handle.server.once("listening", r));
  const port = handle.server.address().port;
  const headers = { "X-CSRF-Token": handle.csrfToken };

  try {
    const r1 = await (await fetch(`http://127.0.0.1:${port}/api/overview`, { headers })).json();
    assert.equal(r1.callStats.total, 2);
    assert.equal(r1.callStats.ok, 1);
    assert.equal(r1.callStats.err, 1);

    // Append new record -> incremental cache must reflect total=3
    fs.appendFileSync(auditFile, JSON.stringify({ ts: nowIso, tool: "read_file", ok: true, durationMs: 20 }) + "\n", "utf8");
    const r2 = await (await fetch(`http://127.0.0.1:${port}/api/overview`, { headers })).json();
    assert.equal(r2.callStats.total, 3);
    assert.equal(r2.callStats.ok, 2);

    // Truncate/replace file -> cache invalidates cleanly
    fs.writeFileSync(auditFile, JSON.stringify({ ts: nowIso, tool: "grep_search", ok: true, durationMs: 5 }) + "\n", "utf8");
    const r3 = await (await fetch(`http://127.0.0.1:${port}/api/overview`, { headers })).json();
    assert.equal(r3.callStats.total, 1);
    assert.equal(r3.callStats.topTools[0].tool, "grep_search");

    // /api/fs-dirs generic error (no ENOENT/path leak) & Windows drive normalization
    const missingDir = path.join(tmpDir, "definitely-missing-subdir-xyz");
    const fsErrRes = await fetch(`http://127.0.0.1:${port}/api/fs-dirs?dir=${encodeURIComponent(missingDir)}`, { headers });
    assert.equal(fsErrRes.status, 400);
    const fsErrJson = await fsErrRes.json();
    assert.equal(fsErrJson.ok, false);
    assert.equal(fsErrJson.error, "Cannot read directory (not found or permission denied)");
    assert.ok(!fsErrJson.error.includes("definitely-missing-subdir-xyz"));

    if (process.platform === "win32") {
      const sysDrive = (process.env.SystemDrive || "C:").slice(0, 2);
      const driveRes = await (await fetch(`http://127.0.0.1:${port}/api/fs-dirs?dir=${encodeURIComponent(sysDrive)}`, { headers })).json();
      assert.equal(driveRes.ok, true);
      assert.equal(driveRes.current.toUpperCase(), `${sysDrive.toUpperCase()}\\`);
    }
  } finally {
    handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("devtools-bridge & win32-desktop DLL cache / KeysB64 parity", () => {
  assert.equal(typeof findLocalChromeExecutable("", "canary"), "string");

  const psPath = path.join(REPO_DIR, "hub", "win32-desktop.ps1");
  const psSrc = fs.readFileSync(psPath, "utf8");
  assert.match(psSrc, /\[string\]\$KeysB64\s*=/);

  if (process.platform === "win32") {
    for (let i = 0; i < 2; i++) {
      const raw = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-File", psPath, "-Action", "list-windows", "-OnScreenOnly", "0"],
        { encoding: "utf8", timeout: 15000 }
      );
      const parsed = JSON.parse(raw.trim());
      assert.equal(parsed.ok, true);
      assert.equal(parsed.backend, "win32-native-fallback");
    }
  }
});
