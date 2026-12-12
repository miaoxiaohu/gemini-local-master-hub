import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadCustomConsoleHtml } from "../hub/custom-ui/custom-console-hook.mjs";
import { createRuntimeTracker } from "../hub/custom-ui/runtime-tracker.mjs";
import { startAdminConsole } from "../hub/admin-console.mjs";
import { buildPowershellInvocation, stripPowershellClixml } from "../hub/lib/exec-utils.mjs";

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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("win32-desktop fallback parity: actions and parameter flags match win32-desktop.ps1", () => {
  const psPath = path.join(REPO_DIR, "hub", "win32-desktop.ps1");
  const psSrc = fs.readFileSync(psPath, "utf8");
  const paramBlockMatch = psSrc.match(/param\s*\(([\s\S]*?)\r?\n\)/);
  assert.ok(paramBlockMatch, "Expected param(...) block in hub/win32-desktop.ps1");
  const paramBlock = paramBlockMatch[1];

  const validParams = new Set([...paramBlock.matchAll(/\$([A-Za-z0-9_]+)/g)].map((m) => m[1]));
  const actionSetMatch = paramBlock.match(/\[ValidateSet\(([^)]+)\)\]\s*\r?\n\s*\[string\]\$Action/);
  assert.ok(actionSetMatch, "Expected ValidateSet on $Action in hub/win32-desktop.ps1");
  const validActions = new Set([...actionSetMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));

  const callerFiles = [
    path.join(REPO_DIR, "hub", "server.mjs"),
    path.join(REPO_DIR, "hub", "tools", "desktop-tools.mjs")
  ];
  for (const file of callerFiles) {
    const src = fs.readFileSync(file, "utf8");
    const blocks = [...src.matchAll(/const\s+psArgs\s*=\s*\[([\s\S]*?)runWin32DesktopFallback\(/g)];
    assert.ok(blocks.length > 0, `Expected runWin32DesktopFallback call(s) in ${path.basename(file)}`);
    for (const m of blocks) {
      const snippet = m[1];
      for (const actMatch of snippet.matchAll(/"-Action"\s*,\s*"([^"]+)"/g)) {
        assert.ok(
          validActions.has(actMatch[1]),
          `${path.basename(file)} passes invalid -Action "${actMatch[1]}" (valid: ${[...validActions].join(", ")})`
        );
      }
      for (const flagMatch of snippet.matchAll(/"-([A-Z][A-Za-z0-9_]*)"/g)) {
        assert.ok(
          validParams.has(flagMatch[1]),
          `${path.basename(file)} passes unknown parameter -${flagMatch[1]} (valid: ${[...validParams].join(", ")})`
        );
      }
    }
  }

  if (process.platform === "win32") {
    const raw = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psPath, "-Action", "list-windows", "-OnScreenOnly", "0"],
      { encoding: "utf8", timeout: 15000 }
    );
    const parsed = JSON.parse(raw.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.backend, "win32-native-fallback");
    assert.ok(Array.isArray(parsed.windows));

    const clipRaw = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psPath, "-Action", "clipboard-read", "-IncludeText", "0"],
      { encoding: "utf8", timeout: 15000 }
    );
    const clip = JSON.parse(clipRaw.trim());
    assert.equal(clip.ok, true);
    assert.equal(clip.backend, "win32-native-fallback");
    assert.equal(typeof clip.has_text, "boolean");
    assert.equal(typeof clip.has_image, "boolean");
    assert.equal(typeof clip.has_files, "boolean");
  }
});

test("exec-utils: PowerShell invocation uses Text output and strips CLIXML noise", () => {
  const inv = buildPowershellInvocation("Write-Host 'hello'");
  assert.ok(inv.args.includes("-OutputFormat"));
  assert.ok(inv.args.includes("Text"));
  inv.cleanup();

  const clixmlSample = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="information"><ToString>hi</ToString></Obj></Objs>\r\nreal error line';
  assert.equal(stripPowershellClixml(clixmlSample), "real error line");
  assert.equal(stripPowershellClixml("plain stderr"), "plain stderr");
});
