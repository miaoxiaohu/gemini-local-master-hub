import fs from "node:fs";
import { z } from "zod";

export function registerTerminalTools(server, ctx) {
  const {
    audit,
    resolvePathSafe,
    DEFAULT_CWD,
    getEffectiveDefaultCwd,
    getConfig,
    terminalSessions,
    requestClientId,
    hasRestrictedClientRoots
  } = ctx;
  const isPrivilegedClient = !requestClientId || requestClientId === "local" || requestClientId === "stdio";

  function assertSessionAccess(sessionId) {
    const meta = typeof terminalSessions.getSessionMeta === "function"
      ? terminalSessions.getSessionMeta(sessionId)
      : null;
    if (!meta) return;
    if (!isPrivilegedClient && meta.ownerClientId && meta.ownerClientId !== requestClientId) {
      throw new Error(`Terminal session "${sessionId}" belongs to another client ("${meta.ownerClientId}"). Access denied.`);
    }
    if (hasRestrictedClientRoots?.({ workspacePath: true }) && meta.cwd) {
      resolvePathSafe(meta.cwd);
    }
  }

  // 52. Pure-Node persistent interactive terminal / REPL session manager
  server.tool(
    "terminal_session",
    "Manage persistent interactive terminal/REPL sessions (PowerShell, Bash, Python REPL, Node REPL) across multiple turns without native node-pty build issues. Supports 'start', 'send' (smart idle-ready/regex wait returning only new output), 'read', 'list', and 'close'.",
    {
      action: z.enum(["start", "send", "read", "list", "close"]).default("list"),
      id: z.string().optional().describe("Session ID (optional custom alias for 'start'; required for 'send'/'read'/'close')"),
      shell: z.enum(["default", "powershell", "bash", "python", "node"]).optional().default("default").describe("Interactive shell or REPL runtime for action='start'"),
      cwd: z.string().optional().describe("Working directory for action='start'"),
      initCommand: z.string().optional().describe("Optional initial command to run immediately on action='start'"),
      input: z.string().optional().describe("Command or line to send on action='send'"),
      addNewline: z.boolean().optional().default(true).describe("Append newline when sending input (default true)"),
      expectRegex: z.string().optional().describe("Optional regex pattern to stop waiting early on action='send'"),
      idleReadyMs: z.number().int().min(150).max(5000).optional().default(600).describe("Output quiet window (ms) indicating command settled (default 600)"),
      maxWaitMs: z.number().int().min(500).max(45000).optional().default(15000).describe("Max wait timeout (ms) for action='send'"),
      idleTimeoutSec: z.number().int().min(30).max(3600).optional().default(600).describe("Auto-reap idle session after N seconds (default 600)")
    },
    async ({ action, id, shell, cwd, initCommand, input, addNewline, expectRegex, idleReadyMs, maxWaitMs, idleTimeoutSec }) => {
      audit("terminal_session", { action, id: id || null, shell, hasInput: Boolean(input) });
      try {
        if (action === "list") {
          let sessions = terminalSessions.listSessions(isPrivilegedClient ? "" : requestClientId);
          if (hasRestrictedClientRoots?.({ workspacePath: true })) {
            sessions = sessions.filter((s) => {
              if (!s?.cwd) return true;
              try {
                resolvePathSafe(s.cwd);
                return true;
              } catch {
                return false;
              }
            });
          }
          return { content: [{ type: "text", text: JSON.stringify({ sessions }, null, 2) }] };
        }
        if (action === "start") {
          const fallbackCwd = typeof getEffectiveDefaultCwd === "function" ? getEffectiveDefaultCwd() : DEFAULT_CWD;
          const workDir = resolvePathSafe(cwd || fallbackCwd);
          if (!fs.existsSync(workDir) || !fs.statSync(workDir).isDirectory()) {
            throw new Error(`Working directory does not exist or is not a directory: ${workDir}`);
          }
          const pythonPath = getConfig?.()?.pythonPath || "";
          const res = await terminalSessions.startSession({
            id,
            shell,
            cwd: workDir,
            initCommand,
            idleTimeoutSec,
            pythonPath,
            ownerClientId: requestClientId || "local"
          });
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        }
        if (!id) throw new Error(`Session id is required for action='${action}'.`);
        assertSessionAccess(id);
        if (action === "send") {
          const res = await terminalSessions.sendInput({ id, input: input ?? "", addNewline, expectRegex, idleReadyMs, maxWaitMs });
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], ...(res.ok === false ? { isError: true } : {}) };
        }
        if (action === "read") {
          const res = terminalSessions.readOutput({ id });
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        }
        if (action === "close") {
          const res = await terminalSessions.closeSession(id);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], isError: !res.ok };
        }
        throw new Error(`Unsupported terminal_session action: ${action}`);
      } catch (err) {
        return { content: [{ type: "text", text: `[terminal_session error] ${err?.message || err}` }], isError: true };
      }
    }
  );
}
