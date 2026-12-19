import crypto from "node:crypto";
import fs from "node:fs";
import { spawn, execFile } from "node:child_process";
import { assertSafeRegex } from "../security-core.mjs";

const MAX_SESSIONS = 8;
const MAX_BUFFER_CHARS = 256 * 1024;

function killTree(pid, child) {
  if (pid && process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 6000 }, () => {
        try { child?.kill("SIGKILL"); } catch {}
        resolve(true);
      });
    });
  }
  if (pid && process.platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); } catch {}
  }
  try { child?.kill("SIGKILL"); } catch {}
  return Promise.resolve(true);
}

function resolveShellSpawn(shellType = "default", pythonPath = "") {
  const kind = String(shellType || "default").trim().toLowerCase();
  const isWin = process.platform === "win32";
  if (kind === "python") {
    const pyExe = (pythonPath && String(pythonPath).trim()) || (isWin ? "python.exe" : "python3");
    return { exe: pyExe, args: ["-i", "-u"], kind: "python", initLines: [] };
  }
  if (kind === "node") {
    return { exe: process.execPath, args: ["-i"], kind: "node", initLines: [] };
  }
  if (kind === "bash" || (!isWin && kind === "default")) {
    if (isWin) {
      const gitBashCandidates = [
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "C:\\Program Files (x86)\\Git\\bin\\bash.exe"
      ];
      const exe = gitBashCandidates.find((p) => fs.existsSync(p)) || "bash.exe";
      return { exe, args: ["--norc", "--noprofile"], kind: "bash", initLines: [] };
    }
    const exe = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
    const args = exe.endsWith("bash") ? ["--norc", "--noprofile"] : [];
    return { exe, args, kind: "bash", initLines: [] };
  }
  // PowerShell (Windows powershell.exe or cross-platform pwsh): UTF-8 Base64-framed stdin loop + do{}while($false) guard so user 'break' never kills host loop
  const psExe = isWin
    ? "powershell.exe"
    : (["/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh", "/usr/bin/pwsh"].find((p) => fs.existsSync(p)) || "pwsh");
  const psLoop = [
    "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$ProgressPreference = 'SilentlyContinue'",
    "while ($null -ne ($__line = [Console]::In.ReadLine())) {",
    "  if ($__line.StartsWith('__HUB_B64__:')) { $__line = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__line.Substring(12))) }",
    "  if ([string]::IsNullOrWhiteSpace($__line)) { continue }",
    "  if ($__line.Trim() -match '^exit(?:\\s+(\\d+))?$') { if ($Matches[1]) { exit [int]$Matches[1] } else { break } }",
    "  try {",
    "    do {",
    "      . ([scriptblock]::Create($__line)) *>&1 | ForEach-Object {",
    "        if ($_ -is [System.Management.Automation.ErrorRecord]) { [Console]::Error.WriteLine($_.ToString()) }",
    "        elseif ($_ -is [System.Management.Automation.WarningRecord]) { [Console]::Error.WriteLine('WARNING: ' + $_.Message) }",
    "        elseif ($_ -is [System.Management.Automation.InformationRecord]) { [Console]::Out.WriteLine($(if ($null -ne $_.MessageData) { $_.MessageData.ToString() } else { '' })) }",
    "        elseif ($_ -is [System.Management.Automation.VerboseRecord]) { [Console]::Out.WriteLine('VERBOSE: ' + $_.Message) }",
    "        elseif ($_ -is [string]) { [Console]::Out.WriteLine($_) }",
    "        else { [Console]::Out.WriteLine(($_ | Out-String -Width 4096).TrimEnd()) }",
    "      }",
    "    } while ($false)",
    "  } catch {",
    "    [Console]::Error.WriteLine($_.ToString())",
    "  }",
    "}"
  ].join("\n");
  const encodedLoop = Buffer.from(psLoop, "utf16le").toString("base64");
  const psArgs = isWin
    ? ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-InputFormat", "Text", "-OutputFormat", "Text", "-EncodedCommand", encodedLoop]
    : ["-NoLogo", "-NoProfile", "-InputFormat", "Text", "-OutputFormat", "Text", "-EncodedCommand", encodedLoop];
  return {
    exe: psExe,
    args: psArgs,
    kind: "powershell",
    b64Protocol: true,
    initLines: []
  };
}

