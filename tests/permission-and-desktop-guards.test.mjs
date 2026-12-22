import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { registerDesktopTools } from "../hub/tools/desktop-tools.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HUB_DIR = path.join(REPO_ROOT, "hub");

test("Audit fix P1 & P2: saveClientPermission securityProfile transitions & createClientPath fail-closed allowedRoots", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-perm-guard-"));
  const workDir = path.join(tmpDir, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const port = 29600 + Math.floor(Math.random() * 300);
  const adminPort = port + 1;
  fs.writeFileSync(path.join(tmpDir, "config.json"), JSON.stringify({
    host: "127.0.0.1",
    port,
    adminPort,
    disableAdminConsole: false,
    autoOpenStudio: "off",
    disableUpdateCheck: true,
    authMode: "legacy",
    secretPath: "/mcp-owner-perm-0123456789abcdef",
    allowAllPaths: true,
    clientPaths: {}
  }, null, 2));

  const child = spawn(process.execPath, [path.join(HUB_DIR, "server.mjs")], {
    env: {
      ...process.env,
      GEMINI_HUB_DATA_DIR: tmpDir,
      GEMINI_HUB_NO_NOTIFY: "1",
      GEMINI_HUB_NO_AUTO_OPEN: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    const adminBase = `http://127.0.0.1:${adminPort}`;
    const deadline = Date.now() + 12000;
    let csrfToken = "";
    let adminHtml = "";
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${adminBase}/`);
        if (r.ok) {
          adminHtml = await r.text();
          const m = adminHtml.match(/const CSRF\s*=\s*"([0-9a-f]+)"/i);
          if (m) {
            csrfToken = m[1];
            break;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(csrfToken, "Admin Console failed to start or expose CSRF token");

    // Verify Admin Console UI already binds change listener for [data-client-profile]
    assert.match(adminHtml, /closest\?\.\("select\[data-client-profile\]"\)/);

    const api = async (method, urlPath, body) => {
      const res = await fetch(`${adminBase}${urlPath}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      return { status: res.status, json: await res.json() };
    };

    const getClient = async (id) => {
      const r = await api("GET", "/api/clients/permissions");
      assert.equal(r.status, 200);
      return r.json.clients.find((c) => c.id === id);
    };

    // --- P2: createClientPath must reject blank / non-string / non-array allowedRoots (never fail-open) ---
    for (const badRoots of [[""], ["   "], [workDir, "   "], [123], [null], workDir, 42]) {
      const bad = await api("POST", "/api/clients/create", {
        clientId: "badroots",
        securityProfile: "standard",
        allowedRoots: badRoots
      });
      assert.equal(bad.status, 400, `createClientPath must reject invalid allowedRoots=${JSON.stringify(badRoots)}`);
      assert.equal(bad.json.ok, false);
    }
    assert.equal(await getClient("badroots"), undefined, "Rejected client must not be persisted");

    // Explicit empty array [] must persist fail-closed deny-all allowedRoots=[]
    const denyAll = await api("POST", "/api/clients/create", {
      clientId: "denyall",
      securityProfile: "standard",
      allowedRoots: []
    });
    assert.equal(denyAll.status, 200);
    assert.deepEqual((await getClient("denyall")).allowedRoots, []);

    // null / omitted allowedRoots explicitly inherits global policy (allowedRoots: null in response)
    const created = await api("POST", "/api/clients/create", {
      clientId: "alpha",
      securityProfile: "standard",
      allowedRoots: null
    });
    assert.equal(created.status, 200);
    let alpha = await getClient("alpha");
    assert.equal(alpha.securityProfile, "standard");
    assert.equal(alpha.readOnlyMode, false);
    assert.equal(alpha.disableShell, true);
    assert.equal(alpha.allowedRoots, null);

    // --- P1: saveClientPermission transitions between standard / power / readonly ---
    // 1. standard -> power (only securityProfile sent): disableShell must reset to false
    let res = await api("POST", "/api/clients/permissions", { clientId: "alpha", patch: { securityProfile: "power" } });
    assert.equal(res.status, 200);
    alpha = await getClient("alpha");
    assert.equal(alpha.securityProfile, "power");
    assert.equal(alpha.readOnlyMode, false);
    assert.equal(alpha.disableShell, false);

    // 2. power -> standard (only securityProfile sent): disableShell must default to true
    res = await api("POST", "/api/clients/permissions", { clientId: "alpha", patch: { securityProfile: "standard" } });
    assert.equal(res.status, 200);
    alpha = await getClient("alpha");
    assert.equal(alpha.securityProfile, "standard");
    assert.equal(alpha.readOnlyMode, false);
    assert.equal(alpha.disableShell, true);

    // 3. standard -> readonly: both readOnlyMode and disableShell become true
    res = await api("POST", "/api/clients/permissions", { clientId: "alpha", patch: { securityProfile: "readonly" } });
    assert.equal(res.status, 200);
    alpha = await getClient("alpha");
    assert.equal(alpha.securityProfile, "readonly");
    assert.equal(alpha.readOnlyMode, true);
    assert.equal(alpha.disableShell, true);

    // 4. readonly -> standard (only securityProfile sent): readOnlyMode resets false, disableShell stays true
    res = await api("POST", "/api/clients/permissions", { clientId: "alpha", patch: { securityProfile: "standard" } });
    assert.equal(res.status, 200);
    alpha = await getClient("alpha");
    assert.equal(alpha.securityProfile, "standard");
    assert.equal(alpha.readOnlyMode, false);
    assert.equal(alpha.disableShell, true);

    // 5. standard with explicit disableShell=false is honored and preserved on subsequent non-shell standard updates
    res = await api("POST", "/api/clients/permissions", { clientId: "alpha", patch: { securityProfile: "standard", disableShell: false } });
    assert.equal(res.status, 200);
    alpha = await getClient("alpha");
    assert.equal(alpha.disableShell, false);
    res = await api("POST", "/api/clients/permissions", { clientId: "alpha", patch: { securityProfile: "standard", pauseWrites: true } });
    assert.equal(res.status, 200);
    alpha = await getClient("alpha");
    assert.equal(alpha.disableShell, false);
    assert.equal(alpha.pauseWrites, true);

    // 6. power with explicit disableShell=true is preserved when staying on power without disableShell in patch
    res = await api("POST", "/api/clients/permissions", { clientId: "alpha", patch: { securityProfile: "power", disableShell: true, pauseWrites: false } });
    assert.equal(res.status, 200);
    alpha = await getClient("alpha");
    assert.equal(alpha.securityProfile, "power");
    assert.equal(alpha.disableShell, true);
    res = await api("POST", "/api/clients/permissions", { clientId: "alpha", patch: { securityProfile: "power", pauseWrites: true } });
    assert.equal(res.status, 200);
    alpha = await getClient("alpha");
    assert.equal(alpha.disableShell, true);
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 250));
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Audit fix P3: desktop_find_image guards non-Windows platforms before capture or PowerShell execution", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-find-img-os-"));
  try {
    const tplImg = path.join(tmpDir, "tpl.png");
    fs.writeFileSync(tplImg, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const tools = new Map();
    const fakeServer = { tool: (name, _desc, _schema, fn) => tools.set(name, fn) };
    let captureCalls = 0;
    let psCalls = 0;
    let pathChecks = 0;

    registerDesktopTools(fakeServer, {
      IS_WIN: false,
      ROOT_DIR: HUB_DIR,
      TMP_CAPTURES_DIR: tmpDir,
      requestClientId: "test-nonwin",
      getConfig: () => ({}),
      audit: () => {},
      resolvePathSafe: (p) => {
        pathChecks++;
        return path.resolve(p);
      },
      execFileAsync: async () => ({ stdout: "", stderr: "" }),
      execPowershellAsync: async () => {
        psCalls++;
        throw new Error("spawn powershell ENOENT");
      },
      callCuaTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      getCuaStatus: () => ({ binaryExists: false }),
      canUseWin32DesktopFallback: () => false,
      runWin32DesktopFallback: async () => ({ ok: false }),
      captureToTempPng: async () => {
        captureCalls++;
        return { file: tplImg, originX: 0, originY: 0 };
      },
      clickWithFallback: async () => ({ content: [{ type: "text", text: "clicked" }] }),
      visionInspectGemini: async () => ({ answer: "ok" })
    });

    const res = await tools.get("desktop_find_image")({
      templatePath: tplImg,
      threshold: 0.8,
      scales: "1.0",
      click: false
    });
    assert.equal(Boolean(res.isError), true);
    assert.match(res.content[0].text, /requires Windows 10\/11/i);
    assert.equal(captureCalls, 0, "Must not capture desktop on non-Windows");
    assert.equal(psCalls, 0, "Must not spawn PowerShell on non-Windows");
    assert.equal(pathChecks, 0, "Must fail fast before resolving template path on non-Windows");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
