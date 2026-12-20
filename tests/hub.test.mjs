import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  evaluateToolPolicy,
  mergeSecurityProfile,
  isLoopbackHttpUrl,
  validateToolPathArgs,
  createFileReceiptLedger,
  redactSecrets,
  redactDeep,
  checkSensitivePath,
  resolvePathWithSecurity,
  createClientResourceLocker
} from "../hub/security-core.mjs";
import {
  editFileSafe,
  batchReadSafe,
  batchEditSafe,
  batchOutlineSafe,
  fsManageSafe,
  batchSearchSafe,
  grepSearchSafe,
  codeOutlineSafe,
  findFilesSafe,
  compactLogSafe,
  createCheckpointStore,
  createSharedMemorySync,
  pruneHubStorage,
  projectBootstrapSafe,
  configureEditBackupDir,
  getEditBackupDir
} from "../hub/local-tools.mjs";
import { createMcpHubManager, scanLocalMcpConfigs } from "../hub/mcp-hub.mjs";
import { runDoctor, installAgentRule } from "../hub/doctor.mjs";
import { notifyDesktop } from "../hub/local-tools.mjs";
import { startAdminConsole } from "../hub/admin-console.mjs";
import { createOAuth2Manager } from "../hub/oauth2.mjs";
import { TOOL_GROUPS, isToolEnabledForGroups } from "../hub/tools/tool-groups.mjs";
import {
  suggestClosestTools,
  computeToolMetrics,
  validatePolicyPatch,
  buildOpenApiSpec,
  matchAllowedCorsOrigin
} from "../hub/lib/openapi-bridge.mjs";
import { createTerminalSessionManager } from "../hub/lib/terminal-sessions.mjs";
import { registerPipelineTools } from "../hub/tools/pipeline-tools.mjs";
import { systemInspectSafe } from "../hub/lib/system-inspect.mjs";
import { buildPowershellInvocation, stripPowershellClixml } from "../hub/lib/exec-utils.mjs";

import { configureDevtoolsBridge, getDevtoolsStatus, findLocalChromeExecutable } from "../hub/devtools-bridge.mjs";

test("evaluateToolPolicy enforces pauseWrites (423) and standard/readonly profiles", () => {
  const paused = evaluateToolPolicy("edit_file", {}, { pauseWrites: true });
  assert.equal(paused.allowed, false);
  assert.match(paused.reason, /423 Locked/);

  const stdShell = evaluateToolPolicy("run_shell", {}, { securityProfile: "standard" });
  assert.equal(stdShell.allowed, false);

  const stdEdit = evaluateToolPolicy("edit_file", {}, { securityProfile: "standard" });
  assert.equal(stdEdit.allowed, true);

  const stdChecks = evaluateToolPolicy("run_checks", {}, { securityProfile: "standard" });
  assert.equal(stdChecks.allowed, false);

  const roEdit = evaluateToolPolicy("edit_file", {}, { securityProfile: "readonly" });
  assert.equal(roEdit.allowed, false);

  // Regression: restore_checkpoint & mcp_hub(call) must not bypass pauseWrites / readonly / disableShell / standard
  assert.equal(evaluateToolPolicy("fs_manage", { action: "restore_checkpoint" }, { pauseWrites: true }).allowed, false);
  assert.equal(evaluateToolPolicy("fs_manage", { action: "restore_checkpoint" }, { securityProfile: "readonly" }).allowed, false);
  assert.equal(evaluateToolPolicy("fs_manage", { action: "list_checkpoints" }, { pauseWrites: true }).allowed, true);
  assert.equal(evaluateToolPolicy("mcp_hub", { action: "call" }, { pauseWrites: true }).allowed, false);
  assert.equal(evaluateToolPolicy("mcp_hub", { action: "call" }, { securityProfile: "readonly" }).allowed, false);
  assert.equal(evaluateToolPolicy("mcp_hub", { action: "call" }, { securityProfile: "standard" }).allowed, false);
  assert.equal(evaluateToolPolicy("mcp_hub", { action: "search" }, { disableShell: true }).allowed, false);
  assert.equal(evaluateToolPolicy("mcp_hub", { action: "list_servers" }, { pauseWrites: true }).allowed, true);
  assert.equal(evaluateToolPolicy("mcp_ext_demo__echo", {}, { pauseWrites: true }).allowed, false);
});

test("editFileSafe detects expectedSha256 conflicts before writing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-sha-"));
  try {
    const filePath = path.join(dir, "sample.txt");
    fs.writeFileSync(filePath, "hello world\n", "utf8");
    const conflict = editFileSafe({
      filePath,
      target: "hello",
      replacement: "hi",
      expectedSha256: "0000000000000000000000000000000000000000000000000000000000000000"
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflict, true);
    assert.equal(fs.readFileSync(filePath, "utf8"), "hello world\n");

    const ok = editFileSafe({
      filePath,
      target: "hello",
      replacement: "hi",
      expectedSha256: conflict.actualSha256,
      dryRun: true
    });
    assert.equal(ok.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("batchEditSafe + createCheckpointStore record and restore checkpoints cleanly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-cp-"));
  const dataDir = path.join(dir, "data");
  try {
    const f1 = path.join(dir, "a.txt");
    const f2 = path.join(dir, "b.txt");
    fs.writeFileSync(f1, "v1\n", "utf8");
    fs.writeFileSync(f2, "v1\n", "utf8");

    const bak1 = path.join(dataDir, "bak_a");
    const bak2 = path.join(dataDir, "bak_b");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(bak1, "v1\n", "utf8");
    fs.writeFileSync(bak2, "v1\n", "utf8");

    const res = batchEditSafe(
      [
        { filePath: f1, target: "v1", replacement: "v2" },
        { filePath: f2, target: "v1", replacement: "v2" }
      ],
      (p) => path.resolve(p),
      { dryRun: false }
    );
    assert.equal(res.ok, true);
    assert.equal(fs.readFileSync(f1, "utf8"), "v2\n");

    const cpStore = createCheckpointStore({ dataDir });
    const cp = cpStore.recordCheckpoint({
      tool: "batch_edit",
      files: [
        { ...res.files[0], backupPath: bak1 },
        { ...res.files[1], backupPath: bak2 }
      ]
    });
    const list = cpStore.listCheckpoints();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, cp.id);

    const restored = cpStore.restoreCheckpoint(cp.id);
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredCount, 2);
    assert.equal(fs.readFileSync(f1, "utf8"), "v1\n");
    assert.equal(fs.readFileSync(f2, "utf8"), "v1\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("compactLogSafe identifies test/build frameworks", () => {
  const head = Array.from({ length: 40 }, (_, i) => `ok line ${i}`).join("\n");
  const tail = Array.from({ length: 50 }, (_, i) => `tail line ${i}`).join("\n");
  const pytestRaw = `${head}\n=== test session starts ===\nFAILED tests/test_a.py::test_x\n${tail}`.repeat(4);
  const res = compactLogSafe(pytestRaw, { maxChars: 1200 });
  assert.equal(res.compacted, true);
  assert.equal(res.framework, "pytest");
});

test("createFileReceiptLedger hydrates dedupe keys across restarts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-rcpt-"));
  try {
    const f = path.join(dir, "doc.txt");
    fs.writeFileSync(f, "line1\n", "utf8");
    const led1 = createFileReceiptLedger({ dataDir: dir });
    const chk1 = led1.checkDuplicate({ op: "write_append", filePath: f, payload: "line1\n", idempotencyKey: "k1" });
    assert.equal(chk1.duplicate, false);
    const sha = led1.computeFileSha256(f);
    led1.record({ op: "write_append", filePath: f, sha256Before: null, sha256After: sha, bytesBefore: 0, bytesAfter: 6, changed: true, key: chk1.key, payloadHash: chk1.payloadHash });

    const led2 = createFileReceiptLedger({ dataDir: dir });
    const chk2 = led2.checkDuplicate({ op: "write_append", filePath: f, payload: "line1\n", idempotencyKey: "k1" });
    assert.equal(chk2.duplicate, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcpHub lists configured servers, scans configs without crashing, and redacts output", () => {
  const mgr = createMcpHubManager({
    getServersConfig: () => ({
      playwright: { command: "npx", args: ["-y", "@playwright/mcp"], mode: "catalog" }
    }),
    redactText: (s) => redactSecrets(s, { enabled: true }).text
  });
  const list = mgr.listServers();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "playwright");
  assert.equal(list[0].mode, "catalog");
  assert.ok(Array.isArray(scanLocalMcpConfigs({ userHome: os.tmpdir() })));
  mgr.closeAll();
});

test("runDoctor & installAgentRule work cleanly in isolated directories", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-doc-"));
  try {
    const doc = await runDoctor({ dataDir: dir, rootDir: dir });
    assert.ok(Array.isArray(doc.checks));
    assert.ok(doc.checks.some((c) => c.name === "node" && c.level === "OK"));

    const ruleRes = installAgentRule({ agent: "antigravity", mention: "TestHub", userHome: dir, scope: "global" });
    assert.equal(ruleRes.ok, true);
    assert.ok(fs.readFileSync(ruleRes.targetFile, "utf8").includes("@TestHub"));

    const claudeRes = installAgentRule({ agent: "claude", mention: "TestHub", userHome: dir, scope: "global" });
    assert.equal(claudeRes.ok, true);
    installAgentRule({ agent: "claude", mention: "TestHub2", userHome: dir, scope: "global" });
    const claudeText = fs.readFileSync(claudeRes.targetFile, "utf8");
    assert.equal(claudeText.includes("@TestHub2"), true);
    assert.equal((claudeText.match(/GEMINI-LOCAL-MASTER-HUB:START/g) || []).length, 1);

    process.env.GEMINI_HUB_NO_NOTIFY = "1";
    assert.equal(notifyDesktop("Test", "Msg"), false);
    delete process.env.GEMINI_HUB_NO_NOTIFY;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restoreCheckpoint is atomic when a later file backup is missing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-atomic-cp-"));
  const dataDir = path.join(dir, "data");
  try {
    const f1 = path.join(dir, "f1.txt");
    const f2 = path.join(dir, "f2.txt");
    const bak1 = path.join(dataDir, "bak1");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(f1, "current-1\n", "utf8");
    fs.writeFileSync(f2, "current-2\n", "utf8");
    fs.writeFileSync(bak1, "old-1\n", "utf8");

    const cpStore = createCheckpointStore({ dataDir });
    const cp = cpStore.recordCheckpoint({
      tool: "batch_edit",
      files: [
        { filePath: f1, backupPath: bak1 },
        { filePath: f2, backupPath: path.join(dataDir, "missing-bak2") }
      ]
    });

    assert.throws(() => cpStore.restoreCheckpoint(cp.id), /Backup missing/);
    assert.equal(fs.readFileSync(f1, "utf8"), "current-1\n");
    assert.equal(fs.readFileSync(f2, "utf8"), "current-2\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runDoctor reports admin_console OK for HTML 200 response", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-doc-html-"));
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body>Studio</body></html>");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const adminPort = srv.address().port;
  try {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port: 29989, adminPort }, null, 2));
    const doc = await runDoctor({ dataDir: dir, rootDir: dir });
    const adm = doc.checks.find((c) => c.name === "admin_console");
    assert.equal(adm?.level, "OK");
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcpHub startup crash trips circuit breaker after 3 failures", async () => {
  const mgr = createMcpHubManager({
    getServersConfig: () => ({
      broken: { command: process.execPath, args: ["-e", "process.exit(1)"], mode: "catalog", enabled: true }
    })
  });
  try {
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => mgr.callTool({ server: "broken", tool: "ping" }), /Failed to connect/);
    }
    await assert.rejects(() => mgr.callTool({ server: "broken", tool: "ping" }), /circuit breaker open/);
  } finally {
    mgr.closeAll();
  }
});