export function createTerminalSessionManager({
  redactText = (s) => s,
  defaultIdleTimeoutSec = 600
} = {}) {
  const sessions = new Map();

  function touchIdle(sess) {
    sess.lastUsedAt = Date.now();
    if (sess.idleTimer) clearTimeout(sess.idleTimer);
    if (sess.idleTimeoutMs > 0) {
      sess.idleTimer = setTimeout(() => {
        if (Date.now() - sess.lastUsedAt >= sess.idleTimeoutMs - 500) {
          closeSession(sess.id).catch(() => {});
        }
      }, sess.idleTimeoutMs);
      if (typeof sess.idleTimer.unref === "function") sess.idleTimer.unref();
    }
  }

  function appendBuf(sess, chunk) {
    const str = String(chunk || "");
    if (!str) return;
    sess.buffer += str;
    sess.totalChars += str.length;
    if (sess.buffer.length > MAX_BUFFER_CHARS) {
      sess.buffer = sess.buffer.slice(-MAX_BUFFER_CHARS);
    }
    sess.lastOutputAt = Date.now();
    for (const fn of [...sess.listeners]) {
      try { fn(); } catch {}
    }
  }

  function sliceUnread(sess, maxChars = 16000) {
    const prevCursor = sess.readCursor;
    const bufStart = Math.max(0, sess.totalChars - sess.buffer.length);
    const offset = Math.max(prevCursor, bufStart);
    const rawAvailable = sess.buffer.slice(Math.max(0, offset - bufStart));
    // Redact the full unread tail before paginating so secrets straddling maxChars never leak their second half
    const newlyRedacted = rawAvailable ? redactText(rawAvailable) : "";
    sess.readCursor = offset + rawAvailable.length;
    const fullUnread = (sess.pendingRedacted || "") + newlyRedacted;
    const truncated = fullUnread.length > maxChars;
    const out = truncated ? fullUnread.slice(0, maxChars) : fullUnread;
    sess.pendingRedacted = truncated ? fullUnread.slice(maxChars, maxChars + MAX_BUFFER_CHARS) : "";
    const remainingChars = sess.pendingRedacted.length;
    return {
      output: out,
      truncated,
      hasMoreUnread: remainingChars > 0,
      remainingChars,
      droppedBeforeRead: bufStart > prevCursor
    };
  }

  async function startSession({
    id = "",
    shell = "default",
    cwd = process.cwd(),
    initCommand = "",
    idleTimeoutSec = defaultIdleTimeoutSec,
    pythonPath = "",
    ownerClientId = "local",
    env = process.env
  } = {}) {
    if (sessions.size >= MAX_SESSIONS) {
      // Auto-reap exited sessions first
      for (const [sid, s] of sessions.entries()) {
        if (!s.alive) sessions.delete(sid);
      }
      if (sessions.size >= MAX_SESSIONS) {
        throw new Error(`Maximum concurrent terminal sessions reached (${MAX_SESSIONS}). Close an existing session first.`);
      }
    }

    if (id && !/^[a-zA-Z0-9_-]{2,48}$/.test(String(id))) {
      throw new Error("Invalid session id: must be 2-48 chars matching [a-zA-Z0-9_-].");
    }
    const sessionId = id
      ? String(id)
      : `term_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`;
    if (sessions.has(sessionId) && sessions.get(sessionId).alive) {
      throw new Error(`Terminal session "${sessionId}" is already active.`);
    }

    const spec = resolveShellSpawn(shell, pythonPath);
    const cleanEnv = {};
    for (const [k, v] of Object.entries(env || {})) {
      if (/^GEMINI_HUB_/i.test(k)) continue;
      cleanEnv[k] = v;
    }
    const child = spawn(spec.exe, spec.args, {
      cwd,
      env: { ...cleanEnv, TERM: "dumb", NO_COLOR: "1", PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"]
    });

    const sess = {
      id: sessionId,
      ownerClientId: String(ownerClientId || "local"),
      shell: spec.kind,
      b64Protocol: Boolean(spec.b64Protocol),
      cwd,
      pid: child.pid || null,
      child,
      alive: true,
      exitCode: null,
      startedAt: new Date().toISOString(),
      lastUsedAt: Date.now(),
      lastOutputAt: Date.now(),
      idleTimeoutMs: Math.max(30, Math.min(3600, Number(idleTimeoutSec) || defaultIdleTimeoutSec)) * 1000,
      idleTimer: null,
      buffer: "",
      totalChars: 0,
      readCursor: 0,
      listeners: new Set(),
      sendQueue: Promise.resolve()
    };

    if (child.stdin) {
      child.stdin.on("error", () => {});
    }
    child.stdout.setEncoding("utf8").on("data", (d) => appendBuf(sess, d));
    child.stderr.setEncoding("utf8").on("data", (d) => appendBuf(sess, d));
    child.on("error", (err) => {
      appendBuf(sess, `\n[terminal spawn error: ${err?.message || err}]\n`);
      sess.alive = false;
      if (sess.idleTimer) {
        clearTimeout(sess.idleTimer);
        sess.idleTimer = null;
      }
      for (const fn of [...sess.listeners]) {
        try { fn(); } catch {}
      }
    });
    child.on("close", (code) => {
      sess.alive = false;
      sess.exitCode = code;
      if (sess.idleTimer) {
        clearTimeout(sess.idleTimer);
        sess.idleTimer = null;
      }
      for (const fn of [...sess.listeners]) {
        try { fn(); } catch {}
      }
    });

    sessions.set(sessionId, sess);
    touchIdle(sess);

    for (const line of spec.initLines) {
      try { child.stdin.write(line + "\n"); } catch {}
    }

    // Brief settle for initial banner/init lines
    await new Promise((r) => setTimeout(r, 250));
    let initialOutput = sliceUnread(sess, 8000).output;
    if (!sess.alive && !sess.pid) {
      if (sess.idleTimer) {
        clearTimeout(sess.idleTimer);
        sess.idleTimer = null;
      }
      sessions.delete(sessionId);
      throw new Error(initialOutput.trim() || `Failed to spawn ${spec.kind} terminal (${spec.exe}).`);
    }

    if (initCommand) {
      try {
        const initRes = await sendInput({ id: sessionId, input: initCommand, addNewline: true, idleReadyMs: 500, maxWaitMs: 8000 });
        initialOutput = (initialOutput ? initialOutput + "\n" : "") + initRes.output;
      } catch (initErr) {
        await closeSession(sessionId).catch(() => {});
        throw initErr;
      }
    }

    return {
      ok: true,
      id: sessionId,
      shell: sess.shell,
      pid: sess.pid,
      cwd: sess.cwd,
      alive: sess.alive,
      output: initialOutput
    };
  }

  async function sendInput({
    id,
    input = "",
    addNewline = true,
    expectRegex = "",
    idleReadyMs = 600,
    maxWaitMs = 15000,
    maxChars = 16000
  } = {}) {
    const sess = sessions.get(id);
    if (!sess) throw new Error(`Terminal session not found: "${id}"`);
    const runSerialized = async () => {
      if (!sess.alive || !sess.child?.stdin || sess.child.stdin.destroyed) {
        throw new Error(`Terminal session "${id}" has already exited (exitCode=${sess.exitCode}).`);
      }

      touchIdle(sess);
      const startCursor = sess.totalChars;
      if (expectRegex && String(expectRegex).length > 200) {
        throw new Error("expectRegex exceeds maximum length (200 chars).");
      }
      let expectRe = null;
      if (expectRegex) {
        assertSafeRegex(expectRegex, { maxLength: 200 });
        try {
          expectRe = new RegExp(expectRegex, "m");
        } catch (e) {
          throw new Error(`Invalid expectRegex: ${e?.message || e}`);
        }
      }
      const quietMs = Math.max(150, Math.min(5000, Number(idleReadyMs) || 600));
      const timeoutMs = Math.max(500, Math.min(45000, Number(maxWaitMs) || 15000));
      const rawStr = String(input ?? "");
      // When addNewline===false on PowerShell b64Protocol, pass raw bytes so interactive child prompts receive stdin directly
      const payload = (sess.b64Protocol && addNewline !== false)
        ? `__HUB_B64__:${Buffer.from(rawStr, "utf8").toString("base64")}\n`
        : (rawStr + (addNewline ? "\n" : ""));
      sess.child.stdin.write(payload, "utf8");

      const startTime = Date.now();
      let waitOutcome = "idle";
      await new Promise((resolve) => {
        let done = false;
        let quietTimer = null;
        let hardTimer = null;
        const finish = (reason = "idle") => {
          if (done) return;
          done = true;
          waitOutcome = reason;
          if (quietTimer) clearTimeout(quietTimer);
          if (hardTimer) clearTimeout(hardTimer);
          sess.listeners.delete(onActivity);
          resolve();
        };
        const checkOutput = () => {
          const bufStart = Math.max(0, sess.totalChars - sess.buffer.length);
          const curDelta = sess.buffer.slice(Math.max(0, startCursor - bufStart));
          if (expectRe) {
            if (expectRe.test(redactText(curDelta.slice(-16384)))) return finish("matched");
            if (!sess.alive) return finish("exited");
            return;
          }
          if (!sess.alive) return finish("exited");
          if (sess.totalChars > startCursor) {
            if (quietTimer) clearTimeout(quietTimer);
            quietTimer = setTimeout(() => finish("idle"), quietMs);
          }
        };
        const onActivity = () => checkOutput();
        sess.listeners.add(onActivity);
        hardTimer = setTimeout(() => finish("timeout"), timeoutMs);
        if (!expectRe) {
          const settleMs = Math.min(timeoutMs, Math.max(quietMs * 2, 1200));
          quietTimer = setTimeout(() => {
            if (sess.totalChars === startCursor) {
              finish("idle");
            }
          }, settleMs);
        }
        checkOutput();
      });

      const { output, truncated, hasMoreUnread, remainingChars, droppedBeforeRead } = sliceUnread(sess, maxChars);
      const timedOut = waitOutcome === "timeout";
      const matched = expectRe ? waitOutcome === "matched" : undefined;
      const ok = expectRe ? waitOutcome === "matched" : !timedOut;
      return {
        ok,
        id: sess.id,
        alive: sess.alive,
        exitCode: sess.exitCode,
        elapsedMs: Date.now() - startTime,
        ...(expectRe ? { matched } : {}),
        timedOut,
        waitReason: waitOutcome,
        truncated,
        hasMoreUnread,
        remainingChars,
        ...(droppedBeforeRead ? { droppedBeforeRead: true } : {}),
        output
      };
    };
    const next = sess.sendQueue.then(runSerialized, runSerialized);
    sess.sendQueue = next.catch(() => {});
    return next;
  }

  function readOutput({ id, maxChars = 16000 } = {}) {
    const sess = sessions.get(id);
    if (!sess) throw new Error(`Terminal session not found: "${id}"`);
    touchIdle(sess);
    const { output, truncated, hasMoreUnread, remainingChars, droppedBeforeRead } = sliceUnread(sess, maxChars);
    return {
      ok: true,
      id: sess.id,
      alive: sess.alive,
      exitCode: sess.exitCode,
      truncated,
      hasMoreUnread,
      remainingChars,
      ...(droppedBeforeRead ? { droppedBeforeRead: true } : {}),
      output
    };
  }

  function getSessionMeta(id) {
    const s = sessions.get(id);
    if (!s) return null;
    return { id: s.id, ownerClientId: s.ownerClientId, cwd: s.cwd, shell: s.shell, pid: s.pid, alive: s.alive };
  }

  function listSessions(ownerClientId = null) {
    const out = [];
    for (const s of sessions.values()) {
      if (ownerClientId && s.ownerClientId !== ownerClientId) continue;
      out.push({
        id: s.id,
        ownerClientId: s.ownerClientId,
        shell: s.shell,
        cwd: s.cwd,
        pid: s.pid,
        alive: s.alive,
        exitCode: s.exitCode,
        startedAt: s.startedAt,
        lastUsedAt: new Date(s.lastUsedAt).toISOString(),
        unreadChars: Math.max(0, s.totalChars - s.readCursor) + (s.pendingRedacted ? s.pendingRedacted.length : 0)
      });
    }
    return out;
  }

  async function closeSession(id) {
    const sess = sessions.get(id);
    if (!sess) return { ok: false, id, error: "Session not found" };
    if (sess.idleTimer) {
      clearTimeout(sess.idleTimer);
      sess.idleTimer = null;
    }
    const wasAlive = sess.alive;
    sess.alive = false;
    for (const fn of [...sess.listeners]) {
      try { fn(); } catch {}
    }
    try { sess.child?.stdin?.end(); } catch {}
    if (wasAlive && sess.pid) {
      await killTree(sess.pid, sess.child);
    }
    sessions.delete(id);
    return { ok: true, id, closed: true, wasAlive };
  }

  function closeAll() {
    return Promise.allSettled([...sessions.keys()].map((id) => closeSession(id).catch(() => {})));
  }

  return { startSession, sendInput, readOutput, getSessionMeta, listSessions, closeSession, closeAll };
}
