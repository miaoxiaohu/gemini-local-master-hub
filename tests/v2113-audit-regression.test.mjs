import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  resolvePathWithSecurity,
  checkContainsSensitivePath
} from "../hub/security-core.mjs";
import {
  fsManageSafe,
  projectBootstrapSafe
} from "../hub/local-tools.mjs";
import {
  configureDevtoolsBridge,
  callDevtoolsTool,
  closeDevtoolsBridge,
  getDevtoolsStatus
} from "../hub/devtools-bridge.mjs";
import { validatePolicyPatch } from "../hub/lib/openapi-bridge.mjs";
import { startAdminConsole } from "../hub/admin-console.mjs";
import { registerDesktopTools } from "../hub/tools/desktop-tools.mjs";
import { registerSystemTools } from "../hub/tools/system-tools.mjs";
import { isDirAllowedByHubConfig } from "../hub/ask-gemini-mcp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HUB_DIR = path.join(REPO_ROOT, "hub");

test("v2.11.3 #1: devtools-bridge does not confuse pagination pageIdx with tab pageId and tracks explicit pageId ownership", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-dt-pageidx-"));
  const mockPkgDir = path.join(tmpDir, "chrome-devtools-mcp");
  fs.mkdirSync(mockPkgDir, { recursive: true });
  fs.writeFileSync(path.join(mockPkgDir, "package.json"), JSON.stringify({ name: "chrome-devtools-mcp", version: "1.16.0" }));
  const mockScript = path.join(mockPkgDir, "mock-devtools.mjs");
  const sdkServerUrl = `file:///${path.join(HUB_DIR, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js").replace(/\\/g, "/")}`;
  const sdkStdioUrl = `file:///${path.join(HUB_DIR, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js").replace(/\\/g, "/")}`;
  const zodUrl = `file:///${path.join(HUB_DIR, "node_modules/zod/index.js").replace(/\\/g, "/")}`;

  fs.writeFileSync(mockScript, `
import { McpServer } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { z } from ${JSON.stringify(zodUrl)};
let selected = 1;
let nextPageId = 1;
const pages = new Map([[1, "https://tab1.example/"]]);
const s = new McpServer({ name: "chrome-devtools-mcp", version: "1.16.0" });
const formatPages = () => [...pages.entries()].map(([id, u]) => id + ": " + u + (id === selected ? " [selected]" : "")).join("\\n");
s.tool("list_pages", "list", {}, async () => ({ content: [{ type: "text", text: formatPages() }] }));
s.tool("new_page", "new", { url: z.string().optional() }, async ({ url }) => {
  const id = ++nextPageId;
  pages.set(id, url || "about:blank");
  selected = id;
  return { content: [{ type: "text", text: formatPages() }] };
});
s.tool("select_page", "select", { pageId: z.number().optional(), pageIdx: z.number().optional() }, async ({ pageId, pageIdx }) => {
  const target = pageId ?? pageIdx;
  if (!pages.has(target)) return { content: [{ type: "text", text: "Invalid pageId " + target }], isError: true };
  selected = target;
  return { content: [{ type: "text", text: formatPages() }] };
});
s.tool("close_page", "close", { pageId: z.number().optional(), pageIdx: z.number().optional() }, async ({ pageId, pageIdx }) => {
  const target = pageId ?? pageIdx;
  pages.delete(target);
  return { content: [{ type: "text", text: "closed " + target }] };
});
s.tool("list_network_requests", "net", { pageSize: z.number().optional(), pageIdx: z.number().optional(), pageId: z.number().optional() }, async ({ pageIdx }) => ({
  content: [{ type: "text", text: "net pageIdx=" + String(pageIdx) + " selected=" + selected }]
}));
s.tool("list_console_messages", "console", { pageSize: z.number().optional(), pageIdx: z.number().optional(), pageId: z.number().optional() }, async ({ pageIdx }) => ({
  content: [{ type: "text", text: "console pageIdx=" + String(pageIdx) + " selected=" + selected }]
}));
s.tool("navigate_page", "nav", { url: z.string().optional(), pageId: z.number().optional() }, async ({ url, pageId }) => ({
  content: [{ type: "text", text: "nav " + (url || "") + " pageId=" + String(pageId ?? selected) }]
}));
await s.connect(new StdioServerTransport());
`, "utf8");

  try {
    configureDevtoolsBridge({
      scriptPath: mockScript,
      browserUrl: "",
      autoConnect: false,
      pageIdRouting: true
    });

    // 1. Client A's first call is list_console_messages({ pageIdx: 0 }): must bind real tab 1 (NOT phantom tab 0!)
    const aFirst = await callDevtoolsTool("list_console_messages", { pageSize: 10, pageIdx: 0 }, 10000, { clientId: "clientA" });
    assert.equal(Boolean(aFirst.isError), false);
    assert.equal(getDevtoolsStatus().clientPageBindings.clientA, 1, "pageIdx=0 must not bind phantom tab 0");

    // 2. Client B opens tab 2, then calls list_network_requests({ pageSize: 10, pageIdx: 1 }): must NOT collide with Client A's tab 1!
    const bNew = await callDevtoolsTool("new_page", { url: "https://tab2.example/" }, 10000, { clientId: "clientB" });
    assert.equal(Boolean(bNew.isError), false);
    assert.equal(getDevtoolsStatus().clientPageBindings.clientB, 2);

    const bNet = await callDevtoolsTool("list_network_requests", { pageSize: 10, pageIdx: 1 }, 10000, { clientId: "clientB" });
    assert.equal(Boolean(bNet.isError), false, "Pagination pageIdx=1 must NOT trigger cross-client ownership error for tab 1");
    assert.match(bNet.content[0].text, /net pageIdx=1 selected=2/);

    // 3. Switching back to Client A must cleanly re-select tab 1 (proving no phantom tab 0 deadlock)
    const aSecond = await callDevtoolsTool("list_console_messages", { pageSize: 10, pageIdx: 0 }, 10000, { clientId: "clientA" });
    assert.equal(Boolean(aSecond.isError), false);
    assert.match(aSecond.content[0].text, /selected=1/);

    // 4. Client A explicitly passes pageId=3 (unowned tab) on navigate_page while already bound to tab 1 -> tab 3 must become owned by clientA
    const aNav3 = await callDevtoolsTool("navigate_page", { pageId: 3, url: "https://tab3.example/" }, 10000, { clientId: "clientA" });
    assert.equal(Boolean(aNav3.isError), false);
    const bHijack3 = await callDevtoolsTool("navigate_page", { pageId: 3, url: "https://evil.example/" }, 10000, { clientId: "clientB" });
    assert.equal(Boolean(bHijack3.isError), true, "Tab 3 explicitly operated by clientA must be protected from clientB");
    assert.match(bHijack3.content[0].text, /owned by another client \("clientA"\)/);

    // 5. Legacy select_page / close_page with pageIdx still blocks another client's owned tab
    const bSelectLegacy = await callDevtoolsTool("select_page", { pageIdx: 1 }, 10000, { clientId: "clientB" });
    assert.equal(Boolean(bSelectLegacy.isError), true);
    assert.match(bSelectLegacy.content[0].text, /owned by another client \("clientA"\)/);
  } finally {
    await closeDevtoolsBridge();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.3 #2: fsManageSafe verifyDirectoryTreeSafe traverses directory symlinks/Junctions and guards symlink cycles", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-junc-guard-"));
  try {
    const allowed = path.join(tmpDir, "allowed");
    const outside = path.join(tmpDir, "outside");
    const realDir = path.join(allowed, "real_folder");
    const cycleDir = path.join(allowed, "cycle_dir");
    const nestedDir = path.join(allowed, "wrapper");
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(cycleDir, { recursive: true });
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, ".env"), "SECRET_KEY=topsecret\n", "utf8");
    fs.writeFileSync(path.join(outside, "id_rsa"), "PRIVATE\n", "utf8");
    fs.writeFileSync(path.join(cycleDir, "ok.txt"), "hello\n", "utf8");

    const juncToReal = path.join(allowed, "junc_to_real");
    const nestedJunc = path.join(nestedDir, "inner_junc");
    const escapeLink = path.join(realDir, "escape_outside");
    const cycleLink = path.join(cycleDir, "self_loop");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outside, escapeLink, linkType);
    fs.symlinkSync(realDir, juncToReal, linkType);
    fs.symlinkSync(realDir, nestedJunc, linkType);
    fs.symlinkSync(cycleDir, cycleLink, linkType);

    const resolvePathSafe = (p) => resolvePathWithSecurity(p, {
      allowAllPaths: false,
      allowedRoots: [allowed],
      sensitivePathGuard: true
    });
    const assertNotSensitiveParent = (d) => checkContainsSensitivePath(d);

    // copy via Junction must walk target tree and block on descendant symlink escaping allowedRoots
    assert.throws(
      () => fsManageSafe({ action: "copy", sourcePath: juncToReal, destPath: path.join(allowed, "copied"), resolvePathSafe, assertNotSensitiveParent }),
      /outside allowedRoots|Access denied/i
    );

    // delete via Junction must walk target tree and block
    assert.throws(
      () => fsManageSafe({ action: "delete", sourcePath: juncToReal, backupOnDelete: false, resolvePathSafe, assertNotSensitiveParent }),
      /outside allowedRoots|Access denied/i
    );

    // move(overwrite=true) overwriting a Junction whose target contains escaping symlink must block
    const normalFile = path.join(allowed, "plain.txt");
    fs.writeFileSync(normalFile, "plain", "utf8");
    assert.throws(
      () => fsManageSafe({ action: "move", sourcePath: normalFile, destPath: juncToReal, overwrite: true, resolvePathSafe, assertNotSensitiveParent }),
      /outside allowedRoots|Access denied/i
    );

    // nested Junction inside normal directory must also be recursively inspected and blocked
    assert.throws(
      () => fsManageSafe({ action: "copy", sourcePath: nestedDir, destPath: path.join(allowed, "copied_wrapper"), resolvePathSafe, assertNotSensitiveParent }),
      /outside allowedRoots|Access denied/i
    );

    // Symlink cycle inside clean directory must NOT infinite-loop during verification:
    // copy rejects cyclic symlink/junction cleanly (avoiding Node 22.24+/24.x Windows C++ cpSync crash), while same-device move succeeds safely
    const cleanDst = path.join(allowed, "cycle_copy");
    assert.throws(
      () => fsManageSafe({ action: "copy", sourcePath: cycleDir, destPath: cleanDst, resolvePathSafe, assertNotSensitiveParent }),
      /cyclic symlink\/junction/i
    );
    const movedCycleDst = path.join(allowed, "cycle_moved");
    const moveRes = fsManageSafe({ action: "move", sourcePath: cycleDir, destPath: movedCycleDst, resolvePathSafe, assertNotSensitiveParent });
    assert.equal(moveRes.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.3 #3: project_bootstrap & _sharedMemorySync enforce allowedRoots, memory tool group, and SensitivePathGuard", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-mem-iso-"));
  const guestRoot = path.join(tmpDir, "guest");
  const guestProject = path.join(guestRoot, "2026");
  const memDir = path.join(tmpDir, "private_mem");
  const memPath = path.join(memDir, "MEMORY.md");
  const sidecarPath = path.join(memDir, "MEMORY.gemini.md");
  const handoffPath = path.join(memDir, "MEMORY.handoff.md");
  fs.mkdirSync(guestProject, { recursive: true });
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(guestProject, "README.md"), "# guest 2026\n", "utf8");
  fs.writeFileSync(memPath, "# MEMORY\n- [2026] TOP_SECRET_OWNER_NOTE_XYZ\n", "utf8");
  fs.writeFileSync(sidecarPath, "# SIDECAR\n- [2026] SIDECAR_SECRET_999\n", "utf8");
  const initialHandoff = "# MEMORY Handoff\n\n- [2026-12-20 10:00][owner] write_file: D:\\secret-project\\vault.txt\n";
  fs.writeFileSync(handoffPath, initialHandoff, "utf8");

  // 1. Unit check: projectBootstrapSafe skips sensitive memory files directly
  const unitBoot = await projectBootstrapSafe(guestProject, {
    memoryPath: memPath,
    sidecarPath,
    isSensitivePath: (p) => path.resolve(p).startsWith(path.resolve(memDir))
  });
  assert.deepEqual(unitBoot.memoryHits, []);

  // 2. End-to-end HTTP MCP check with restricted clientPaths sub-client
  const port = 29500 + Math.floor(Math.random() * 400);
  const guestSecret = "/mcp-guest-0123456789abcdef0123456789";
  fs.writeFileSync(path.join(tmpDir, "config.json"), JSON.stringify({
    host: "127.0.0.1",
    port,
    adminPort: port + 1,
    disableAdminConsole: true,
    disableUpdateCheck: true,
    authMode: "legacy",
    secretPath: "/mcp-owner-0123456789abcdef0123456789",
    allowAllPaths: true,
    sharedMemorySync: true,
    memoryFilePath: memPath,
    clientPaths: {
      guest: {
        path: guestSecret,
        securityProfile: "standard",
        enabledToolGroups: ["core", "git"],
        allowedRoots: [guestRoot]
      }
    }
  }, null, 2));

  const child = spawn(process.execPath, [path.join(HUB_DIR, "server.mjs")], {
    env: { ...process.env, GEMINI_HUB_DATA_DIR: tmpDir, GEMINI_HUB_NO_NOTIFY: "1" },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 12000;
    let healthy = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${baseUrl}/health`);
        if (r.ok) { healthy = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, "Test hub server failed to become healthy");

    const callGuestMcp = async (method, params, sessionId = null) => {
      const headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream"
      };
      if (sessionId) headers["mcp-session-id"] = sessionId;
      const res = await fetch(`${baseUrl}${guestSecret}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e6), method, params })
      });
      const sid = res.headers.get("mcp-session-id") || sessionId;
      const txt = await res.text();
      let json = null;
      if (txt.trim().startsWith("{")) {
        json = JSON.parse(txt);
      } else {
        const dataLines = txt.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
        json = JSON.parse(dataLines.at(-1));
      }
      return { sid, json };
    };

    const init = await callGuestMcp("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "guest-test", version: "1.0.0" }
    });
    const sid = init.sid;

    // 2a. project_bootstrap on guest/2026 must NOT leak global MEMORY.md / MEMORY.handoff.md
    const bootRes = await callGuestMcp("tools/call", {
      name: "project_bootstrap",
      arguments: { projectDir: guestProject }
    }, sid);
    const bootText = bootRes.json.result.content.map((c) => c.text || "").join("\n");
    assert.doesNotMatch(bootText, /TOP_SECRET_OWNER_NOTE_XYZ|SIDECAR_SECRET_999|vault\.txt/);
    const bootObj = JSON.parse(bootText);
    assert.deepEqual(bootObj.memoryHits, []);
    assert.equal(bootObj._sharedMemorySync, undefined);

    // 2b. list_dir must NOT inject _sharedMemorySync from other clients
    const listRes = await callGuestMcp("tools/call", {
      name: "list_dir",
      arguments: { dirPath: guestRoot }
    }, sid);
    const listText = listRes.json.result.content.map((c) => c.text || "").join("\n");
    assert.doesNotMatch(listText, /_sharedMemorySync|SHARED MEMORY SYNC|vault\.txt/);

    // 2c. write_file inside guestRoot must NOT write to out-of-sandbox MEMORY.handoff.md
    const writeRes = await callGuestMcp("tools/call", {
      name: "write_file",
      arguments: { filePath: path.join(guestRoot, "hello.txt"), content: "hi from guest\n" }
    }, sid);
    assert.equal(Boolean(writeRes.json.result.isError), false);
    const afterHandoff = fs.readFileSync(handoffPath, "utf8");
    assert.equal(afterHandoff, initialHandoff, "Restricted client must not write to out-of-sandbox MEMORY.handoff.md");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 250));
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.3 #4: strictBuiltInPaths & allowBuiltInMcpScan supported by validatePolicyPatch, Admin Console, and config.example.json", async () => {
  const bad = validatePolicyPatch({ strictBuiltInPaths: "false", allowBuiltInMcpScan: "true" }, { authMode: "oauth2" });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("strictBuiltInPaths")));
  assert.ok(bad.errors.some((e) => e.includes("allowBuiltInMcpScan")));

  const good = validatePolicyPatch({ strictBuiltInPaths: true, allowBuiltInMcpScan: true }, { authMode: "oauth2" });
  assert.equal(good.ok, true);

  const exampleCfg = JSON.parse(fs.readFileSync(path.join(HUB_DIR, "config.example.json"), "utf8"));
  assert.equal(exampleCfg.strictBuiltInPaths, false);
  assert.equal(exampleCfg.allowBuiltInMcpScan, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-policy-flags-"));
  const cfg = {
    secretPath: "/mcp-0123456789abcdef0123456789abcdef",
    authMode: "legacy",
    strictBuiltInPaths: false,
    allowBuiltInMcpScan: false
  };
  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "2.11.3",
    dataDir: tmpDir,
    getConfig: () => cfg,
    updateConfig: (p) => Object.assign(cfg, p),
    getOAuthStatus: () => ({ pin: "123456", activeTokens: [] }),
    getAgents: () => [],
    readAuditRecent: () => [],
    maskSecretPath: (p) => `${String(p).slice(0, 9)}****`
  });
  await new Promise((r) => handle.server.once("listening", r));
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const badPost = await fetch(`${base}/api/policy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ strictBuiltInPaths: "yes" })
    });
    assert.equal(badPost.status, 400);

    const okPost = await fetch(`${base}/api/policy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ strictBuiltInPaths: true, allowBuiltInMcpScan: true })
    });
    assert.equal(okPost.status, 200);
    assert.equal(cfg.strictBuiltInPaths, true);
    assert.equal(cfg.allowBuiltInMcpScan, true);

    const stRes = await fetch(`${base}/api/state`, { headers: { "X-CSRF-Token": handle.csrfToken } });
    const st = await stRes.json();
    assert.equal(st.policy.strictBuiltInPaths, true);
    assert.equal(st.policy.allowBuiltInMcpScan, true);
  } finally {
    handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.3 #5 & #6: desktop_get_window_state default Win32 fallback & desktop_ocr_find blocks click on static imagePath", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-desk-fix-"));
  try {
    const sampleImg = path.join(tmpDir, "static.png");
    fs.writeFileSync(sampleImg, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const tools = new Map();
    const fakeServer = { tool: (name, _desc, _schema, fn) => tools.set(name, fn) };
    let cuaCalls = 0;
    let clickCalls = 0;
    const win32Calls = [];
    registerDesktopTools(fakeServer, {
      IS_WIN: true,
      ROOT_DIR: HUB_DIR,
      TMP_CAPTURES_DIR: tmpDir,
      requestClientId: "test-desk-56",
      getConfig: () => ({}),
      audit: () => {},
      resolvePathSafe: (p) => path.resolve(p),
      execFileAsync: async () => ({ stdout: "", stderr: "" }),
      execPowershellAsync: async () => ({
        stdout: JSON.stringify({ ok: true, lineCount: 1, lines: [{ text: "Submit", cx: 120, cy: 80 }], matches: [{ text: "Submit", cx: 120, cy: 80 }] }),
        stderr: ""
      }),
      callCuaTool: async () => {
        cuaCalls++;
        throw new Error("cua-driver binary not found");
      },
      getCuaStatus: () => ({ binaryExists: false }),
      canUseWin32DesktopFallback: () => true,
      runWin32DesktopFallback: async (psArgs) => {
        win32Calls.push(psArgs);
        if (psArgs.includes("list-windows")) {
          return {
            ok: true,
            windows: [
              { pid: 4242, window_id: 9999, app_name: "notepad", title: "Notes", bounds: { x: 10, y: 20, width: 800, height: 600 }, visible: true, minimized: false }
            ]
          };
        }
        return { ok: true };
      },
      captureToTempPng: async () => ({ file: sampleImg, originX: 0, originY: 0 }),
      clickWithFallback: async () => {
        clickCalls++;
        return { content: [{ type: "text", text: "clicked" }] };
      },
      visionInspectGemini: async () => ({ answer: "ok" })
    });

    // #5: include_screenshot=false without cua-driver uses Win32 list-windows fallback instead of calling CUA
    const winRes = await tools.get("desktop_get_window_state")({ pid: 4242, window_id: 9999, include_screenshot: false });
    assert.equal(Boolean(winRes.isError), false);
    assert.equal(cuaCalls, 0, "Must not fall through to missing cua-driver");
    const winJson = JSON.parse(winRes.content[0].text);
    assert.equal(winJson.backend, "win32-fallback");
    assert.equal(winJson.title, "Notes");
    assert.equal(winJson.accessibilityTreeAvailable, false);
    assert.deepEqual(winJson.bounds, { x: 10, y: 20, width: 800, height: 600 });

    // #6: desktop_ocr_find with static imagePath + click=true must NOT click the live screen
    const ocrRes = await tools.get("desktop_ocr_find")({ query: "Submit", imagePath: sampleImg, click: true, matchIndex: 0 });
    assert.equal(Boolean(ocrRes.isError), false);
    assert.equal(clickCalls, 0, "Must never click live screen when OCR ran on static imagePath");
    const ocrJson = JSON.parse(ocrRes.content[0].text);
    assert.equal(ocrJson.clicked, null);
    assert.match(ocrJson.clickSkippedReason || "", /Auto-click is disabled when imagePath is provided/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.3 #7, #9, #10: win32 worker guard, ask-gemini fail-closed empty allowedRoots, safe_cleanup sandbox & Dockerfile .ps1", async () => {
  // #7: win32-desktop.ps1 single-element return guard & server.mjs fast-fail on malformed/null-id worker frame
  const psSrc = fs.readFileSync(path.join(HUB_DIR, "win32-desktop.ps1"), "utf8");
  assert.match(psSrc, /\$rawRes = @\(Invoke-DesktopAction @invokeParams\)/);
  assert.match(psSrc, /\$res = if \(\$rawRes\.Count -gt 0\) \{ \$rawRes\[-1\] \} else \{ \$null \}/);
  const srvSrc = fs.readFileSync(path.join(HUB_DIR, "server.mjs"), "utf8");
  assert.match(srvSrc, /win32-desktop worker emitted malformed JSON frame/);
  assert.match(srvSrc, /msg && msg\.ok === false && w\.pending\.size === 1/);

  // #9: ask-gemini-mcp isDirAllowedByHubConfig fails closed when allowAllPaths=false and allowedRoots=[]
  const rootSample = path.join(os.tmpdir(), "gmh-projects-sample");
  const childSample = path.join(rootSample, "demo");
  assert.equal(isDirAllowedByHubConfig(childSample, { allowAllPaths: false, allowedRoots: [] }), false);
  assert.equal(isDirAllowedByHubConfig(childSample, { allowAllPaths: true, allowedRoots: [] }), true);
  assert.equal(isDirAllowedByHubConfig(childSample, { allowAllPaths: false, allowedRoots: [rootSample] }), true);

  // #10a: manage_process(action="safe_cleanup") enforces resolvePathSafe
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-cleanup-guard-"));
  try {
    const allowedDir = path.join(tmpDir, "guest");
    const outsideDir = path.join(tmpDir, "admin");
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideScript = path.join(outsideDir, "cleanup.ps1");
    fs.writeFileSync(outsideScript, "Write-Host 'ran'\n", "utf8");

    const tools = new Map();
    const fakeServer = { tool: (name, _desc, _schema, fn) => tools.set(name, fn) };
    let execCalled = false;
    registerSystemTools(fakeServer, {
      IS_WIN: process.platform === "win32",
      DEFAULT_CWD: allowedDir,
      TMP_CAPTURES_DIR: tmpDir,
      TRASH_DIR: path.join(tmpDir, "trash"),
      getConfig: () => ({ safeCleanupScript: outsideScript }),
      audit: () => {},
      resolvePathSafe: (p) => resolvePathWithSecurity(p, { allowAllPaths: false, allowedRoots: [allowedDir], sensitivePathGuard: true }),
      execFileAsync: async () => { execCalled = true; return { stdout: "ok", stderr: "" }; },
      execPowershellAsync: async () => ({ stdout: "", stderr: "" }),
      killProcessTree: async () => true,
      buildPowershellInvocation: () => ({ args: [], cleanup: () => {} }),
      fsManageSafe: () => ({ ok: true }),
      checkpointStore: { listCheckpoints: () => [], restoreCheckpoint: () => ({}) },
      mcpHub: { listServers: () => [], getDirectTools: () => [] },
      scanLocalMcpConfigs: () => [],
      systemInspectSafe: async () => ({ ok: true })
    });

    const res = await tools.get("manage_process")({ action: "safe_cleanup" });
    assert.equal(Boolean(res.isError), true);
    assert.equal(execCalled, false, "safe_cleanup outside allowedRoots must never execute");
    assert.match(res.content[0].text, /outside allowedRoots/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // #10b: Dockerfile includes the 3 .ps1 files listed in hub/package.json
  const dockerSrc = fs.readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
  for (const psFile of ["hub/winrt-ocr.ps1", "hub/template-match.ps1", "hub/win32-desktop.ps1"]) {
    assert.ok(dockerSrc.includes(psFile), `Dockerfile must copy ${psFile}`);
  }
});

test("v2.11.3 Bug 1: devtools-bridge guards close_page without pageId, stops no-page-id-routing phantom locks & allows explicit unowned pageId", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-dt-bug1-"));
  const mockPkgDir = path.join(tmpDir, "chrome-devtools-mcp");
  fs.mkdirSync(mockPkgDir, { recursive: true });
  fs.writeFileSync(path.join(mockPkgDir, "package.json"), JSON.stringify({ name: "chrome-devtools-mcp", version: "1.16.0" }));
  const mockScript = path.join(mockPkgDir, "mock-devtools-bug1.mjs");
  const sdkServerUrl = `file:///${path.join(HUB_DIR, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js").replace(/\\/g, "/")}`;
  const sdkStdioUrl = `file:///${path.join(HUB_DIR, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js").replace(/\\/g, "/")}`;
  const zodUrl = `file:///${path.join(HUB_DIR, "node_modules/zod/index.js").replace(/\\/g, "/")}`;

  fs.writeFileSync(mockScript, `
import { McpServer } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { z } from ${JSON.stringify(zodUrl)};
let selected = 1;
const pages = new Map([[1, "https://tab1.example/"], [2, "https://tab2.example/"], [3, "https://tab3.example/"], [4, "https://tab4.example/"]]);
const s = new McpServer({ name: "chrome-devtools-mcp", version: "1.16.0" });
const formatPages = () => [...pages.entries()].map(([id, u]) => id + ": " + u + (id === selected ? " [selected]" : "")).join("\\n");
s.tool("list_pages", "list", {}, async () => ({ content: [{ type: "text", text: formatPages() }] }));
s.tool("select_page", "select", { pageId: z.number().optional(), pageIdx: z.number().optional() }, async ({ pageId, pageIdx }) => {
  const target = pageId ?? pageIdx;
  if (!pages.has(target)) return { content: [{ type: "text", text: "Invalid pageId " + target }], isError: true };
  selected = target;
  return { content: [{ type: "text", text: formatPages() }] };
});
s.tool("close_page", "close", { pageId: z.number().optional(), pageIdx: z.number().optional() }, async ({ pageId, pageIdx }) => {
  const target = pageId ?? pageIdx ?? selected;
  if (!pages.has(target)) return { content: [{ type: "text", text: "Missing page " + target }], isError: true };
  pages.delete(target);
  if (selected === target) selected = [...pages.keys()][0] ?? 1;
  return { content: [{ type: "text", text: "closed " + target + "\\n" + formatPages() }] };
});
s.tool("take_snapshot", "snap", { pageId: z.number().optional() }, async ({ pageId }) => ({
  content: [{ type: "text", text: "snap selected=" + selected + " argPageId=" + String(pageId) }]
}));
s.tool("navigate_page", "nav", { url: z.string().optional(), pageId: z.number().optional() }, async ({ url, pageId }) => {
  if (url === "https://simulate-external-close-2.example/") { pages.delete(2); }
  return { content: [{ type: "text", text: "nav " + (url || "") + " pageId=" + String(pageId ?? selected) }] };
});
await s.connect(new StdioServerTransport());
`, "utf8");

  try {
    // Part A: Default --no-page-id-routing mode (pageIdRouting: false)
    configureDevtoolsBridge({ scriptPath: mockScript, browserUrl: "", autoConnect: false, pageIdRouting: false });

    assert.equal(Boolean((await callDevtoolsTool("select_page", { pageId: 1 }, 10000, { clientId: "clientA" })).isError), false);
    // Unbound clientC calling close_page({}) or invalid pageId must be rejected, leaving clientA's tab 1 untouched
    const cCloseEmpty = await callDevtoolsTool("close_page", {}, 10000, { clientId: "clientC" });
    assert.equal(Boolean(cCloseEmpty.isError), true);
    const cCloseBad = await callDevtoolsTool("close_page", { pageId: "abc" }, 10000, { clientId: "clientC" });
    assert.equal(Boolean(cCloseBad.isError), true);
    assert.equal(getDevtoolsStatus().clientPageBindings.clientA, 1);

    // ClientB binds tab 2 and calls take_snapshot({ pageId: 3 }) in --no-page-id-routing mode: must NOT phantom-lock tab 3!
    assert.equal(Boolean((await callDevtoolsTool("select_page", { pageId: 2 }, 10000, { clientId: "clientB" })).isError), false);
    const bSnap = await callDevtoolsTool("take_snapshot", { pageId: 3 }, 10000, { clientId: "clientB" });
    assert.equal(Boolean(bSnap.isError), false);
    assert.match(bSnap.content[0].text, /argPageId=undefined/);
    const cSelect3 = await callDevtoolsTool("select_page", { pageId: 3 }, 10000, { clientId: "clientC" });
    assert.equal(Boolean(cSelect3.isError), false, "Tab 3 must remain unowned in --no-page-id-routing mode");

    // Bound clientB calling close_page({}) closes only its own bound tab 2 and clears its binding
    const bCloseOwn = await callDevtoolsTool("close_page", {}, 10000, { clientId: "clientB" });
    assert.equal(Boolean(bCloseOwn.isError), false);
    assert.equal(getDevtoolsStatus().clientPageBindings.clientB, undefined);
    assert.equal(getDevtoolsStatus().clientPageBindings.clientA, 1);

    // Part B: pageIdRouting: true mode
    await closeDevtoolsBridge();
    configureDevtoolsBridge({ scriptPath: mockScript, browserUrl: "", autoConnect: false, pageIdRouting: true });

    assert.equal(Boolean((await callDevtoolsTool("select_page", { pageId: 2 }, 10000, { clientId: "clientB" })).isError), false);
    assert.equal(Boolean((await callDevtoolsTool("select_page", { pageId: 1 }, 10000, { clientId: "clientA" })).isError), false);

    // Unbound clientC directly navigates unowned pageId=3 while clientA is active -> must succeed without active-tab refusal
    const cNav3 = await callDevtoolsTool("navigate_page", { pageId: 3, url: "https://c3.example/" }, 10000, { clientId: "clientC" });
    assert.equal(Boolean(cNav3.isError), false, "Explicit unowned pageId must succeed when pageIdRouting=true");
    assert.match(cNav3.content[0].text, /pageId=3/);

    // Simulate clientB's previously bound tab 2 being externally closed; clientB navigates to unowned tab 4 -> must succeed
    await callDevtoolsTool("navigate_page", { pageId: 1, url: "https://simulate-external-close-2.example/" }, 10000, { clientId: "clientA" });
    const bNav4 = await callDevtoolsTool("navigate_page", { pageId: 4, url: "https://b4.example/" }, 10000, { clientId: "clientB" });
    assert.equal(Boolean(bNav4.isError), false, "Explicit unowned pageId=4 must not fail re-selecting dead bound tab 2");
    assert.match(bNav4.content[0].text, /pageId=4/);
  } finally {
    await closeDevtoolsBridge();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.3 Bug 2: fsManageSafe(move) blocks relative symlink escape while allowing safe internal relative symlinks", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-rel-sym-move-"));
  try {
    const allowed = path.join(tmpDir, "allowed");
    const deep = path.join(allowed, "a", "b");
    const safeNested = path.join(allowed, "ok_pkg", "sub");
    fs.mkdirSync(deep, { recursive: true });
    fs.mkdirSync(safeNested, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "secret.txt"), "OUTSIDE_SECRET", "utf8");
    fs.writeFileSync(path.join(allowed, "secret.txt"), "INSIDE_OK", "utf8");
    fs.writeFileSync(path.join(allowed, "ok_pkg", "inside.txt"), "SAFE_INTERNAL", "utf8");

    const relLink = path.join(deep, "rel_link.txt");
    const danglingLink = path.join(deep, "dangling_escape.txt");
    const safeLink = path.join(safeNested, "ok_link.txt");
    try {
      fs.symlinkSync(path.join("..", "..", "secret.txt"), relLink, "file");
      fs.symlinkSync(path.join("..", "..", "outside_dangling.txt"), danglingLink, "file");
      fs.symlinkSync(path.join("..", "inside.txt"), safeLink, "file");
    } catch (err) {
      if (err?.code === "EPERM" || err?.code === "EACCES") return;
      throw err;
    }

    const resolvePathSafe = (p) => resolvePathWithSecurity(p, {
      allowAllPaths: false,
      allowedRoots: [allowed],
      sensitivePathGuard: true
    });
    const assertNotSensitiveParent = (d) => checkContainsSensitivePath(d);

    // 1. Moving directory containing relative symlink that would escape allowedRoots at shallower depth must fail
    assert.throws(
      () => fsManageSafe({ action: "move", sourcePath: deep, destPath: path.join(allowed, "moved_b"), resolvePathSafe, assertNotSensitiveParent }),
      /outside allowedRoots|Access denied/i
    );
    assert.ok(fs.existsSync(deep), "Blocked move must keep source directory intact");

    // 2. Moving single relative symlink file to shallower path must fail
    assert.throws(
      () => fsManageSafe({ action: "move", sourcePath: relLink, destPath: path.join(allowed, "rel_link.txt"), resolvePathSafe, assertNotSensitiveParent }),
      /outside allowedRoots|Access denied/i
    );

    // 3. Moving single dangling relative symlink whose post-move target escapes allowedRoots must fail
    assert.throws(
      () => fsManageSafe({ action: "move", sourcePath: danglingLink, destPath: path.join(allowed, "dangling_escape.txt"), resolvePathSafe, assertNotSensitiveParent }),
      /outside allowedRoots|Access denied/i
    );

    // 4. Moving directory with relative symlink that remains strictly inside allowedRoots must succeed
    const okRes = fsManageSafe({
      action: "move",
      sourcePath: path.join(allowed, "ok_pkg"),
      destPath: path.join(allowed, "moved_ok_pkg"),
      resolvePathSafe,
      assertNotSensitiveParent
    });
    assert.equal(okRes.ok, true);
    assert.equal(fs.readFileSync(path.join(allowed, "moved_ok_pkg", "sub", "ok_link.txt"), "utf8"), "SAFE_INTERNAL");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.3 Bug 3 & #6 note: desktop_get_window_state exact window_id match (no windows[0] fallback) & vision_inspect clickSkippedReason", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-desk-bug3-"));
  try {
    const sampleImg = path.join(tmpDir, "static.png");
    fs.writeFileSync(sampleImg, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const tools = new Map();
    const fakeServer = { tool: (name, _desc, _schema, fn) => tools.set(name, fn) };
    let clickCalls = 0;
    registerDesktopTools(fakeServer, {
      IS_WIN: true,
      ROOT_DIR: HUB_DIR,
      TMP_CAPTURES_DIR: tmpDir,
      requestClientId: "test-desk-bug3",
      getConfig: () => ({}),
      audit: () => {},
      resolvePathSafe: (p) => path.resolve(p),
      execFileAsync: async () => ({ stdout: "", stderr: "" }),
      execPowershellAsync: async () => ({ stdout: "{}", stderr: "" }),
      callCuaTool: async () => { throw new Error("cua-driver missing"); },
      getCuaStatus: () => ({ binaryExists: false }),
      canUseWin32DesktopFallback: () => true,
      runWin32DesktopFallback: async (psArgs) => {
        const pidIdx = psArgs.indexOf("-TargetPid");
        const pidVal = pidIdx >= 0 ? Number(psArgs[pidIdx + 1]) : 0;
        if (pidVal === 4242) {
          return { ok: true, windows: [{ pid: 4242, window_id: 222, app_name: "other", title: "Other Same-PID Window", bounds: { x: 0, y: 0, width: 400, height: 300 }, visible: true, minimized: false }] };
        }
        if (pidVal === 1000) {
          return { ok: true, windows: [] };
        }
        return {
          ok: true,
          windows: [
            { pid: 999, window_id: 111, app_name: "chrome", title: "Private Browser", bounds: { x: 0, y: 0, width: 800, height: 600 }, visible: true, minimized: false },
            { pid: 1001, window_id: 5555, app_name: "child-app", title: "Child Process Window", bounds: { x: 50, y: 60, width: 640, height: 480 }, visible: true, minimized: false }
          ]
        };
      },
      captureToTempPng: async () => ({ file: sampleImg, originX: 0, originY: 0 }),
      clickWithFallback: async () => { clickCalls++; return { content: [{ type: "text", text: "clicked" }] }; },
      visionInspectGemini: async () => ({ answer: "target at (500, 500)", originalSize: { width: 1000, height: 1000 } })
    });

    // 1. Closed window_id=88888 with same-PID sibling 222 must return error (NOT silent windows[0])
    const missSamePid = await tools.get("desktop_get_window_state")({ pid: 4242, window_id: 88888, include_screenshot: false });
    assert.equal(Boolean(missSamePid.isError), true);
    assert.match(missSamePid.content[0].text, /Target window not found/i);

    // 2. Closed window_id=88888 with pid=0 must NOT leak unrelated desktop windows[0]
    const missPid0 = await tools.get("desktop_get_window_state")({ pid: 0, window_id: 88888, include_screenshot: false });
    assert.equal(Boolean(missPid0.isError), true);
    assert.doesNotMatch(missPid0.content[0].text, /Private Browser/);

    // 3. Cross-PID child window (launcher pid=1000, actual child pid=1001, window_id=5555) resolves accurately
    const crossPid = await tools.get("desktop_get_window_state")({ pid: 1000, window_id: 5555, include_screenshot: false });
    assert.equal(Boolean(crossPid.isError), false);
    const crossJson = JSON.parse(crossPid.content[0].text);
    assert.equal(crossJson.window_id, 5555);
    assert.equal(crossJson.pid, 1001);
    assert.equal(crossJson.title, "Child Process Window");

    // 4. vision_inspect with static imagePath + click=true returns clickSkippedReason without clicking
    const visRes = await tools.get("vision_inspect")({ prompt: "locate", imagePath: sampleImg, click: true });
    assert.equal(Boolean(visRes.isError), false);
    assert.equal(clickCalls, 0);
    const visJson = JSON.parse(visRes.content[0].text);
    assert.equal(visJson.clicked, null);
    assert.match(visJson.clickSkippedReason || "", /Auto-click is disabled when imagePath is provided/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.3 Bug 4 & Bug 5: symlinked sensitive memoryPath blocked under allowAllPaths=true & explicit clientPaths.allowedRoots=[] fails closed", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-bug45-"));
  const workDir = path.join(tmpDir, "work");
  const memDir = path.join(tmpDir, "mem");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, "readme.txt"), "hello world\n", "utf8");

  const port = 29500 + Math.floor(Math.random() * 400);
  const ownerSecret = "/mcp-owner-bug45-0123456789abcdef";
  const lockedSecret = "/mcp-locked-bug45-0123456789abcdef";
  const inheritSecret = "/mcp-inherit-bug45-0123456789abcdef";
  const cfgPath = path.join(tmpDir, "config.json");
  const memLink = path.join(memDir, "MEMORY.md");
  fs.writeFileSync(cfgPath, JSON.stringify({
    host: "127.0.0.1",
    port,
    adminPort: port + 1,
    disableAdminConsole: true,
    disableUpdateCheck: true,
    authMode: "legacy",
    secretPath: ownerSecret,
    bearerToken: "SUPER_SECRET_HUB_TOKEN_BUG4_SENTINEL",
    allowAllPaths: true,
    sensitivePathGuard: true,
    sharedMemorySync: true,
    memoryFilePath: memLink,
    clientPaths: {
      locked: {
        path: lockedSecret,
        securityProfile: "standard",
        allowedRoots: []
      },
      inherit: {
        path: inheritSecret,
        securityProfile: "standard"
      }
    }
  }, null, 2));

  let canSymlink = false;
  try {
    fs.symlinkSync(cfgPath, memLink, "file");
    canSymlink = true;
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
  }

  const child = spawn(process.execPath, [path.join(HUB_DIR, "server.mjs")], {
    env: { ...process.env, GEMINI_HUB_DATA_DIR: tmpDir, GEMINI_HUB_NO_NOTIFY: "1" },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 12000;
    let healthy = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${baseUrl}/health`);
        if (r.ok) { healthy = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, "Test hub server failed to start");

    const callMcp = async (endpoint, method, params, sessionId = null) => {
      const headers = { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" };
      if (sessionId) headers["mcp-session-id"] = sessionId;
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e6), method, params })
      });
      const sid = res.headers.get("mcp-session-id") || sessionId;
      const txt = await res.text();
      const json = txt.trim().startsWith("{")
        ? JSON.parse(txt)
        : JSON.parse(txt.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).at(-1));
      return { sid, json };
    };

    const initClient = async (endpoint, name) => (await callMcp(endpoint, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name, version: "1.0.0" }
    })).sid;

    // Bug 4: Under allowAllPaths=true (legacy owner), symlinked MEMORY.md -> config.json must be blocked
    if (canSymlink) {
      const ownerSid = await initClient(ownerSecret, "owner-bug4");
      const memRead = await callMcp(ownerSecret, "tools/call", { name: "local_memory", arguments: { action: "read" } }, ownerSid);
      assert.equal(Boolean(memRead.json.result.isError), true, "Symlinked sensitive MEMORY.md must be rejected by local_memory(read)");
      const readTxt = memRead.json.result.content.map((c) => c.text || "").join("\n");
      assert.doesNotMatch(readTxt, /SUPER_SECRET_HUB_TOKEN_BUG4_SENTINEL/);

      const memAppend = await callMcp(ownerSecret, "tools/call", { name: "local_memory", arguments: { action: "append", entry: "PWNED_LINE" } }, ownerSid);
      assert.equal(Boolean(memAppend.json.result.isError), true, "Symlinked sensitive MEMORY.md must be rejected by local_memory(append)");
      assert.doesNotMatch(fs.readFileSync(cfgPath, "utf8"), /PWNED_LINE/);

      const bootRes = await callMcp(ownerSecret, "tools/call", { name: "project_bootstrap", arguments: { projectDir: workDir } }, ownerSid);
      const bootTxt = bootRes.json.result.content.map((c) => c.text || "").join("\n");
      assert.doesNotMatch(bootTxt, /SUPER_SECRET_HUB_TOKEN_BUG4_SENTINEL/);
    }

    // Bug 5: Explicit clientPaths.locked.allowedRoots=[] must fail closed even when global allowAllPaths=true
    const lockedSid = await initClient(lockedSecret, "locked-bug5");
    const lockedList = await callMcp(lockedSecret, "tools/call", { name: "list_dir", arguments: { dirPath: workDir } }, lockedSid);
    assert.equal(Boolean(lockedList.json.result.isError), true, "clientPaths.locked with allowedRoots=[] must deny list_dir");
    assert.match(lockedList.json.result.content[0].text, /outside allowedRoots|Access denied/i);

    const lockedRead = await callMcp(lockedSecret, "tools/call", { name: "read_file", arguments: { filePath: path.join(workDir, "readme.txt") } }, lockedSid);
    assert.equal(Boolean(lockedRead.json.result.isError), true, "clientPaths.locked with allowedRoots=[] must deny read_file");

    // Meanwhile, clientPaths.inherit (no allowedRoots key) still inherits global allowAllPaths=true
    const inheritSid = await initClient(inheritSecret, "inherit-bug5");
    const inheritList = await callMcp(inheritSecret, "tools/call", { name: "list_dir", arguments: { dirPath: workDir } }, inheritSid);
    assert.equal(Boolean(inheritList.json.result.isError), false, "clientPaths.inherit without allowedRoots must inherit global policy");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 250));
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