test("stdio server regression: chained edit_file expectedSha256 + mcp_hub(call) + pauseWrites guard", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const hubDir = path.join(repoRoot, "hub");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-e2e-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const demoFile = path.join(workDir, "demo.txt");
  fs.writeFileSync(demoFile, "v=1\n", "utf8");

  const dummyMcp = path.join(dir, "dummy-mcp.mjs");
  const sdkServerUrl = `file:///${path.join(hubDir, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js").replace(/\\/g, "/")}`;
  const sdkStdioUrl = `file:///${path.join(hubDir, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js").replace(/\\/g, "/")}`;
  const zodUrl = `file:///${path.join(hubDir, "node_modules/zod/index.js").replace(/\\/g, "/")}`;
  fs.writeFileSync(dummyMcp, `
import { McpServer } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { z } from ${JSON.stringify(zodUrl)};
const s = new McpServer({ name: "dummy", version: "1.0.0" });
s.tool("echo", "echo text", { text: z.string() }, async ({ text }) => ({ content: [{ type: "text", text: "ECHO:" + text }] }));
s.tool("multi", "multi text blocks", {}, async () => ({ content: [{ type: "text", text: "BLOCK_1" }, { type: "text", text: "BLOCK_2" }] }));
await s.connect(new StdioServerTransport());
`, "utf8");

  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    host: "127.0.0.1", port: 29987, adminPort: 29988,
    allowedRoots: [dir], defaultCwd: workDir,
    disableUpdateCheck: true, disableAdminConsole: true, sharedMemorySync: false,
    externalMcpServers: {
      dummy: { command: process.execPath, args: [dummyMcp], mode: "catalog", enabled: true }
    }
  }, null, 2));

  const child = spawn(process.execPath, [path.join(hubDir, "server.mjs"), "--stdio"], {
    env: { ...process.env, GEMINI_HUB_DATA_DIR: dir, GEMINI_HUB_NO_NOTIFY: "1" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let buf = "", nextId = 1;
  const pending = new Map();
  child.stdout.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/); buf = lines.pop() || "";
    for (const l of lines) {
      if (!l.trim()) continue;
      const m = JSON.parse(l);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    }
  });
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = nextId++;
    const t = setTimeout(() => rej(new Error("timeout " + method)), 15000);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const callRes = await rpc("tools/call", { name: "mcp_hub", arguments: { action: "call", server: "dummy", tool: "echo", arguments: { text: "hello" } } });
    assert.equal(Boolean(callRes.result?.isError), false);
    assert.equal(callRes.result?.content?.[0]?.text, "ECHO:hello");

    const multiRes = await rpc("tools/call", { name: "mcp_hub", arguments: { action: "call", server: "dummy", tool: "multi", arguments: {} } });
    assert.equal(Boolean(multiRes.result?.isError), false);
    assert.equal(multiRes.result?.content?.length, 1);
    assert.equal(multiRes.result?.content?.[0]?.text, "BLOCK_1\n\nBLOCK_2");

    const e1 = await rpc("tools/call", { name: "edit_file", arguments: { filePath: demoFile, target: "v=1", replacement: "v=2" } });
    const e1Obj = JSON.parse(e1.result.content[0].text);
    assert.equal(e1Obj.ok, true);
    assert.equal(e1Obj.sha256After.length, 64);

    const e2 = await rpc("tools/call", { name: "edit_file", arguments: { filePath: demoFile, target: "v=2", replacement: "v=3", expectedSha256: e1Obj.sha256After } });
    const e2Obj = JSON.parse(e2.result.content[0].text);
    assert.equal(e2Obj.ok, true);
    assert.equal(fs.readFileSync(demoFile, "utf8"), "v=3\n");
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("batchSearchSafe returns short error on non-git diff_stat and caps errors <= 520 chars", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-nogit-"));
  try {
    const res = await batchSearchSafe(
      [{ kind: "git", rootDir: dir, mode: "diff_stat" }],
      (p) => path.resolve(p)
    );
    assert.equal(res.results[0].ok, false);
    assert.match(res.results[0].error, /not a git repository/i);
    assert.ok(res.results[0].error.length < 520);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("grepSearchSafe counts real hits with contextLines > 0 and excludes _backup*, trash, and audit.log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-grep-"));
  try {
    fs.writeFileSync(path.join(dir, "app.js"), "a1\na2\nTARGET_ONE\na4\na5\na6\nTARGET_TWO\na8\n", "utf8");
    fs.writeFileSync(path.join(dir, "audit.log"), "TARGET_ONE historical log\n", "utf8");
    fs.mkdirSync(path.join(dir, "_backup_pre_v2.10"), { recursive: true });
    fs.writeFileSync(path.join(dir, "_backup_pre_v2.10", "old.js"), "TARGET_ONE backup\n", "utf8");
    fs.mkdirSync(path.join(dir, "trash"), { recursive: true });
    fs.writeFileSync(path.join(dir, "trash", "del.js"), "TARGET_ONE trash\n", "utf8");

    const found = findFilesSafe({ rootDir: dir, pattern: "*" });
    assert.equal(found.files.some((f) => f.includes("_backup_pre_v2.10") || f.includes("trash")), false);

    const g = grepSearchSafe({ rootDir: dir, query: "TARGET_", contextLines: 2 });
    assert.equal(g.matchCount, 2);
    assert.ok(g.returnedLines > 2);
    assert.equal(g.matches.some((m) => m.includes("audit.log") || m.includes("_backup") || m.includes("trash")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("checkSensitivePath distinguishes file vs directory in blockedPaths", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-sens-"));
  try {
    const secretFile = path.join(dir, "secret-cloud.json");
    const secretDir = path.join(dir, "vault-dir");
    fs.writeFileSync(secretFile, "{}", "utf8");
    fs.mkdirSync(secretDir, { recursive: true });

    const rFile = checkSensitivePath(secretFile, { blockedPaths: [secretFile, secretDir] });
    assert.equal(rFile.blocked, true);
    assert.match(rFile.reason, /credential file blocked/i);

    const rDir = checkSensitivePath(path.join(secretDir, "k.txt"), { blockedPaths: [secretFile, secretDir] });
    assert.equal(rDir.blocked, true);
    assert.match(rDir.reason, /credential directory blocked/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneHubStorage protects backups referenced by active checkpoints", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-prune-"));
  const bakDir = path.join(dir, "edit_backups");
  const cpDir = path.join(dir, "checkpoints");
  fs.mkdirSync(bakDir, { recursive: true });
  fs.mkdirSync(cpDir, { recursive: true });
  try {
    configureEditBackupDir(bakDir);
    const keepBak = path.join(bakDir, "old_keep.bak");
    const dropBak = path.join(bakDir, "old_drop.bak");
    fs.writeFileSync(keepBak, "keep", "utf8");
    fs.writeFileSync(dropBak, "drop", "utf8");
    const past = new Date(Date.now() - 20 * 86400 * 1000);
    fs.utimesSync(keepBak, past, past);
    fs.utimesSync(dropBak, past, past);

    const cpStore = createCheckpointStore({ dataDir: dir });
    cpStore.recordCheckpoint({ tool: "edit_file", files: [{ filePath: path.join(dir, "a.txt"), backupPath: keepBak }] });

    const report = pruneHubStorage({ checkpointsDir: cpDir });
    assert.equal(fs.existsSync(keepBak), true);
    assert.equal(fs.existsSync(dropBak), false);
    assert.equal(report.editBackupsRemoved, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createSharedMemorySync ignores temp-dir and tmp_captures handoff noise", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-handoff-"));
  const mem = path.join(dir, "MEMORY.md");
  const side = path.join(dir, "MEMORY.gemini.md");
  const handoff = path.join(dir, "MEMORY.handoff.md");
  fs.writeFileSync(mem, "# MEMORY\n", "utf8");
  try {
    const sync = createSharedMemorySync({
      dataDir: dir,
      getMemoryPaths: () => ({ memoryPath: mem, sidecarPath: side, handoffPath: handoff })
    });
    sync.recordHandoff({ clientId: "stdio", toolName: "edit_file", summary: path.join(os.tmpdir(), "hub-audit-123", "demo.txt") });
    sync.recordHandoff({ clientId: "gemini", toolName: "write_file", summary: path.join(dir, "tmp_captures", "selftest", "a.txt") });
    sync.recordHandoff({ clientId: "gemini", toolName: "edit_file", summary: "E:\\project\\src\\app.ts" });
    const txt = fs.readFileSync(handoff, "utf8");
    assert.equal(txt.includes("hub-audit-123"), false);
    assert.equal(txt.includes("tmp_captures"), false);
    assert.equal(txt.includes("app.ts"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("enabledToolGroups trims stdio tools/list and resourceLocker forceRelease clears locks", async () => {
  assert.equal(isToolEnabledForGroups("read_file", ["core"]), true);
  assert.equal(isToolEnabledForGroups("desktop_click", ["core", "git"]), false);
  assert.equal(isToolEnabledForGroups("mcp_ext_demo__echo", ["mcp_hub"]), true);

  const locker = createClientResourceLocker({ defaultStickyMs: 15000 });
  const l1 = locker.acquire("desktop", "gemini", "desktop_click");
  assert.equal(l1.acquired, true);
  const l2 = locker.acquire("desktop", "muse", "desktop_click");
  assert.equal(l2.acquired, false);
  const rel = locker.forceRelease("desktop");
  assert.equal(rel.released, 1);
  const l3 = locker.acquire("desktop", "muse", "desktop_click");
  assert.equal(l3.acquired, true);
  l3.release();

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const hubDir = path.join(repoRoot, "hub");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-groups-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    host: "127.0.0.1", port: 29985, adminPort: 29986,
    allowedRoots: [dir], disableUpdateCheck: true, disableAdminConsole: true,
    enabledToolGroups: ["core", "git"]
  }, null, 2));

  const child = spawn(process.execPath, [path.join(hubDir, "server.mjs"), "--stdio"], {
    env: { ...process.env, GEMINI_HUB_DATA_DIR: dir, GEMINI_HUB_NO_NOTIFY: "1" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let buf = "", nextId = 1;
  const pending = new Map();
  child.stdout.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/); buf = lines.pop() || "";
    for (const l of lines) {
      if (!l.trim()) continue;
      const m = JSON.parse(l);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    }
  });
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = nextId++;
    const t = setTimeout(() => rej(new Error("timeout " + method)), 10000);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "g", version: "1.0" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const list = await rpc("tools/list", {});
    const names = (list.result?.tools || []).map((t) => t.name);
    const expected = TOOL_GROUPS.core.length + TOOL_GROUPS.git.length;
    assert.equal(names.length, expected);
    assert.equal(names.includes("read_file"), true);
    assert.equal(names.includes("git_inspect"), true);
    assert.equal(names.includes("desktop_click"), false);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Admin Console rejects missing CSRF with 403 and OAuth2 PIN rotates cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-admin-"));
  let cfg = { secretPath: "/mcp-test1234567890", authMode: "legacy", allowedRoots: [dir] };
  const oauth = createOAuth2Manager({ dataDir: dir, getConfig: () => cfg });
  const pin1 = oauth.getPin();
  assert.match(pin1, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const pin2 = oauth.rotatePin();
  assert.notEqual(pin1, pin2);

  const handle = startAdminConsole({
    port: 0,
    mcpPort: 29980,
    version: "1.8.2-test",
    dataDir: dir,
    getConfig: () => cfg,
    updateConfig: (p) => { cfg = { ...cfg, ...p }; return cfg; },
    getOAuthStatus: () => oauth.getStatus(),
    rotatePin: () => oauth.rotatePin(),
    revokeAllTokens: () => oauth.revokeAllTokens(),
    revokeToken: () => false,
    getAgents: () => [],
    setAgentEnabled: () => {},
    readAuditRecent: () => [],
    toolGroupsCatalog: TOOL_GROUPS,
    maskSecretPath: (p) => p
  });
  await new Promise((r) => handle.server.once("listening", r));
  const addrPort = handle.server.address().port;
  try {
    const noCsrf = await fetch(`http://127.0.0.1:${addrPort}/api/state`);
    assert.equal(noCsrf.status, 403);
    const okRes = await fetch(`http://127.0.0.1:${addrPort}/api/state`, {
      headers: { "X-CSRF-Token": handle.csrfToken }
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.ok(body.toolGroupsCatalog?.core?.length > 0);
  } finally {
    handle.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("openapi-bridge: spellcheck suggestions, metrics P95, policy guard, CORS whitelist & OpenAPI 3.1 spec", () => {
  const hints = suggestClosestTools("batch_grep", ["batch_search", "grep_search", "read_file", "edit_file"]);
  assert.ok(hints.includes("batch_search") || hints.includes("grep_search"));

  const badSecret = validatePolicyPatch({ authMode: "legacy", secretPath: "/" }, {});
  assert.equal(badSecret.ok, false);
  const badCors = validatePolicyPatch({ allowedOrigins: ["*"] }, { secretPath: "/mcp-1234567890" });
  assert.equal(badCors.ok, false);
  const restartChk = validatePolicyPatch({ tunnelMode: "ngrok", pauseWrites: true }, { secretPath: "/mcp-1234567890", tunnelMode: "none" });
  assert.equal(restartChk.ok, true);
  assert.deepEqual(restartChk.restartRequired, ["tunnelMode"]);

  assert.equal(matchAllowedCorsOrigin("https://chat.example.com", ["https://chat.example.com"]), "https://chat.example.com");
  assert.equal(matchAllowedCorsOrigin("https://evil.example.com", ["https://chat.example.com"]), null);

  const spec = buildOpenApiSpec({
    tools: [{ name: "read_file", description: "Read file", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } }],
    serverUrl: "https://example.com/mcp/rest"
  });
  assert.equal(spec.openapi, "3.1.0");
  assert.ok(spec.paths["/read_file"]?.post?.operationId === "read_file");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-metrics-"));
  try {
    fs.writeFileSync(path.join(dir, "audit.jsonl"), [
      JSON.stringify({ ts: "2026-12-10T01:00:00Z", tool: "read_file", ok: true, durationMs: 10, principal: "client:gemini" }),
      JSON.stringify({ ts: "2026-12-10T01:00:01Z", tool: "read_file", ok: true, durationMs: 50, principal: "client:gemini" }),
      JSON.stringify({ ts: "2026-12-10T01:00:02Z", tool: "read_file", ok: false, durationMs: 90, principal: "legacy:secretPath" })
    ].join("\n") + "\n");
    const m = computeToolMetrics({ dataDir: dir });
    assert.equal(m.totalEvents, 3);
    assert.equal(m.tools[0].tool, "read_file");
    assert.equal(m.tools[0].calls, 3);
    assert.equal(m.tools[0].errorCount, 1);
    assert.equal(m.tools[0].avgMs, 50);
    assert.equal(m.clients[0].client, "gemini");
    assert.equal(m.clients[0].calls, 2);
    assert.equal(m.clients[1].client, "legacy");
    assert.equal(m.clients[1].errorCount, 1);
    assert.ok(Array.isArray(m.timeline) && m.timeline.length >= 2);
    assert.equal(m.timeline.reduce((sum, b) => sum + b.calls, 0), 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("terminalSessionManager runs persistent Node REPL across turns and closes cleanly", async () => {
  const mgr = createTerminalSessionManager();
  try {
    const started = await mgr.startSession({ id: "repl1", shell: "node", cwd: os.tmpdir() });
    assert.equal(started.ok, true);
    assert.equal(started.alive, true);

    await mgr.sendInput({ id: "repl1", input: "const x = 40 + 2;", idleReadyMs: 250, maxWaitMs: 4000 });
    const r2 = await mgr.sendInput({ id: "repl1", input: "console.log('ANS=' + x);", expectRegex: "ANS=42", idleReadyMs: 250, maxWaitMs: 4000 });
    assert.match(r2.output, /ANS=42/);

    // Verify expectRegex waits past idleReadyMs for delayed output instead of exiting early
    const r3 = await mgr.sendInput({
      id: "repl1",
      input: "console.log('STEP1'); setTimeout(() => console.log('STEP2_DONE'), 450);",
      expectRegex: "STEP2_DONE",
      idleReadyMs: 150,
      maxWaitMs: 4000
    });
    assert.match(r3.output, /STEP2_DONE/);

    // Invalid custom session id rejected explicitly
    await assert.rejects(() => mgr.startSession({ id: "bad id!", shell: "node", cwd: os.tmpdir() }), /Invalid session id/);

    assert.equal(mgr.listSessions().length, 1);
    const closed = await mgr.closeSession("repl1");
    assert.equal(closed.ok, true);
    assert.equal(mgr.listSessions().length, 0);
  } finally {
    mgr.closeAll();
  }
});

test("stdio E2E: run_pipeline chains steps safely, spellcheck suggests tools, and terminal_session policy enforced", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const hubDir = path.join(repoRoot, "hub");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-pipe-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, "alpha.txt"), "hello pipeline\n", "utf8");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    host: "127.0.0.1", port: 29981, adminPort: 29982,
    allowedRoots: [dir], defaultCwd: workDir,
    disableUpdateCheck: true, disableAdminConsole: true,
    securityProfile: "standard"
  }, null, 2));

  const child = spawn(process.execPath, [path.join(hubDir, "server.mjs"), "--stdio"], {
    env: { ...process.env, GEMINI_HUB_DATA_DIR: dir, GEMINI_HUB_NO_NOTIFY: "1" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let buf = "", nextId = 1;
  const pending = new Map();
  child.stdout.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/); buf = lines.pop() || "";
    for (const l of lines) {
      if (!l.trim()) continue;
      const m = JSON.parse(l);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    }
  });
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = nextId++;
    const t = setTimeout(() => rej(new Error("timeout " + method)), 12000);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "p", version: "1.0" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    // 1. Spellcheck on misspelled tool
    const typo = await rpc("tools/call", { name: "reed_file", arguments: {} });
    assert.equal(Boolean(typo.result?.isError), true);
    assert.match(typo.result.content[0].text, /Did you mean:.*read_file/);

    // 2. Declarative run_pipeline chaining find_files -> read_file
    const pipe = await rpc("tools/call", {
      name: "run_pipeline",
      arguments: {
        steps: [
          { id: "find", tool: "find_files", arguments: { rootDir: workDir, pattern: "*.txt" } },
          { id: "read", tool: "read_file", arguments: { filePath: `${workDir}/{{steps.find.json.files.0}}` } }
        ]
      }
    });
    assert.equal(Boolean(pipe.result?.isError), false);
    const pipeJson = JSON.parse(pipe.result.content[0].text);
    assert.equal(pipeJson.ok, true);
    assert.match(pipeJson.finalOutput, /hello pipeline/);

    // 3. Policy check inside run_pipeline: terminal_session(start) blocked under securityProfile=standard
    const blockedPipe = await rpc("tools/call", {
      name: "run_pipeline",
      arguments: {
        steps: [{ tool: "terminal_session", arguments: { action: "start", shell: "node" } }]
      }
    });
    assert.equal(Boolean(blockedPipe.result?.isError), true);
    assert.match(blockedPipe.result.content[0].text, /securityProfile=standard/);

    // 4. browser_ask_user returns handoffRequired cleanly
    const ask = await rpc("tools/call", {
      name: "browser_ask_user",
      arguments: { reason: "Complete 2FA", instructions: "Enter code in browser", url: "https://example.com" }
    });
    assert.equal(Boolean(ask.result?.isError), false);
    assert.equal(JSON.parse(ask.result.content[0].text).handoffRequired, true);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("security & safety regressions: Windows extended/ADS paths, policy gaps, binary batch_read, missing parent checkpoint restore & toolCtx parity", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-sec2-"));
  const backupDir = path.join(dir, "backups");
  configureEditBackupDir(backupDir);
  try {
    // 1. Windows extended-length/device prefix & NTFS ADS blocked even with allowAllPaths=true
    if (process.platform === "win32") {
      assert.throws(
        () => resolvePathWithSecurity("\\\\?\\C:\\Users\\Administrator\\.ssh\\id_rsa", { allowAllPaths: true, sensitivePathGuard: true }),
        /SensitivePathGuard/
      );
      assert.throws(
        () => resolvePathWithSecurity("\\\\.\\pipe\\test", { allowAllPaths: true, sensitivePathGuard: true }),
        /SensitivePathGuard/
      );
      assert.throws(
        () => resolvePathWithSecurity(`${path.join(dir, "config.json")}::$DATA`, { allowAllPaths: true, sensitivePathGuard: true }),
        /Alternate Data Streams/
      );
    }

    // 2. Policy covers newly hardened DevTools & desktop_window_control actions
    for (const act of ["take_heapsnapshot", "screencast_start", "performance_stop_trace", "set_logpoints"]) {
      assert.equal(evaluateToolPolicy("browser_devtools", { action: act }, { readOnlyMode: true }).allowed, false);
      assert.equal(evaluateToolPolicy("browser_devtools", { action: act }, { pauseWrites: true }).allowed, false);
    }
    for (const act of ["move_cursor", "zoom", "page"]) {
      assert.equal(evaluateToolPolicy("desktop_window_control", { action: act }, { readOnlyMode: true }).allowed, false);
      assert.equal(evaluateToolPolicy("desktop_window_control", { action: act }, { pauseWrites: true }).allowed, false);
    }

    // 3. batchReadSafe skips binary files cleanly without throwing
    const binPath = path.join(dir, "sample.bin");
    fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    const br = batchReadSafe([{ filePath: binPath }], (p) => p);
    assert.equal(br.results[0].ok, false);
    assert.match(br.results[0].error, /Binary file skipped/);

    // 4. restoreCheckpoint recreates deleted parent directory cleanly
    const subFile = path.join(dir, "nested", "sub", "item.txt");
    fs.mkdirSync(path.dirname(subFile), { recursive: true });
    fs.writeFileSync(subFile, "original content\n", "utf8");
    const ed = editFileSafe({ filePath: subFile, target: "original", replacement: "changed" });
    const cpStore = createCheckpointStore({ dataDir: dir });
    const cp = cpStore.recordCheckpoint({ tool: "edit_file", files: [ed] });
    fs.rmSync(path.join(dir, "nested"), { recursive: true, force: true });
    const restored = cpStore.restoreCheckpoint(cp.id);
    assert.equal(restored.ok, true);
    assert.equal(fs.readFileSync(subFile, "utf8"), "original content\n");

    // 5. Static invariant: every ctx key destructured by hub/tools/*.mjs MUST exist in server.mjs toolCtx
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const serverSrc = fs.readFileSync(path.join(repoRoot, "hub", "server.mjs"), "utf8");
    const ctxBlock = serverSrc.match(/const toolCtx = \{([\s\S]*?)\n  \};/);
    assert.ok(ctxBlock, "toolCtx block not found in server.mjs");
    const providedKeys = new Set();
    for (const line of ctxBlock[1].split(/\r?\n/)) {
      const m = line.match(/^\s*([a-zA-Z0-9_]+)\s*[,:]/);
      if (m) providedKeys.add(m[1]);
    }
    const toolsDir = path.join(repoRoot, "hub", "tools");
    for (const fname of fs.readdirSync(toolsDir).filter((f) => f.endsWith(".mjs"))) {
      const src = fs.readFileSync(path.join(toolsDir, fname), "utf8");
      const m = src.match(/const\s*\{([\s\S]*?)\}\s*=\s*ctx\s*;/);
      if (!m) continue;
      for (const rawKey of m[1].split(",")) {
        const k = rawKey.trim().split(/[:=\s]/)[0].trim();
        if (!k) continue;
        assert.ok(providedKeys.has(k), `${fname} destructures ctx.${k} which is missing from server.mjs toolCtx`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stdio E2E: batch_edit rollbackOnFail keeps edits when verify passes, rolls back on fail, and manage_process(list_ports) succeeds", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const hubDir = path.join(repoRoot, "hub");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-batchrb-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const targetFile = path.join(workDir, "calc.mjs");
  fs.writeFileSync(targetFile, "export const val = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    host: "127.0.0.1", port: 29983, adminPort: 29984,
    allowedRoots: [dir], defaultCwd: workDir,
    disableUpdateCheck: true, disableAdminConsole: true,
    securityProfile: "power"
  }, null, 2));

  const child = spawn(process.execPath, [path.join(hubDir, "server.mjs"), "--stdio"], {
    env: { ...process.env, GEMINI_HUB_DATA_DIR: dir, GEMINI_HUB_NO_NOTIFY: "1" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let buf = "", nextId = 1;
  const pending = new Map();
  child.stdout.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/); buf = lines.pop() || "";
    for (const l of lines) {
      if (!l.trim()) continue;
      const m = JSON.parse(l);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    }
  });
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = nextId++;
    const t = setTimeout(() => rej(new Error("timeout " + method)), 20000);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "rb", version: "1.0" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    // 1. Passing verify with rollbackOnFail=true MUST KEEP the edit!
    const okEdit = await rpc("tools/call", {
      name: "batch_edit",
      arguments: {
        edits: [{ filePath: targetFile, target: "val = 1;", replacement: "val = 2;" }],
        rollbackOnFail: true,
        verify: { command: `node --check "${targetFile}"`, cwd: workDir }
      }
    });
    assert.equal(Boolean(okEdit.result?.isError), false, okEdit.result?.content?.[0]?.text);
    const okJson = JSON.parse(okEdit.result.content[0].text);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.verify?.passed, true);
    assert.equal(fs.readFileSync(targetFile, "utf8"), "export const val = 2;\n");

    // 2. Failing verify with rollbackOnFail=true MUST ROLL BACK the edit!
    const badEdit = await rpc("tools/call", {
      name: "batch_edit",
      arguments: {
        edits: [{ filePath: targetFile, target: "val = 2;", replacement: "val = (((;" }],
        rollbackOnFail: true,
        verify: { command: `node --check "${targetFile}"`, cwd: workDir }
      }
    });
    assert.equal(Boolean(badEdit.result?.isError), true);
    const badJson = JSON.parse(badEdit.result.content[0].text);
    assert.equal(badJson.rolledBack, true);
    assert.equal(fs.readFileSync(targetFile, "utf8"), "export const val = 2;\n");

    // 3. manage_process(list_ports) succeeds without ReferenceError and deduplicates rows
    const mp = await rpc("tools/call", {
      name: "manage_process",
      arguments: { action: "list_ports" }
    });
    assert.equal(Boolean(mp.result?.isError), false, mp.result?.content?.[0]?.text);
    if (process.platform === "win32") {
      const rows = JSON.parse(mp.result.content[0].text || "[]");
      const keys = new Set(rows.map((r) => `${r.localAddress}:${r.port}:${r.pid}`));
      assert.equal(keys.size, rows.length, "manage_process(list_ports) should not emit duplicate rows");
    }

    // 4. run_pipeline recursive rejection reports completedSteps=0, executedSteps=1, failedSteps=1
    const recPipe = await rpc("tools/call", {
      name: "run_pipeline",
      arguments: { steps: [{ tool: "run_pipeline", arguments: { steps: [] } }] }
    });
    assert.equal(Boolean(recPipe.result?.isError), true);
    const recJson = JSON.parse(recPipe.result.content[0].text);
    assert.equal(recJson.ok, false);
    assert.equal(recJson.completedSteps, 0);
    assert.equal(recJson.executedSteps, 1);
    assert.equal(recJson.failedSteps, 1);

    // 5. Line count consistency: file_stat lineCount === read_file totalLines === batch_read totalLines
    const nlFile = path.join(workDir, "lines.txt");
    fs.writeFileSync(nlFile, "line1\nline2\nline3\n", "utf8");
    const statRes = await rpc("tools/call", { name: "system_inspect", arguments: { action: "file_stat", filePath: nlFile } });
    const statCount = JSON.parse(statRes.result.content[0].text).items[0].lineCount;
    const readRes = await rpc("tools/call", { name: "read_file", arguments: { filePath: nlFile } });
    const readMatch = readRes.result.content[0].text.match(/lines \d+-\d+\/(\d+)/);
    const brRes = await rpc("tools/call", { name: "batch_read", arguments: { items: [{ filePath: nlFile }] } });
    const brCount = JSON.parse(brRes.result.content[0].text).results[0].totalLines;
    assert.equal(statCount, 3);
    assert.equal(Number(readMatch?.[1]), 3);
    assert.equal(brCount, 3);

    // 6. Windows PowerShell interactive terminal preserves UTF-8 Chinese I/O, non-terminating errors, native stderr & Write-Host without CLIXML
    if (process.platform === "win32") {
      const psStart = await rpc("tools/call", { name: "terminal_session", arguments: { action: "start", id: "ps_cn_test", shell: "powershell", cwd: workDir } });
      assert.equal(Boolean(psStart.result?.isError), false);
      const psSend = await rpc("tools/call", {
        name: "terminal_session",
        arguments: { action: "send", id: "ps_cn_test", input: "$localV = '本地'; $global:qaVar = '你好PS'; Write-Output \"$localV|$global:qaVar\"", expectRegex: "本地\\|你好PS", maxWaitMs: 6000 }
      });
      assert.equal(Boolean(psSend.result?.isError), false);
      assert.match(JSON.parse(psSend.result.content[0].text).output, /本地\|你好PS/);

      const psStreams = await rpc("tools/call", {
        name: "terminal_session",
        arguments: {
          action: "send",
          id: "ps_cn_test",
          input: "Write-Error 'ERR_中文'; Write-Host 'HOST_中文'; node -e \"console.error('NATIVE_STDERR_中文')\"",
          expectRegex: "NATIVE_STDERR_中文",
          maxWaitMs: 6000
        }
      });
      assert.equal(Boolean(psStreams.result?.isError), false);
      const streamOut = JSON.parse(psStreams.result.content[0].text).output;
      assert.match(streamOut, /ERR_中文/);
      assert.match(streamOut, /HOST_中文/);
      assert.match(streamOut, /NATIVE_STDERR_中文/);
      assert.equal(streamOut.includes("CLIXML"), false, "PowerShell output must not contain CLIXML");
      await rpc("tools/call", { name: "terminal_session", arguments: { action: "close", id: "ps_cn_test" } });
    }

    // 7. Failing run_checks inside run_pipeline MUST stop pipeline and prevent subsequent write_file
    const shouldNotExist = path.join(workDir, "must-not-be-written.txt");
    const pipeFailRes = await rpc("tools/call", {
      name: "run_pipeline",
      arguments: {
        stopOnError: true,
        steps: [
          {
            id: "chk",
            tool: "run_checks",
            arguments: { checks: [{ name: "fail_check", command: "node -e \"process.exit(1)\"", cwd: workDir }] }
          },
          {
            id: "wr",
            tool: "write_file",
            arguments: { filePath: shouldNotExist, content: "SHOULD_NOT_WRITE" }
          }
        ]
      }
    });
    assert.equal(Boolean(pipeFailRes.result?.isError), true, "run_pipeline must fail when run_checks allPassed=false");
    const pipeFailJson = JSON.parse(pipeFailRes.result.content[0].text);
    assert.equal(pipeFailJson.ok, false);
    assert.equal(pipeFailJson.completedSteps, 0);
    assert.equal(pipeFailJson.executedSteps, 1);
    assert.equal(pipeFailJson.failedSteps, 1);
    assert.equal(fs.existsSync(shouldNotExist), false, "subsequent write_file step must not execute after failed run_checks");
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.0.2 regressions: expectRegex timeout, batch_read maxTotalChars cap, tunnelMode=none Studio URL & run-all --stdio exit 0", async () => {
  // 1. terminalSessionManager expectRegex timeout sets ok=false, matched=false, timedOut=true
  const mgr = createTerminalSessionManager();
  try {
    await mgr.startSession({ id: "t_timeout", shell: "node", cwd: os.tmpdir() });
    const res = await mgr.sendInput({
      id: "t_timeout",
      input: "console.log('HELLO_WORLD')",
      expectRegex: "NEVER_GOING_TO_MATCH_XYZ",
      maxWaitMs: 350
    });
    assert.equal(res.ok, false);
    assert.equal(res.matched, false);
    assert.equal(res.timedOut, true);
    assert.equal(res.waitReason, "timeout");
  } finally {
    mgr.closeAll();
  }

  // 2. batchReadSafe strictly respects maxTotalChars (including truncation suffix)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-v202-"));
  try {
    const files = [0, 1, 2, 3, 4].map((idx) => {
      const p = path.join(dir, `f${idx}.txt`);
      fs.writeFileSync(p, `line_${idx}_` + "x".repeat(600) + "\n", "utf8");
      return { filePath: p };
    });
    const br = batchReadSafe(files, (p) => p, { maxTotalChars: 1000 });
    assert.ok(br.totalReturnedChars <= 1000, `Expected totalReturnedChars <= 1000, got ${br.totalReturnedChars}`);

    // 3. Admin Console ignores stale current-public-url.txt and publicDomain when tunnelMode === 'none'
    fs.writeFileSync(path.join(dir, "current-public-url.txt"), "https://stale.example.ts.net/mcp-old\n", "utf8");
    let cfg = { secretPath: "/mcp-local12345678", authMode: "legacy", tunnelMode: "none", publicDomain: "stale.example.com", allowedRoots: [dir] };
    const handle = startAdminConsole({
      port: 0,
      mcpPort: 29981,
      version: "2.0.2-test",
      dataDir: dir,
      getConfig: () => cfg,
      updateConfig: (p) => { cfg = { ...cfg, ...p }; return cfg; },
      getOAuthStatus: () => ({ enabled: false }),
      rotatePin: () => "AAAA-BBBB-CCCC",
      revokeAllTokens: () => 0,
      revokeToken: () => false,
      getAgents: () => [],
      setAgentEnabled: () => {},
      readAuditRecent: () => [],
      toolGroupsCatalog: TOOL_GROUPS,
      maskSecretPath: (p) => p
    });
    await new Promise((r) => handle.server.once("listening", r));
    const addrPort = handle.server.address().port;
    try {
      const stRes = await fetch(`http://127.0.0.1:${addrPort}/api/state`, {
        headers: { "X-CSRF-Token": handle.csrfToken }
      });
      assert.equal(stRes.status, 200);
      const stBody = await stRes.json();
      assert.equal(stBody.endpoints?.oauthUrl, "http://127.0.0.1:29981/mcp");
      assert.equal(stBody.endpoints?.legacyFull, "http://127.0.0.1:29981/mcp-local12345678");
    } finally {
      handle.close();
    }

    // 4. run-all.mjs --stdio exits cleanly with code 0 when stdin closes
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
      host: "127.0.0.1", port: 29982, adminPort: 29983,
      allowedRoots: [dir], disableUpdateCheck: true, disableAdminConsole: true
    }, null, 2));
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(repoRoot, "hub", "run-all.mjs"), "--stdio"], {
        env: { ...process.env, GEMINI_HUB_DATA_DIR: dir, GEMINI_HUB_NO_NOTIFY: "1" },
        stdio: ["pipe", "pipe", "pipe"]
      });
      const timer = setTimeout(() => { child.kill(); reject(new Error("run-all --stdio did not exit on stdin EOF")); }, 10000);
      let gotInit = false;
      child.stdout.on("data", (d) => {
        if (!gotInit && d.toString().includes('"id":1')) {
          gotInit = true;
          child.stdin.end();
        }
      });
      child.on("close", (code) => { clearTimeout(timer); resolve(code); });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "eof", version: "1.0" } } }) + "\n");
    });
    assert.equal(exitCode, 0, `run-all.mjs --stdio should exit with code 0 on EOF, got ${exitCode}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.0.3 regressions: POSIX exec mode preservation, --local Studio override, run_pipeline image passthrough, batch_outline quota & trash retention age", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-v203-"));
  const backupDir = path.join(dir, "edit_backups");
  const trashDir = path.join(dir, "trash");
  configureEditBackupDir(backupDir);

  try {
    // 1. Edit / batch_edit / checkpoint restore / restore_backup preserve POSIX executable mode (0755) and backup records originalMode
    const scriptPath = path.join(dir, "run.sh");
    fs.writeFileSync(scriptPath, "#!/usr/bin/env bash\necho v1\n", { encoding: "utf8", mode: 0o755 });
    if (process.platform !== "win32") fs.chmodSync(scriptPath, 0o755);

    const e1 = editFileSafe({ filePath: scriptPath, target: "echo v1", replacement: "echo v2" });
    assert.equal(e1.ok, true);
    const meta1 = JSON.parse(fs.readFileSync(`${e1.backupPath}.json`, "utf8"));
    assert.equal(typeof meta1.originalMode, "number");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o755, "editFileSafe must preserve 0755");
    }

    const cpStore = createCheckpointStore({ dataDir: dir });
    const b1 = batchEditSafe([{ filePath: scriptPath, target: "echo v2", replacement: "echo v3" }], (p) => p);
    assert.equal(b1.ok, true);
    const cp = cpStore.recordCheckpoint({ tool: "batch_edit", files: b1.files });
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o755, "batchEditSafe must preserve 0755");
      fs.chmodSync(scriptPath, 0o644);
    }
    const restored = cpStore.restoreCheckpoint(cp.id);
    assert.equal(restored.ok, true);
    assert.match(fs.readFileSync(scriptPath, "utf8"), /echo v2/);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o755, "restoreCheckpoint must restore 0755 from backup metadata");
      fs.chmodSync(scriptPath, 0o600);
    }
    const rb = fsManageSafe({ action: "restore_backup", sourcePath: e1.backupPath, resolvePathSafe: (p) => p });
    assert.equal(rb.ok, true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o755, "restore_backup must restore 0755");
    }

    // 2. CLI --local override (tunnelModeOverride / GEMINI_HUB_TUNNEL_MODE_OVERRIDE) overrides config tunnelMode & stale public URL in Studio
    fs.writeFileSync(path.join(dir, "current-public-url.txt"), "https://stale.trycloudflare.com/mcp-old\n", "utf8");
    const cfg = { secretPath: "/mcp-override1234", authMode: "legacy", tunnelMode: "cloudflare-quick", publicDomain: "stale.example.com", allowedRoots: [dir] };
    const handle = startAdminConsole({
      port: 0,
      mcpPort: 29991,
      version: "2.0.3-test",
      dataDir: dir,
      tunnelModeOverride: "none",
      getConfig: () => cfg,
      updateConfig: (p) => ({ ...cfg, ...p }),
      getOAuthStatus: () => ({ enabled: false }),
      rotatePin: () => "AAAA-BBBB-CCCC",
      revokeAllTokens: () => 0,
      revokeToken: () => false,
      getAgents: () => [],
      setAgentEnabled: () => {},
      readAuditRecent: () => [],
      toolGroupsCatalog: TOOL_GROUPS,
      maskSecretPath: (p) => p
    });
    await new Promise((r) => handle.server.once("listening", r));
    const addrPort = handle.server.address().port;
    try {
      const stRes = await fetch(`http://127.0.0.1:${addrPort}/api/state`, {
        headers: { "X-CSRF-Token": handle.csrfToken }
      });
      assert.equal(stRes.status, 200);
      const stBody = await stRes.json();
      assert.equal(stBody.tunnelMode, "none");
      assert.equal(stBody.endpoints?.oauthUrl, "http://127.0.0.1:29991/mcp");
      assert.equal(stBody.endpoints?.legacyFull, "http://127.0.0.1:29991/mcp-override1234");
    } finally {
      handle.close();
    }

    // 3. run_pipeline preserves pure-image non-text blocks and populates non-empty finalOutput
    let pipelineHandler = null;
    const fakeServer = {
      tool: (name, _desc, _schema, handler) => {
        if (name === "run_pipeline") pipelineHandler = handler;
      }
    };
    const fakePngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    registerPipelineTools(fakeServer, {
      audit: () => {},
      invokeInternalTool: async (toolName) => {
        if (toolName === "mock_screenshot") {
          return { content: [{ type: "image", data: fakePngBase64, mimeType: "image/png" }] };
        }
        return { content: [{ type: "text", text: '{"ok":true}' }] };
      }
    });
    assert.ok(typeof pipelineHandler === "function");
    const pipeRes = await pipelineHandler({
      steps: [{ id: "snap", tool: "mock_screenshot", arguments: {} }],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 12000
    }, {});
    assert.equal(Boolean(pipeRes.isError), false);
    assert.equal(pipeRes.content.length, 2, "run_pipeline must attach image block alongside JSON summary");
    assert.equal(pipeRes.content[1].type, "image");
    assert.equal(pipeRes.content[1].data, fakePngBase64);
    const pipeSummary = JSON.parse(pipeRes.content[0].text);
    assert.equal(pipeSummary.ok, true);
    assert.equal(pipeSummary.attachedMediaCount, 1);
    assert.ok(pipeSummary.finalOutput.length > 0, "finalOutput must not be empty for pure-image steps");
    assert.match(pipeSummary.finalOutput, /image\/png/);

    // 4. batchOutlineSafe strictly respects maxTotalChars even across many files
    const outlineFiles = [];
    for (let i = 0; i < 18; i++) {
      const p = path.join(dir, `mod_${i}.mjs`);
      const funcs = Array.from({ length: 12 }, (_, j) => `export function fn_${i}_${j}_long_symbol_name() { return ${j}; }`).join("\n");
      fs.writeFileSync(p, funcs + "\n", "utf8");
      outlineFiles.push(p);
    }
    const bo = batchOutlineSafe(outlineFiles, (p) => p, { maxItemsPerFile: 40, maxTotalChars: 1000 });
    assert.ok(bo.usedChars <= 1000, `Expected batchOutlineSafe usedChars <= 1000, got ${bo.usedChars}`);

    // 5. Trash cleanup uses deletion time (not original file mtime): ancient file just moved to trash MUST survive 14-day prune
    const oldFile = path.join(dir, "ancient.txt");
    fs.writeFileSync(oldFile, "important historical file\n", "utf8");
    const ancientDate = new Date(Date.now() - 365 * 86400 * 1000);
    fs.utimesSync(oldFile, ancientDate, ancientDate);
    const delRes = fsManageSafe({ action: "delete", sourcePath: oldFile, backupOnDelete: true, trashDir, resolvePathSafe: (p) => p });
    assert.equal(delRes.ok, true);
    assert.ok(fs.existsSync(delRes.trashBackup));

    // Also simulate a legacy/aged trash entry with a 30-day-old timestamp prefix to ensure real expired trash IS pruned
    const expiredTs = Date.now() - 30 * 86400 * 1000;
    const expiredTrash = path.join(trashDir, `${expiredTs}_abcdef_old_garbage.txt`);
    fs.writeFileSync(expiredTrash, "expired", "utf8");

    const pruneReport = pruneHubStorage({ trashDir, maxTrashAgeDays: 14 });
    assert.equal(fs.existsSync(delRes.trashBackup), true, "Recently trashed old-mtime file must NOT be deleted immediately");
    assert.equal(fs.existsSync(expiredTrash), false, "Actually expired trash entry (>14d since deletion) MUST be pruned");
    assert.equal(pruneReport.trashRemoved, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.0.4 regressions: 0444 read-only edit+restore_backup, strict run_pipeline maxOutputChars, >8 media truncation notice & manifest version parity", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-v204-"));
  const backupDir = path.join(dir, "edit_backups");
  configureEditBackupDir(backupDir);
  try {
    // 1. Read-only (0444) file can be edited AND restored via restore_backup without EACCES while preserving 0444
    const roFile = path.join(dir, "readonly.txt");
    fs.writeFileSync(roFile, "original readonly content\n", "utf8");
    fs.chmodSync(roFile, 0o444);

    const edited = editFileSafe({ filePath: roFile, target: "original", replacement: "modified" });
    assert.equal(edited.ok, true);
    assert.match(fs.readFileSync(roFile, "utf8"), /modified readonly content/);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(roFile).mode & 0o777, 0o444, "editFileSafe must preserve 0444");
    }

    const restored = fsManageSafe({ action: "restore_backup", sourcePath: edited.backupPath, resolvePathSafe: (p) => p });
    assert.equal(restored.ok, true);
    assert.match(fs.readFileSync(roFile, "utf8"), /original readonly content/);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(roFile).mode & 0o777, 0o444, "restore_backup must preserve 0444");
    }
    // Restore writable mode before cleanup on Windows
    try { fs.chmodSync(roFile, 0o666); } catch {}

    // 2. run_pipeline strictly honors maxOutputChars=1000 even across 15 steps with returnAllSteps=true
    let pipelineHandler = null;
    const fakeServer = {
      tool: (name, _desc, _schema, handler) => {
        if (name === "run_pipeline") pipelineHandler = handler;
      }
    };
    const fakePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    registerPipelineTools(fakeServer, {
      audit: () => {},
      invokeInternalTool: async (toolName, args) => {
        if (toolName === "big_text") {
          return { content: [{ type: "text", text: `STEP_${args.n}_` + "A".repeat(800) }] };
        }
        if (toolName === "nine_images") {
          return {
            content: Array.from({ length: 9 }, () => ({ type: "image", data: fakePng, mimeType: "image/png" }))
          };
        }
        return { content: [{ type: "text", text: "ok" }] };
      }
    });

    const fifteenSteps = Array.from({ length: 15 }, (_, n) => ({ id: `s${n}`, tool: "big_text", arguments: { n } }));
    const bounded = await pipelineHandler({
      steps: fifteenSteps,
      stopOnError: true,
      returnAllSteps: true,
      maxOutputChars: 1000
    }, {});
    assert.equal(Boolean(bounded.isError), false);
    const boundedText = bounded.content[0].text;
    assert.ok(boundedText.length <= 1000, `Expected run_pipeline text <= 1000 chars, got ${boundedText.length}`);
    const boundedJson = JSON.parse(boundedText);
    assert.equal(boundedJson.ok, true);
    assert.equal(boundedJson.outputTruncated, true);
    assert.equal(boundedJson.completedSteps, 15);

    // 3. run_pipeline reports media truncation explicitly when >8 images are produced
    const mediaRes = await pipelineHandler({
      steps: [{ id: "imgs", tool: "nine_images", arguments: {} }],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 12000
    }, {});
    assert.equal(Boolean(mediaRes.isError), false);
    assert.equal(mediaRes.content.length, 9, "1 JSON summary + 8 attached image blocks");
    const mediaJson = JSON.parse(mediaRes.content[0].text);
    assert.equal(mediaJson.attachedMediaCount, 8);
    assert.equal(mediaJson.totalMediaCount, 9);
    assert.equal(mediaJson.droppedMediaCount, 1);
    assert.equal(mediaJson.mediaTruncated, true);
    assert.match(mediaJson.finalOutput, /8\/9/);

    // 4. All release manifests stay on the exact same version
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const pkgVer = JSON.parse(fs.readFileSync(path.join(repoRoot, "hub", "package.json"), "utf8")).version;
    const lockVer = JSON.parse(fs.readFileSync(path.join(repoRoot, "hub", "package-lock.json"), "utf8")).version;
    const srvJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "server.json"), "utf8"));
    const plugVer = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugin.json"), "utf8")).version;
    assert.equal(lockVer, pkgVer, "hub/package-lock.json version must match hub/package.json");
    assert.equal(srvJson.version, pkgVer, "server.json version must match hub/package.json");
    assert.equal(srvJson.packages?.[0]?.version, pkgVer, "server.json packages[0].version must match hub/package.json");
    assert.equal(plugVer, pkgVer, "plugin.json version must match hub/package.json");
    assert.equal(buildOpenApiSpec().info.version, pkgVer, "openapi-bridge default version must match hub/package.json");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.0.5 regressions: pipeline alias validation, batch all-failed stop, fair water-filling budget, file_stat dedup, split ports/tasks & toolchain counts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-v205-"));
  try {
    let pipelineHandler = null;
    const fakeServer = {
      tool: (name, _desc, _schema, handler) => {
        if (name === "run_pipeline") pipelineHandler = handler;
      }
    };
    let ranStep2 = false;
    registerPipelineTools(fakeServer, {
      audit: () => {},
      invokeInternalTool: async (toolName, args) => {
        if (toolName === "batch_read") {
          const br = batchReadSafe(args.items, (p) => p);
          return { content: [{ type: "text", text: JSON.stringify(br) }] };
        }
        if (toolName === "mark_step2") {
          ranStep2 = true;
          return { content: [{ type: "text", text: '{"ok":true}' }] };
        }
        if (toolName === "emit_len") {
          return { content: [{ type: "text", text: "X".repeat(args.len) }] };
        }
        return { content: [{ type: "text", text: '{"ok":true}' }] };
      }
    });

    // 1. Numeric step alias ("0") and duplicate aliases rejected up front before executing any step
    const numAlias = await pipelineHandler({
      steps: [
        { tool: "emit_len", arguments: { len: 10 } },
        { id: "0", tool: "emit_len", arguments: { len: 10 } }
      ],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 24000
    }, {});
    assert.equal(Boolean(numAlias.isError), true);
    assert.match(numAlias.content[0].text, /purely numeric/i);

    const dupAlias = await pipelineHandler({
      steps: [
        { id: "dup", tool: "emit_len", arguments: { len: 10 } },
        { id: "dup", tool: "emit_len", arguments: { len: 10 } }
      ],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 24000
    }, {});
    assert.equal(Boolean(dupAlias.isError), true);
    assert.match(dupAlias.content[0].text, /Duplicate step id/i);

    // 2. batch_read where every item fails halts pipeline when stopOnError=true
    ranStep2 = false;
    const batchFail = await pipelineHandler({
      steps: [
        { id: "br", tool: "batch_read", arguments: { items: [{ filePath: path.join(dir, "does-not-exist.txt") }] } },
        { id: "after", tool: "mark_step2", arguments: {} }
      ],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 24000
    }, {});
    assert.equal(Boolean(batchFail.isError), true, "All-failed batch_read must fail pipeline");
    assert.equal(ranStep2, false, "Step after all-failed batch_read must not execute");
    const batchFailJson = JSON.parse(batchFail.content[0].text);
    assert.equal(batchFailJson.ok, false);
    assert.equal(batchFailJson.completedSteps, 0);
    assert.equal(batchFailJson.executedSteps, 1);

    // 3. Plenty of budget (24000): 720-char step + 104-char step MUST NOT truncate step 0 to 412
    const fairRes = await pipelineHandler({
      steps: [
        { id: "long_step", tool: "emit_len", arguments: { len: 720 } },
        { id: "short_step", tool: "emit_len", arguments: { len: 104 } }
      ],
      stopOnError: true,
      returnAllSteps: true,
      maxOutputChars: 24000
    }, {});
    assert.equal(Boolean(fairRes.isError), false);
    const fairJson = JSON.parse(fairRes.content[0].text);
    assert.equal(fairJson.steps[0].output.length, 720, "Long step must keep full 720 chars when budget is ample");
    assert.equal(fairJson.steps[1].output.length, 104);
    assert.equal(Boolean(fairJson.outputTruncated), false);

    // 4. system_inspect file_stat deduplicates normalized paths (and case-folded paths on Windows)
    const sampleFile = path.join(dir, "package.json");
    fs.writeFileSync(sampleFile, '{"name":"demo"}\n', "utf8");
    const dupPaths = process.platform === "win32"
      ? [sampleFile, path.join(dir, "PACKAGE.JSON"), path.join(dir, ".", "package.json")]
      : [sampleFile, path.join(dir, ".", "package.json")];
    const statRes = await systemInspectSafe({
      action: "file_stat",
      filePaths: dupPaths,
      resolvePathSafe: (p) => path.resolve(p)
    });
    assert.equal(statRes.ok, true);
    assert.equal(statRes.items.length, 1, "Duplicate/case-variant paths to the same file must collapse to 1 item");

    // 5. Split listening_ports & scheduled_tasks actions work independently
    const lp = await systemInspectSafe({ action: "listening_ports", maxResults: 3, resolvePathSafe: (p) => path.resolve(p) });
    assert.equal(lp.ok, true);
    assert.equal(lp.action, "listening_ports");
    const st = await systemInspectSafe({ action: "scheduled_tasks", maxResults: 3, resolvePathSafe: (p) => path.resolve(p) });
    assert.equal(st.ok, true);
    assert.equal(st.action, "scheduled_tasks");

    // 6. toolchains exposes cliInstalledCount (and browsersInstalledCount on Windows when browsers queried)
    const tc = await systemInspectSafe({ action: "toolchains", query: "edge", resolvePathSafe: (p) => path.resolve(p) });
    assert.equal(tc.ok, true);
    assert.equal(tc.cliInstalledCount, tc.installedCount);
    if (process.platform === "win32") {
      assert.equal(typeof tc.browsersInstalledCount, "number");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.0.6 regressions: rollback conflict/delete/atomic guard, backup integrity, pipeline unresolved refs & tool output bounds", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v206-"));
  const prevBkDir = getEditBackupDir();
  try {
    // 1. Pipeline: unresolved {{steps.*}} fails before invoking tool, does not inflate executedSteps, and preserves literal {{var}}
    const calls = [];
    let runPipeline = null;
    registerPipelineTools(
      { tool(name, _d, _s, fn) { if (name === "run_pipeline") runPipeline = fn; } },
      {
        audit: () => {},
        invokeInternalTool: async (tool, args) => {
          calls.push({ tool, args });
          if (tool === "mcp_hub") {
            return { content: [{ type: "text", text: JSON.stringify({ ok: true, results: [{ ok: false }] }) }] };
          }
          if (tool === "batch_read") {
            return { content: [{ type: "text", text: JSON.stringify({ results: [{ ok: false, error: "ENOENT" }] }) }] };
          }
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, echoed: args }) }] };
        }
      }
    );

    const badRef = await runPipeline({
      steps: [
        { id: "okStep", tool: "list_dir", arguments: {} },
        { id: "badStep", tool: "file_stat", arguments: { path: "{{steps.missing.json.path}}" } },
        { id: "never", tool: "list_dir", arguments: {} }
      ],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 24000
    });
    const badRefJson = JSON.parse(badRef.content[0].text);
    assert.equal(badRefJson.ok, false);
    assert.equal(badRefJson.executedSteps, 2);
    assert.equal(badRefJson.invokedSteps, 1, "Unresolved ref step must not be counted as invoked");
    assert.equal(calls.length, 1);
    assert.match(badRefJson.steps[1].error, /Unresolved step reference.*step 1.*badStep.*steps\.missing\.json\.path/);

    const litRes = await runPipeline({
      steps: [{ id: "lit", tool: "write_file", arguments: { content: "Hi {{userName}}" } }],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 24000
    });
    assert.equal(JSON.parse(litRes.content[0].text).ok, true);
    assert.equal(calls[calls.length - 1].args.content, "Hi {{userName}}");

    // 2. Pipeline: oversized alias error strictly respects maxOutputChars
    const longIdRes = await runPipeline({
      steps: [{ id: "x".repeat(1600), tool: "list_dir", arguments: {} }],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 1000
    });
    assert.equal(longIdRes.isError, true);
    assert.ok(longIdRes.content[0].text.length <= 1000);
    assert.equal(JSON.parse(longIdRes.content[0].text).ok, false);

    // 3. Pipeline: allBatchResultsFailed only triggers for Hub batch tools, not external mcp_hub
    const extRes = await runPipeline({
      steps: [
        { id: "ext", tool: "mcp_hub", arguments: {} },
        { id: "after", tool: "list_dir", arguments: {} }
      ],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 24000
    });
    assert.equal(JSON.parse(extRes.content[0].text).ok, true);
    const hubBatchRes = await runPipeline({
      steps: [
        { id: "br", tool: "batch_read", arguments: {} },
        { id: "after", tool: "list_dir", arguments: {} }
      ],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 24000
    });
    assert.equal(JSON.parse(hubBatchRes.content[0].text).ok, false);
    assert.equal(JSON.parse(hubBatchRes.content[0].text).executedSteps, 1);

    // 4. grepSearchSafe strictly honors maxResults inside contextLines window
    const grepDir = path.join(dir, "grep");
    fs.mkdirSync(grepDir, { recursive: true });
    fs.writeFileSync(path.join(grepDir, "dense.txt"), "hit 1\nhit 2\nhit 3\nhit 4\nother 5\n", "utf8");
    const gr = grepSearchSafe({ rootDir: grepDir, query: "hit", maxResults: 1, contextLines: 3 });
    assert.equal(gr.matchCount, 1);
    assert.equal(gr.truncated, true);

    // 5. codeOutlineSafe sets truncated=true when hitting maxItems (MD, JSON) and false at exact boundary
    const mdFile = path.join(dir, "headings.md");
    fs.writeFileSync(mdFile, Array.from({ length: 12 }, (_, i) => `## H${i + 1}\nbody`).join("\n"), "utf8");
    assert.equal(codeOutlineSafe(mdFile, { maxItems: 10 }).truncated, true);
    assert.equal(codeOutlineSafe(mdFile, { maxItems: 12 }).truncated, false);

    // 6. system_inspect toolchains filters single and multi-word browser queries & separates matched vs total counts
    if (process.platform === "win32") {
      const tcFf = await systemInspectSafe({ action: "toolchains", query: "firefox", resolvePathSafe: (p) => path.resolve(p) });
      assert.deepEqual(Object.keys(tcFf.extras.browsers), ["firefox"]);
      assert.equal(typeof tcFf.browsersTotalInstalledCount, "number");
      assert.equal(tcFf.browsersInstalledCount, tcFf.extras.browsers.firefox ? 1 : 0);

      const tcMulti = await systemInspectSafe({ action: "toolchains", query: "chrome firefox", resolvePathSafe: (p) => path.resolve(p) });
      assert.deepEqual(Object.keys(tcMulti.extras.browsers).sort(), ["chrome", "firefox"]);
    }

    // 7. Backup failure aborts writes; corrupted or missing-hash backup is rejected on restore
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "not-a-dir", "utf8");
    const tFile = path.join(dir, "target.txt");
    fs.writeFileSync(tFile, "original", "utf8");
    configureEditBackupDir(path.join(blocker, "sub"));
    assert.throws(() => editFileSafe({ filePath: tFile, target: "original", replacement: "changed" }), /Failed to create edit backup/);
    assert.equal(fs.readFileSync(tFile, "utf8"), "original");

    const bkDir = path.join(dir, "backups");
    configureEditBackupDir(bkDir);
    const ed = editFileSafe({ filePath: tFile, target: "original", replacement: "modified" });
    const meta = JSON.parse(fs.readFileSync(`${ed.backupPath}.json`, "utf8"));
    assert.equal(meta.sha256, ed.sha256Before);

    // Tamper backup (same length) -> rejected
    fs.writeFileSync(ed.backupPath, "ORIGINAL", "utf8");
    assert.throws(
      () => fsManageSafe({ action: "restore_backup", sourcePath: ed.backupPath, resolvePathSafe: (p) => p }),
      /sha256 mismatch/
    );
    // Remove .json metadata -> rejected when no expectedSha256 is provided
    fs.rmSync(`${ed.backupPath}.json`, { force: true });
    assert.throws(
      () => fsManageSafe({ action: "restore_backup", sourcePath: ed.backupPath, destPath: tFile, resolvePathSafe: (p) => p }),
      /missing sha256 metadata/
    );

    // 8. stdio E2E: batch_edit(rollbackOnFail=true) refuses rollback atomically on concurrent edit OR file deletion
    const e2eWork = path.join(dir, "e2e_work");
    const e2eData = path.join(dir, "e2e_data");
    fs.mkdirSync(e2eWork, { recursive: true });
    fs.mkdirSync(e2eData, { recursive: true });
    fs.writeFileSync(path.join(e2eData, "config.json"), JSON.stringify({
      host: "127.0.0.1",
      port: 29987,
      adminPort: 29988,
      allowedRoots: [dir],
      defaultCwd: e2eWork,
      disableUpdateCheck: true,
      disableAdminConsole: true
    }, null, 2));
    const fileA = path.join(e2eWork, "a.txt");
    const fileB = path.join(e2eWork, "b.txt");
    const fileDel = path.join(e2eWork, "del.txt");
    fs.writeFileSync(fileA, "A1", "utf8");
    fs.writeFileSync(fileB, "B1", "utf8");
    fs.writeFileSync(fileDel, "D1", "utf8");

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const child = spawn(process.execPath, ["hub/server.mjs", "--stdio"], {
      cwd: repoRoot,
      env: { ...process.env, GEMINI_HUB_DATA_DIR: e2eData, GEMINI_HUB_NO_NOTIFY: "1" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let sbuf = "";
    const pending = new Map();
    child.stdout.on("data", (chunk) => {
      sbuf += chunk.toString("utf8");
      let idx;
      while ((idx = sbuf.indexOf("\n")) >= 0) {
        const line = sbuf.slice(0, idx).trim();
        sbuf = sbuf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && pending.has(msg.id)) {
            pending.get(msg.id)(msg);
            pending.delete(msg.id);
          }
        } catch {}
      }
    });
    const rpc = (method, params, id) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 25000);
        pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } }, 1);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      // 8a. Multi-file concurrent edit on fileB during verify -> entire batch rollback refused (fileA stays A2, fileB stays B3)
      const editBHelper = path.join(e2eWork, "edit_b.cjs");
      fs.writeFileSync(editBHelper, `require("node:fs").writeFileSync(${JSON.stringify(fileB)}, "B3"); process.exit(1);\n`, "utf8");
      const resp1 = await rpc("tools/call", {
        name: "batch_edit",
        arguments: {
          edits: [
            { filePath: fileA, target: "A1", replacement: "A2" },
            { filePath: fileB, target: "B1", replacement: "B2" }
          ],
          rollbackOnFail: true,
          verify: { command: "node edit_b.cjs", cwd: e2eWork, timeoutSec: 15 }
        }
      }, 2);
      const p1 = JSON.parse(resp1.result.content[0].text);
      assert.equal(p1.ok, false);
      assert.equal(p1.rolledBack, false);
      assert.deepEqual(p1.restoredFiles, [], "Atomic rollback must not leave partial/mixed state");
      assert.equal(fs.readFileSync(fileA, "utf8"), "A2");
      assert.equal(fs.readFileSync(fileB, "utf8"), "B3");

      // 8b. File deleted during verify -> rollback refused instead of recreating deleted file
      const delHelper = path.join(e2eWork, "del_f.cjs");
      fs.writeFileSync(delHelper, `require("node:fs").rmSync(${JSON.stringify(fileDel)}); process.exit(1);\n`, "utf8");
      const resp2 = await rpc("tools/call", {
        name: "batch_edit",
        arguments: {
          edits: [{ filePath: fileDel, target: "D1", replacement: "D2" }],
          rollbackOnFail: true,
          verify: { command: "node del_f.cjs", cwd: e2eWork, timeoutSec: 15 }
        }
      }, 3);
      const p2 = JSON.parse(resp2.result.content[0].text);
      assert.equal(p2.ok, false);
      assert.equal(p2.rolledBack, false);
      assert.ok(p2.rollbackErrors.some((e) => /deleted on disk/.test(e)));
      assert.equal(fs.existsSync(fileDel), false, "Deleted file must not be recreated by rollback");
    } finally {
      child.stdin.end();
      child.kill();
    }
  } finally {
    configureEditBackupDir(prevBkDir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.0.7 regressions: standard profile shell guard, dispatch_agent default list, checkpoint path guard, strict line ranges, exact N+1 truncation, Windows backslash globs & batch_edit verify-fail semantics", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v207-"));
  const prevBkDir = getEditBackupDir();
  try {
    // 1. securityProfile=standard blocks run_checks, batch_edit(verify), project_diagnostics, cocos_build, mcp_hub(search), wait_task(sendInput)
    const stdPolicy = { securityProfile: "standard" };
    assert.equal(evaluateToolPolicy("run_checks", { checks: [{ command: "echo hi" }] }, stdPolicy).allowed, false);
    assert.equal(evaluateToolPolicy("batch_edit", { edits: [], verify: { command: "echo hi" } }, stdPolicy).allowed, false);
    assert.equal(evaluateToolPolicy("batch_edit", { edits: [] }, stdPolicy).allowed, true, "batch_edit without verify stays allowed under standard");
    assert.equal(evaluateToolPolicy("project_diagnostics", {}, stdPolicy).allowed, false);
    assert.equal(evaluateToolPolicy("cocos_build", {}, stdPolicy).allowed, false);
    assert.equal(evaluateToolPolicy("mcp_hub", { action: "search" }, stdPolicy).allowed, false);
    assert.equal(evaluateToolPolicy("wait_task", { taskId: "t1", sendInput: "y\n" }, stdPolicy).allowed, false);
    assert.equal(evaluateToolPolicy("git_action", { action: "status" }, stdPolicy).allowed, true, "allowlisted git_action stays available in standard");

    // 2. dispatch_agent({}) omitting action defaults to read-only list -> allowed across standard, readonly, disableShell, pauseWrites
    assert.equal(evaluateToolPolicy("dispatch_agent", {}, { securityProfile: "standard" }).allowed, true);
    assert.equal(evaluateToolPolicy("dispatch_agent", {}, { securityProfile: "readonly" }).allowed, true);
    assert.equal(evaluateToolPolicy("dispatch_agent", {}, { disableShell: true }).allowed, true);
    assert.equal(evaluateToolPolicy("dispatch_agent", {}, { pauseWrites: true }).allowed, true);
    assert.equal(evaluateToolPolicy("dispatch_agent", { action: "run" }, { securityProfile: "standard" }).allowed, false);

    // 3. restoreCheckpoint enforces resolvePathSafe (blocks restoring file now outside allowedRoots)
    const cpBkDir = path.join(dir, "cp_backups");
    configureEditBackupDir(cpBkDir);
    const allowedSub = path.join(dir, "allowed");
    const restrictedSub = path.join(dir, "restricted");
    fs.mkdirSync(allowedSub, { recursive: true });
    fs.mkdirSync(restrictedSub, { recursive: true });
    const targetF = path.join(restrictedSub, "secret.txt");
    fs.writeFileSync(targetF, "v1\n", "utf8");
    const edCp = editFileSafe({ filePath: targetF, target: "v1", replacement: "v2" });
    const cpStore = createCheckpointStore({ dataDir: dir });
    const cp = cpStore.recordCheckpoint({ tool: "edit_file", files: [edCp] });
    assert.throws(
      () => cpStore.restoreCheckpoint(cp.id, {
        resolvePathSafe: (p) => resolvePathWithSecurity(p, { allowAllPaths: false, allowedRoots: [allowedSub], sensitivePathGuard: true })
      }),
      /outside allowed/i
    );
    assert.equal(fs.readFileSync(targetF, "utf8"), "v2\n", "Blocked checkpoint restore must not modify file");

    // 4. batchReadSafe rejects inverted range & out-of-bounds startLine, while clamping endLine > totalLines & allowing empty file startLine=1
    const fiveLineFile = path.join(allowedSub, "five.txt");
    const emptyFile = path.join(allowedSub, "empty.txt");
    fs.writeFileSync(fiveLineFile, "L1\nL2\nL3\nL4\nL5\n", "utf8");
    fs.writeFileSync(emptyFile, "", "utf8");

    const brBad = batchReadSafe([
      { filePath: fiveLineFile, startLine: 999999 },
      { filePath: fiveLineFile, startLine: 4, endLine: 2 },
      { filePath: emptyFile, startLine: 2 }
    ], (p) => p);
    assert.equal(brBad.results[0].ok, false);
    assert.match(brBad.results[0].error, /out of bounds/i);
    assert.equal(brBad.results[1].ok, false);
    assert.match(brBad.results[1].error, /less than startLine/i);
    assert.equal(brBad.results[2].ok, false);
    assert.match(brBad.results[2].error, /out of bounds/i);

    const brGood = batchReadSafe([
      { filePath: fiveLineFile, startLine: 2, endLine: 500 },
      { filePath: emptyFile, startLine: 1, endLine: 10 }
    ], (p) => p);
    assert.equal(brGood.results[0].ok, true);
    assert.equal(brGood.results[0].endLine, 5);
    assert.equal(brGood.results[1].ok, true);
    assert.equal(brGood.results[1].endLine, 0);

    // 5. Exact N+1 truncation (no false truncated=true on unique match) & Windows backslash glob support
    const searchRoot = path.join(dir, "search_root");
    const libSub = path.join(searchRoot, "lib");
    fs.mkdirSync(libSub, { recursive: true });
    fs.writeFileSync(path.join(libSub, "exec-utils.mjs"), "export const UNIQUE_TOKEN_V207 = 1;\n", "utf8");
    fs.writeFileSync(path.join(searchRoot, "other.txt"), "hello world\n", "utf8");

    const ffExact = findFilesSafe({ rootDir: searchRoot, pattern: "exec-utils.mjs", maxResults: 1 });
    assert.equal(ffExact.count, 1);
    assert.equal(ffExact.truncated, false, "Unique file match with maxResults=1 must not report truncated=true");

    const ffTrunc = findFilesSafe({ rootDir: searchRoot, pattern: "*", maxResults: 1 });
    assert.equal(ffTrunc.count, 1);
    assert.equal(ffTrunc.truncated, true);
    assert.equal(ffTrunc.limitReason, "maxResults");

    const gsExact = grepSearchSafe({ rootDir: searchRoot, query: "UNIQUE_TOKEN_V207", maxResults: 1 });
    assert.equal(gsExact.matchCount, 1);
    assert.equal(gsExact.truncated, false, "Unique grep hit with maxResults=1 must not report truncated=true");

    if (process.platform === "win32") {
      const ffWinSlash = findFilesSafe({ rootDir: searchRoot, pattern: "lib\\exec-utils.mjs", maxResults: 5 });
      assert.equal(ffWinSlash.count, 1, "Windows backslash relative pattern must match lib/exec-utils.mjs");
      const gsWinSlash = grepSearchSafe({ rootDir: searchRoot, query: "UNIQUE_TOKEN_V207", fileGlob: "lib\\exec-utils.mjs", maxResults: 5 });
      assert.equal(gsWinSlash.matchCount, 1, "Windows backslash fileGlob must match lib/exec-utils.mjs");
    }

    // 6. stdio E2E: read_file range errors + open-ended pagination, AND batch_edit(verify fail, rollbackOnFail=false) returns isError=true + ok=false + checkpointId
    const e2eData = path.join(dir, "e2e_data");
    fs.mkdirSync(e2eData, { recursive: true });
    fs.writeFileSync(path.join(e2eData, "config.json"), JSON.stringify({
      host: "127.0.0.1", port: 29989, adminPort: 29990,
      allowedRoots: [dir], defaultCwd: allowedSub,
      disableUpdateCheck: true, disableAdminConsole: true
    }, null, 2));

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const child = spawn(process.execPath, ["hub/server.mjs", "--stdio"], {
      cwd: repoRoot,
      env: { ...process.env, GEMINI_HUB_DATA_DIR: e2eData, GEMINI_HUB_NO_NOTIFY: "1" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let sbuf = "";
    const pending = new Map();
    child.stdout.on("data", (chunk) => {
      sbuf += chunk.toString("utf8");
      let idx;
      while ((idx = sbuf.indexOf("\n")) >= 0) {
        const line = sbuf.slice(0, idx).trim();
        sbuf = sbuf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && pending.has(msg.id)) {
            pending.get(msg.id)(msg);
            pending.delete(msg.id);
          }
        } catch {}
      }
    });
    const rpc = (method, params, id) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 25000);
        pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "v207", version: "1.0" } }, 1);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      const rfOob = await rpc("tools/call", { name: "read_file", arguments: { filePath: fiveLineFile, startLine: 999999 } }, 2);
      assert.equal(Boolean(rfOob.result?.isError), true);
      assert.match(rfOob.result.content[0].text, /out of bounds/i);

      const rfInv = await rpc("tools/call", { name: "read_file", arguments: { filePath: fiveLineFile, startLine: 4, endLine: 2 } }, 3);
      assert.equal(Boolean(rfInv.result?.isError), true);
      assert.match(rfInv.result.content[0].text, /less than startLine/i);

      // Open-ended startLine > 250 without endLine must succeed cleanly!
      const bigFile = path.join(allowedSub, "big300.txt");
      fs.writeFileSync(bigFile, Array.from({ length: 300 }, (_, i) => `row_${i + 1}`).join("\n") + "\n", "utf8");
      const rfPage = await rpc("tools/call", { name: "read_file", arguments: { filePath: bigFile, startLine: 280 } }, 4);
      assert.equal(Boolean(rfPage.result?.isError), false);
      assert.match(rfPage.result.content[0].text, /280: row_280/);
      assert.match(rfPage.result.content[0].text, /300: row_300/);

      // batch_edit verify fail with rollbackOnFail=false -> ok=false, isError=true, editsApplied=true, rolledBack=false, checkpointId recorded
      const beFile = path.join(allowedSub, "be_verify.txt");
      fs.writeFileSync(beFile, "before\n", "utf8");
      const beRes = await rpc("tools/call", {
        name: "batch_edit",
        arguments: {
          edits: [{ filePath: beFile, target: "before", replacement: "after" }],
          rollbackOnFail: false,
          verify: { command: "node -e \"process.exit(1)\"", cwd: allowedSub, timeoutSec: 15 }
        }
      }, 5);
      assert.equal(Boolean(beRes.result?.isError), true, "batch_edit verify fail must return isError=true even when rollbackOnFail=false");
      const beJson = JSON.parse(beRes.result.content[0].text);
      assert.equal(beJson.ok, false);
      assert.equal(beJson.verifyPassed, false);
      assert.equal(beJson.editsApplied, true);
      assert.equal(beJson.rolledBack, false);
      assert.ok(beJson.checkpointId, "checkpointId must still be recorded for manual undo when edits remain on disk");
      assert.equal(fs.readFileSync(beFile, "utf8"), "after\n");
    } finally {
      child.stdin.end();
      child.kill();
    }
  } finally {
    configureEditBackupDir(prevBkDir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.0.8 regressions: monotonic policy, desktop_run_steps/mcp_hub(search)/browser_devtools guards, SSRF, projectBootstrap memoryHits, OAuth2 revoke, auditJsonl prune, OpenAPI & pipeline abort", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-v208-"));
  try {
    // 1. Monotonic mergeSecurityProfile: per-client override can only tighten, never weaken global profile
    assert.equal(mergeSecurityProfile("readonly", "power"), "readonly");
    assert.equal(mergeSecurityProfile("standard", "power"), "standard");
    assert.equal(mergeSecurityProfile("power", "standard"), "standard");
    assert.equal(mergeSecurityProfile("power", "readonly"), "readonly");
    assert.equal(mergeSecurityProfile("standard", "readonly"), "readonly");
    assert.equal(mergeSecurityProfile("power", undefined), "power");

    // 2. Policy tightening: desktop_run_steps, mcp_hub(search), browser_devtools(reconnect/select_page), browser_cua(motion_policy)
    assert.equal(evaluateToolPolicy("desktop_run_steps", {}, { securityProfile: "standard" }).allowed, false);
    assert.equal(evaluateToolPolicy("desktop_run_steps", {}, { disableShell: true }).allowed, false);
    assert.equal(evaluateToolPolicy("mcp_hub", { action: "search" }, { securityProfile: "readonly" }).allowed, false);
    assert.equal(evaluateToolPolicy("mcp_hub", { action: "search" }, { pauseWrites: true }).allowed, false);
    assert.equal(evaluateToolPolicy("browser_devtools", { action: "list_pages", reconnect: true }, { readOnlyMode: true }).allowed, false);
    assert.equal(evaluateToolPolicy("browser_devtools", { action: "list_pages", browserUrl: "http://127.0.0.1:9222" }, { pauseWrites: true }).allowed, false);
    assert.equal(evaluateToolPolicy("browser_devtools", { action: "select_page" }, { readOnlyMode: true }).allowed, false);
    assert.equal(evaluateToolPolicy("browser_cua", { action: "motion_policy" }, { readOnlyMode: true }).allowed, false);

    // 3. Loopback SSRF guard & validateToolPathArgs
    assert.equal(isLoopbackHttpUrl("http://127.0.0.1:9222"), true);
    assert.equal(isLoopbackHttpUrl("http://localhost:9222"), true);
    assert.equal(isLoopbackHttpUrl("http://[::1]:9222"), true);
    assert.equal(isLoopbackHttpUrl("http://169.254.169.254/latest/meta-data"), false);
    assert.equal(isLoopbackHttpUrl("https://evil.example.com"), false);
    assert.equal(isLoopbackHttpUrl("file:///etc/passwd"), false);

    const seenPaths = [];
    validateToolPathArgs(
      { script_path: "/a/b.py", files: ["/c/d.txt", ""], other: 123 },
      ["script_path", "files"],
      (p) => seenPaths.push(p)
    );
    assert.deepEqual(seenPaths, ["/a/b.py", "/c/d.txt"]);

    // 4. projectBootstrapSafe actually queries localMemorySafe & scans 1st-level subPackageJsons when root lacks package.json
    const projDir = path.join(dir, "my-demo-app");
    fs.mkdirSync(path.join(projDir, "hub"), { recursive: true });
    fs.writeFileSync(path.join(projDir, "README.md"), "# my-demo-app\n", "utf8");
    fs.writeFileSync(path.join(projDir, "hub", "package.json"), JSON.stringify({ name: "my-demo-hub", version: "1.2.3" }), "utf8");
    const memPath = path.join(dir, "MEMORY.md");
    fs.writeFileSync(memPath, "# MEMORY\n- my-demo-app uses port 3000\n", "utf8");
    const boot = await projectBootstrapSafe(projDir, { memoryPath: memPath });
    assert.equal(boot.projectName, "my-demo-app");
    assert.equal(boot.packageJson, null);
    assert.ok(Array.isArray(boot.subPackageJsons) && boot.subPackageJsons.length === 1 && boot.subPackageJsons[0].dir === "hub");
    assert.ok(Array.isArray(boot.memoryHits) && boot.memoryHits.length >= 1, "projectBootstrapSafe must return memoryHits from MEMORY.md");

    // 5. OAuth2 revokeTokenByHash rejects empty string & deletes superseded sibling tokens sharing refreshHash
    const oauthDir = path.join(dir, "oauth");
    fs.mkdirSync(oauthDir, { recursive: true });
    const seedState = {
      clients: { "c1": { client_id: "c1", client_name: "Test", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] } },
      tokens: {
        "aaaa111122223333": { accessHash: "aaaa111122223333", refreshHash: "shared_ref_hash", client_id: "c1", superseded: false, expiresAt: Date.now() + 60000, refreshExpiresAt: Date.now() + 120000 },
        "bbbb444455556666": { accessHash: "bbbb444455556666", refreshHash: "shared_ref_hash", client_id: "c1", superseded: true, expiresAt: Date.now() + 60000, refreshExpiresAt: Date.now() + 120000 },
        "cccc777788889999": { accessHash: "cccc777788889999", refreshHash: "other_ref_hash", client_id: "c2", superseded: false, expiresAt: Date.now() + 60000, refreshExpiresAt: Date.now() + 120000 }
      }
    };
    fs.writeFileSync(path.join(oauthDir, "oauth-state.json"), JSON.stringify(seedState, null, 2), "utf8");
    const oauth = createOAuth2Manager({ dataDir: oauthDir, getConfig: () => ({ authMode: "oauth2" }) });
    assert.equal(oauth.revokeTokenByHash(""), false, "empty string must not revoke any token");
    assert.equal(oauth.revokeTokenByHash("   "), false, "whitespace must not revoke any token");
    assert.equal(oauth.revokeTokenByHash("aaaa1111"), true);
    const persistedOAuth = JSON.parse(fs.readFileSync(path.join(oauthDir, "oauth-state.json"), "utf8"));
    assert.equal(Object.keys(persistedOAuth.tokens).length, 1, "revoking active token must also purge superseded siblings sharing refreshHash");
    assert.ok(persistedOAuth.tokens["cccc777788889999"]);

    // 6. pruneHubStorage trims auditJsonl as well as auditLog
    const auditLog = path.join(dir, "audit.log");
    const auditJsonl = path.join(dir, "audit.jsonl");
    const bigLines = Array.from({ length: 400 }, (_, i) => `{"seq":${i},"tool":"read_file","ok":true}\n`).join("");
    fs.writeFileSync(auditLog, bigLines, "utf8");
    fs.writeFileSync(auditJsonl, bigLines, "utf8");
    const pruned = pruneHubStorage({ auditLog, auditJsonl, maxAuditBytes: 1024 });
    assert.equal(pruned.auditTrimmed, true);
    assert.equal(pruned.auditJsonlTrimmed, true);
    assert.ok(fs.statSync(auditJsonl).size < bigLines.length);

    // 7. OpenAPI spec: IPv6 CORS, securitySchemes for oauth2, truncation metadata
    assert.equal(matchAllowedCorsOrigin("http://[::1]:3000", ["http://[::1]:3000"]), "http://[::1]:3000");
    const fakeTools = Array.from({ length: 35 }, (_, i) => ({
      name: `tool_${i}`,
      description: `Tool ${i}`,
      inputSchema: { type: "object", properties: { x: { type: "string" } }, required: i === 0 ? ["x"] : [] }
    }));
    const oaSpec = buildOpenApiSpec({ tools: fakeTools, maxOps: 10, authMode: "oauth2" });
    assert.equal(oaSpec["x-hub-tools-total"], 35);
    assert.equal(oaSpec["x-hub-tools-included"], 10);
    assert.equal(oaSpec["x-hub-tools-truncated"], true);
    assert.equal(oaSpec.paths["/tool_0"].post.requestBody.required, true);
    assert.equal(oaSpec.paths["/tool_1"].post.requestBody.required, false);
    assert.ok(oaSpec.components?.securitySchemes?.bearerAuth);

    // 8. run_pipeline respects AbortSignal and clears stale media on failed step
    let pipeHandler = null;
    const mockSrv = { tool: (n, _d, _s, h) => { if (n === "run_pipeline") pipeHandler = h; } };
    const ac = new AbortController();
    ac.abort();
    registerPipelineTools(mockSrv, {
      audit: () => {},
      invokeInternalTool: async () => ({ content: [{ type: "text", text: "should not run" }] })
    });
    const abortedRes = await pipeHandler({
      steps: [{ id: "s1", tool: "read_file", arguments: {} }],
      stopOnError: true,
      returnAllSteps: false,
      maxOutputChars: 12000
    }, { signal: ac.signal });
    assert.equal(abortedRes.isError, true);
    const abortedJson = JSON.parse(abortedRes.content[0].text);
    assert.equal(abortedJson.invokedSteps, 0);
    assert.equal(abortedJson.steps[0].aborted, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.0.9 hardening: non-UTF8 edit guard, sensitive sidecars, deep & YAML redaction, fail-closed profile, terminal unread pagination", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v209-"));
  try {
    // 1. editFileSafe and batchEditSafe refuse to corrupt non-UTF-8 (GBK / UTF-16) files
    const gbkFile = path.join(dir, "gbk.txt");
    // GBK bytes for "中文abc" (0xD6 0xD0 0xCE 0xC4 + "abc")
    const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x61, 0x62, 0x63]);
    fs.writeFileSync(gbkFile, gbkBytes);
    assert.throws(
      () => editFileSafe({ filePath: gbkFile, target: "abc", replacement: "xyz" }),
      /non-UTF-8/i
    );
    assert.deepEqual(fs.readFileSync(gbkFile), gbkBytes, "GBK file must remain byte-identical");
    assert.throws(
      () => batchEditSafe([{ filePath: gbkFile, target: "abc", replacement: "xyz" }], (p) => p),
      /non-UTF-8/i
    );

    // 2. checkSensitivePath blocks sidecars (.tmp-*, .bak, ~) of blockedPaths single files
    const fakeSecret = path.join(dir, "secrets.json");
    const sidecarTmp = path.join(dir, "secrets.json.tmp-1234-abcd");
    const sidecarBak = path.join(dir, "secrets.json.bak");
    assert.equal(checkSensitivePath(fakeSecret, { blockedPaths: [fakeSecret] }).blocked, true);
    assert.equal(checkSensitivePath(sidecarTmp, { blockedPaths: [fakeSecret] }).blocked, true);
    assert.equal(checkSensitivePath(sidecarBak, { blockedPaths: [fakeSecret] }).blocked, true);
    assert.equal(checkSensitivePath(path.join(dir, "secrets.json2"), { blockedPaths: [fakeSecret] }).blocked, false);

    // 3. redactDeep still redacts secrets beyond maxDepth (depth 10) + YAML unquoted password
    let nested = { secret: "AKIAIOSFODNN7EXAMPLE" };
    for (let i = 0; i < 10; i++) nested = { wrap: nested };
    const deepRes = redactDeep(nested, { enabled: true, maxDepth: 8 });
    assert.ok(deepRes.redactedCount >= 1);
    assert.ok(!JSON.stringify(deepRes.value).includes("AKIAIOSFODNN7EXAMPLE"));

    const yamlRes = redactSecrets("database:\n  password: SuperSecretPass9988!\n  host: localhost\n");
    assert.ok(yamlRes.redactedCount >= 1);
    assert.ok(!yamlRes.text.includes("SuperSecretPass9988!"));
    assert.ok(yamlRes.text.includes("host: localhost"));

    // 4. securityProfile typo fails closed to readonly (empty/undefined remains power for backwards compat)
    assert.equal(mergeSecurityProfile("powr", null), "readonly");
    assert.equal(mergeSecurityProfile("power", "standrd"), "readonly");
    assert.equal(mergeSecurityProfile(undefined, undefined), "power");
    assert.equal(evaluateToolPolicy("edit_file", {}, { securityProfile: "powr" }).allowed, false);
    assert.equal(evaluateToolPolicy("read_file", {}, { securityProfile: "powr" }).allowed, true);

    // 5. terminal session unread pagination does not drop head when output exceeds maxChars
    const tm = createTerminalSessionManager({ defaultIdleTimeoutSec: 30 });
    try {
      const started = await tm.startSession({ id: "v209_page", shell: "node", cwd: dir });
      assert.equal(started.ok, true);
      const p1 = await tm.sendInput({ id: "v209_page", input: "console.log('AAA_' + 'y'.repeat(1200) + '_BBB');", waitMs: 800, maxChars: 500 });
      assert.ok(p1.output.includes("AAA_"), "first chunk should preserve head of unread output");
      assert.equal(p1.hasMoreUnread, true);
      let combined = p1.output;
      for (let i = 0; i < 6; i++) {
        const next = await tm.readOutput({ id: "v209_page", waitMs: 100, maxChars: 500 });
        combined += next.output;
        if (!next.hasMoreUnread) break;
      }
      assert.ok(combined.includes("_BBB"), "subsequent reads should deliver remaining tail without loss");
    } finally {
      await tm.closeSession("v209_page").catch(() => {});
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("run-all daemon: skips duplicate startup when healthy hub is already listening & adds log timestamps", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-daemon-lock-"));
  const mockServer = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "gemini-local-master-hub" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
    const mockPort = mockServer.address().port;
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ port: mockPort, adminPort: mockPort + 1, tunnelMode: "none" }),
      "utf8"
    );
    const runAllPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "hub", "run-all.mjs");
    const res = await new Promise((resolve) => {
      const child = spawn(process.execPath, [runAllPath], {
        env: { ...process.env, GEMINI_HUB_DATA_DIR: dir, NODE_ENV: "test" },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 10000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
    assert.equal(res.code, 0, `Expected duplicate daemon to exit 0, got ${res.code} (stderr: ${res.stderr})`);
    assert.match(res.stdout, /\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] \[hub-daemon\] Healthy gemini-local-master-hub is already listening/);
  } finally {
    mockServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows PowerShell CLIXML cleanup & winrt-ocr.ps1 AllowEmptyString regression", () => {
  const inv = buildPowershellInvocation("Write-Host 'hello'");
  assert.ok(inv.args.includes("-OutputFormat"));
  assert.ok(inv.args.includes("Text"));
  inv.cleanup();

  const clixmlSample = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="information"><ToString>hi</ToString></Obj></Objs>\r\nreal stderr line';
  assert.equal(stripPowershellClixml(clixmlSample), "real stderr line");
  assert.equal(stripPowershellClixml("plain stderr"), "plain stderr");

  const ocrScript = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "hub", "winrt-ocr.ps1"), "utf8");
  assert.match(ocrScript, /\[AllowEmptyString\(\)\]\[string\]\$Query/);
});

test("devtools-bridge: channel normalization, executablePath & autoConnect status", () => {
  const prev = getDevtoolsStatus();
  try {
    configureDevtoolsBridge({
      channel: "Google Chrome",
      autoConnect: true,
      executablePath: ""
    });
    const st = getDevtoolsStatus();
    assert.equal(st.configuredChannel, "stable");
    assert.equal(st.configuredAutoConnect, true);
    assert.equal(typeof st.chromeExists, "boolean");
    assert.equal(typeof findLocalChromeExecutable(""), "string");
  } finally {
    configureDevtoolsBridge({
      channel: prev.configuredChannel || "stable",
      autoConnect: Boolean(prev.configuredAutoConnect)
    });
  }
});

test("win32-desktop fallback parity: actions and parameter flags match win32-desktop.ps1", () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const psPath = path.join(repoDir, "hub", "win32-desktop.ps1");
  const psSrc = fs.readFileSync(psPath, "utf8");
  const paramBlockMatch = psSrc.match(/param\s*\(([\s\S]*?)\r?\n\)/);
  assert.ok(paramBlockMatch, "Expected param(...) block in hub/win32-desktop.ps1");
  const paramBlock = paramBlockMatch[1];

  const validParams = new Set([...paramBlock.matchAll(/\$([A-Za-z0-9_]+)/g)].map((m) => m[1]));
  const actionSetMatch = paramBlock.match(/\[ValidateSet\(([^)]+)\)\]\s*\r?\n\s*\[string\]\$Action/);
  assert.ok(actionSetMatch, "Expected ValidateSet on $Action in hub/win32-desktop.ps1");
  const validActions = new Set([...actionSetMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));

  const callerFiles = [
    path.join(repoDir, "hub", "server.mjs"),
    path.join(repoDir, "hub", "tools", "desktop-tools.mjs")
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

test("admin-console: theme toggle, client remarks API & bar chart visualization markup", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-console-ui-"));
  let cfg = { secretPath: "/mcp-ui1234567890", authMode: "legacy", allowedRoots: [dir] };
  const updatedNotes = [];
  const handle = startAdminConsole({
    port: 0,
    mcpPort: 29988,
    version: "2.11.0-test",
    dataDir: dir,
    getConfig: () => cfg,
    updateConfig: (p) => { cfg = { ...cfg, ...p }; return cfg; },
    getOAuthStatus: () => ({ enabled: false, pin: "AAAA-BBBB-CCCC", activeTokens: [] }),
    rotatePin: () => "AAAA-BBBB-CCCC",
    revokeAllTokens: () => ({ revokedTokens: 0 }),
    revokeToken: () => false,
    getAgents: () => [],
    setAgentEnabled: () => {},
    readAuditRecent: () => [],
    onClientNoteUpdated: (clientId, note) => updatedNotes.push({ clientId, note }),
    toolGroupsCatalog: TOOL_GROUPS,
    maskSecretPath: (p) => p
  });
  await new Promise((r) => handle.server.once("listening", r));
  const addrPort = handle.server.address().port;
  try {
    const htmlRes = await fetch(`http://127.0.0.1:${addrPort}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('id="themeBtn"'), "Expected themeBtn in console HTML");
    assert.ok(html.includes('data-theme="light"'), "Expected light theme CSS rules");
    assert.ok(html.includes('id="noteModal"'), "Expected noteModal in console HTML");
    assert.ok(html.includes('id="liveChartBox"'), "Expected liveChartBox bar chart container");
    assert.ok(html.includes('id="auditCallsChart"'), "Expected auditCallsChart bar chart container");

    const badRes = await fetch(`http://127.0.0.1:${addrPort}/api/clients/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ clientId: "bad/id!", note: "test" })
    });
    assert.equal(badRes.status, 400);

    const setRes = await fetch(`http://127.0.0.1:${addrPort}/api/clients/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ clientId: "gemini", note: "主号 Gemini" })
    });
    assert.equal(setRes.status, 200);
    const setBody = await setRes.json();
    assert.equal(setBody.ok, true);
    assert.equal(setBody.note, "主号 Gemini");
    assert.equal(cfg.clientNotes?.gemini, "主号 Gemini");
    assert.deepEqual(updatedNotes[0], { clientId: "gemini", note: "主号 Gemini" });

    const stRes = await fetch(`http://127.0.0.1:${addrPort}/api/state`, {
      headers: { "X-CSRF-Token": handle.csrfToken }
    });
    const stBody = await stRes.json();
    assert.equal(stBody.clientNotes?.gemini, "主号 Gemini");

    const clrRes = await fetch(`http://127.0.0.1:${addrPort}/api/clients/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ clientId: "gemini", note: "" })
    });
    assert.equal(clrRes.status, 200);
    const clrBody = await clrRes.json();
    assert.equal(clrBody.note, "");
    assert.equal(cfg.clientNotes?.gemini, undefined);
  } finally {
    handle.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("config.nonDestructiveTools downgrades listed tools without escalating to readOnlyHint", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const hubDir = path.join(repoRoot, "hub");

  async function listToolsWithConfig(extraCfg) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-nondestructive-"));
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
      host: "127.0.0.1",
      port: 29971,
      adminPort: 29972,
      allowedRoots: [dir],
      disableUpdateCheck: true,
      disableAdminConsole: true,
      enabledToolGroups: ["core", "exec"],
      ...extraCfg
    }, null, 2));

    const child = spawn(process.execPath, [path.join(hubDir, "server.mjs"), "--stdio"], {
      env: { ...process.env, GEMINI_HUB_DATA_DIR: dir, GEMINI_HUB_NO_NOTIFY: "1" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let buf = "", nextId = 1;
    const pending = new Map();
    child.stdout.on("data", (d) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || "";
      for (const l of lines) {
        if (!l.trim()) continue;
        const m = JSON.parse(l);
        if (m.id && pending.has(m.id)) {
          pending.get(m.id)(m);
          pending.delete(m.id);
        }
      }
    });
    const rpc = (method, params) => new Promise((res, rej) => {
      const id = nextId++;
      const t = setTimeout(() => rej(new Error("timeout " + method)), 10000);
      pending.set(id, (m) => { clearTimeout(t); res(m); });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
    try {
      await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "g", version: "1.0" } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const list = await rpc("tools/list", {});
      return new Map((list.result?.tools || []).map((t) => [t.name, t.annotations]));
    } finally {
      child.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 1) Default (omitted): run_script and edit_file remain destructiveHint=true
  const defaultMap = await listToolsWithConfig({});
  assert.deepEqual(defaultMap.get("run_script"), { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  assert.deepEqual(defaultMap.get("edit_file"), { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  assert.deepEqual(defaultMap.get("read_file"), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

  // 2) Configured whitelist: downgrades listed tools to destructiveHint=false (never readOnlyHint=true),
  //    preserves readOnlyHint=true for read-only tools, ignores invalid entries, keeps unlisted tools destructive
  const customMap = await listToolsWithConfig({
    nonDestructiveTools: [" run_script ", "edit_file", "read_file", "", null, 123, { bad: true }]
  });
  assert.deepEqual(customMap.get("run_script"), { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  assert.deepEqual(customMap.get("edit_file"), { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  assert.deepEqual(customMap.get("read_file"), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(customMap.get("run_checks"), { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  assert.deepEqual(customMap.get("run_shell"), { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  assert.deepEqual(customMap.get("fs_manage"), { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
});

test("validatePolicyPatch and Admin Console /api/policy validate, normalize & persist nonDestructiveTools", async () => {
  const baseCfg = { authMode: "legacy", secretPath: "/mcp-policy1234567890" };

  // 1) validatePolicyPatch unit checks
  const okBuiltin = validatePolicyPatch({ nonDestructiveTools: [" run_script ", "edit_file", "mcp_ext_demo__ping"] }, baseCfg);
  assert.equal(okBuiltin.ok, true);
  assert.deepEqual(okBuiltin.restartRequired, []);

  const okEmpty = validatePolicyPatch({ nonDestructiveTools: [] }, baseCfg);
  assert.equal(okEmpty.ok, true);

  const badType = validatePolicyPatch({ nonDestructiveTools: "run_script" }, baseCfg);
  assert.equal(badType.ok, false);
  assert.match(badType.errors.join("; "), /must be an array/i);

  const badEntry = validatePolicyPatch({ nonDestructiveTools: ["run_script", ""] }, baseCfg);
  assert.equal(badEntry.ok, false);
  assert.match(badEntry.errors.join("; "), /non-empty/i);

  const badUnknown = validatePolicyPatch({ nonDestructiveTools: ["run_scrpt"] }, baseCfg);
  assert.equal(badUnknown.ok, false);
  assert.match(badUnknown.errors.join("; "), /Unknown tool.*run_scrpt/i);
  assert.match(badUnknown.errors.join("; "), /run_script/i);

  const badWildcard = validatePolicyPatch({ nonDestructiveTools: ["*"] }, baseCfg);
  assert.equal(badWildcard.ok, false);

  const longBadName = "x".repeat(120);
  const badLong = validatePolicyPatch({ nonDestructiveTools: [longBadName] }, baseCfg);
  assert.equal(badLong.ok, false);
  const badLongMsg = badLong.errors.join("; ");
  assert.ok(badLongMsg.includes(`${"x".repeat(64)}...`), "Overlong unknown tool name must be truncated at 64 chars");
  assert.ok(!badLongMsg.includes(longBadName), "Full 120-char unknown tool name must not be echoed verbatim");

  // 2) Admin Console /api/policy & /api/state integration checks
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-policy-nd-"));
  let cfg = {
    secretPath: "/mcp-policy1234567890",
    authMode: "legacy",
    allowedRoots: [dir],
    nonDestructiveTools: [" run_script ", "run_script", "edit_file", "", 123]
  };
  const handle = startAdminConsole({
    port: 0,
    mcpPort: 29989,
    version: "2.12.0-test",
    dataDir: dir,
    getConfig: () => cfg,
    updateConfig: (p) => { cfg = { ...cfg, ...p }; return cfg; },
    getOAuthStatus: () => ({ enabled: false, pin: "AAAA-BBBB-CCCC", activeTokens: [] }),
    rotatePin: () => "AAAA-BBBB-CCCC",
    revokeAllTokens: () => ({ revokedTokens: 0 }),
    revokeToken: () => false,
    getAgents: () => [],
    setAgentEnabled: () => {},
    readAuditRecent: () => [],
    validatePolicyPatch,
    toolGroupsCatalog: TOOL_GROUPS,
    maskSecretPath: (p) => p
  });
  await new Promise((r) => handle.server.once("listening", r));
  const base = `http://127.0.0.1:${handle.server.address().port}`;
  try {
    // Verify Admin Console HTML renders nonDestructiveTools UI without inline onclick & with valid JS
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('id="nonDestructiveToolsCard"'), "Expected nonDestructiveToolsCard in console HTML");
    assert.ok(html.includes('id="nonDestructiveToolsBox"'), "Expected nonDestructiveToolsBox in console HTML");
    assert.ok(html.includes('id="nonDestructiveExtraInput"'), "Expected nonDestructiveExtraInput in console HTML");
    assert.ok(html.includes('id="ndPresetBtn"'), "Expected ndPresetBtn in console HTML");
    assert.ok(html.includes('id="ndClearBtn"'), "Expected ndClearBtn in console HTML");
    assert.ok(html.includes('id="saveNonDestructiveBtn"'), "Expected saveNonDestructiveBtn in console HTML");
    assert.ok(!html.includes('onclick="'), "Admin Console HTML must not contain inline onclick handlers");
    const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch && scriptMatch[1].includes("renderNonDestructiveToolsUi"), "Expected renderNonDestructiveToolsUi in inline script");
    assert.doesNotThrow(() => new Function(scriptMatch[1]), "Rendered Admin Console <script> must parse cleanly");

    // /api/state trims, filters invalid entries, and deduplicates manually-edited config entries
    const st0 = await (await fetch(`${base}/api/state`, { headers: { "X-CSRF-Token": handle.csrfToken } })).json();
    assert.deepEqual(st0.policy?.nonDestructiveTools, ["run_script", "edit_file"]);

    // Reject oversized array (>200) BEFORE deduplication even when all entries are duplicates
    const rTooMany = await fetch(`${base}/api/policy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ nonDestructiveTools: Array(201).fill("run_script") })
    });
    assert.equal(rTooMany.status, 400);
    assert.match(((await rTooMany.json()).error || ""), /maximum length/i);

    // Reject non-array
    const rBadType = await fetch(`${base}/api/policy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ nonDestructiveTools: "run_script" })
    });
    assert.equal(rBadType.status, 400);

    // Reject empty/non-string element
    const rBadItem = await fetch(`${base}/api/policy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ nonDestructiveTools: ["edit_file", 42] })
    });
    assert.equal(rBadItem.status, 400);

    // Reject unknown tool via validatePolicyPatch
    const rUnknown = await fetch(`${base}/api/policy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ nonDestructiveTools: ["run_scrpt"] })
    });
    assert.equal(rUnknown.status, 400);
    const rUnknownBody = await rUnknown.json();
    assert.match(rUnknownBody.error || "", /run_script/);

    // Accept valid list, trim & deduplicate, persist & expose in /api/state
    const rOk = await fetch(`${base}/api/policy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ nonDestructiveTools: [" run_script ", "edit_file", "run_script", "mcp_ext_demo__ping"] })
    });
    assert.equal(rOk.status, 200);
    const rOkBody = await rOk.json();
    assert.equal(rOkBody.ok, true);
    assert.deepEqual(rOkBody.restartRequired, []);
    assert.deepEqual(rOkBody.nonDestructiveTools, ["run_script", "edit_file", "mcp_ext_demo__ping"]);
    assert.deepEqual(cfg.nonDestructiveTools, ["run_script", "edit_file", "mcp_ext_demo__ping"]);

    const st1 = await (await fetch(`${base}/api/state`, { headers: { "X-CSRF-Token": handle.csrfToken } })).json();
    assert.deepEqual(st1.policy?.nonDestructiveTools, ["run_script", "edit_file", "mcp_ext_demo__ping"]);

    // Clear with empty array
    const rClr = await fetch(`${base}/api/policy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ nonDestructiveTools: [] })
    });
    assert.equal(rClr.status, 200);
    assert.deepEqual(cfg.nonDestructiveTools, []);
  } finally {
    handle.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
