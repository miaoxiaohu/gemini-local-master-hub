import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export function registerAgentTaskTools(server, ctx) {
  const {
    BRAIN_DIR,
    TASKS_DIR,
    DEFAULT_CWD,
    DEFAULT_WORKSPACE,
    requestClientId,
    getConfig,
    getMemoryPaths,
    audit,
    resolvePathSafe,
    execFileAsync,
    readTailLinesSafe,
    readFreshConfigSafe,
    mergeFreshPath,
    resolveCmdShimTarget,
    supportsWindowsSandbox,
    isValidTaskId,
    detectProxyUrl,
    launchAntigravityTask,
    launchGeminiCliTask,
    buildAgentRegistry,
    collectLocalSkills,
    expandAgentArgs,
    spawnAsyncJob,
    loadTask,
    reconcileTaskIfDead,
    sliceIncremental,
    compactLogSafe,
    taskProcesses,
    activeTaskCancels,
    tasks,
    isSensitivePathSafe,
    assertPathNotSensitiveSafe,
    hasRestrictedClientRoots,
    getEffectiveDefaultWorkspace,
    localMemorySafe,
    memorySync
  } = ctx;
  const config = new Proxy({}, { get: (_, prop) => getConfig()?.[prop] });
  const resolveDefaultWs = () => (typeof getEffectiveDefaultWorkspace === "function" ? getEffectiveDefaultWorkspace() : DEFAULT_WORKSPACE);
  const isPrivilegedClient = !requestClientId || requestClientId === "local" || requestClientId === "stdio";

  function canAccessTask(task) {
    if (!task) return false;
    if (!isPrivilegedClient && task.requestedBy !== requestClientId) {
      return false;
    }
    if (typeof hasRestrictedClientRoots === "function" && hasRestrictedClientRoots({ workspacePath: true }) && task.cwd) {
      try {
        resolvePathSafe(task.cwd);
      } catch {
        return false;
      }
    }
    return true;
  }

  function isPathContainedInDir(targetPath, parentDir) {
    try {
      const realParent = fs.realpathSync(parentDir);
      const realTarget = fs.realpathSync(targetPath);
      const isCaseInsens = process.platform === "win32" || process.platform === "darwin";
      const pNorm = isCaseInsens ? realParent.toLowerCase() : realParent;
      const tNorm = isCaseInsens ? realTarget.toLowerCase() : realTarget;
      return tNorm === pNorm || tNorm.startsWith(pNorm.endsWith(path.sep) ? pNorm : pNorm + path.sep);
    } catch {
      return false;
    }
  }

  // 5. List all Antigravity conversations on this machine
  server.tool(
    "list_antigravity_conversations",
    "List recent Antigravity conversations stored on this machine (IDs and last modified times).",
    {
      limit: z.number().int().min(1).max(50).optional().default(20)
    },
    async ({ limit }) => {
      audit("list_antigravity_conversations", { limit });
      if (typeof hasRestrictedClientRoots === "function" && hasRestrictedClientRoots()) {
        resolvePathSafe(BRAIN_DIR);
      }
      if (!fs.existsSync(BRAIN_DIR)) {
        return { content: [{ type: "text", text: `Brain dir not found: ${BRAIN_DIR}` }], isError: true };
      }
      const dirs = fs.readdirSync(BRAIN_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.isSymbolicLink() && /^[0-9a-f-]{36}$/i.test(d.name))
        .map((d) => {
          const full = path.join(BRAIN_DIR, d.name);
          try {
            const stat = fs.statSync(full);
            const hasTranscript = fs.existsSync(path.join(full, ".system_generated", "logs", "transcript.jsonl"));
            return { id: d.name, updatedAt: stat.mtime.toISOString(), hasTranscript };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
      return { content: [{ type: "text", text: JSON.stringify(dirs, null, 2) }] };
    }
  );

  // 6. Read any Antigravity conversation transcript
  server.tool(
    "read_conversation_transcript",
    "Read the latest messages/steps from a specific Antigravity conversation transcript.",
    {
      conversationId: z.string().describe("UUID of the Antigravity conversation"),
      tailLines: z.number().int().min(1).max(60).optional().default(15)
    },
    async ({ conversationId, tailLines }) => {
      audit("read_conversation_transcript", { conversationId, tailLines });
      if (!isValidTaskId(conversationId)) {
        return { content: [{ type: "text", text: `Invalid conversationId: ${conversationId}` }], isError: true };
      }
      const convDir = path.join(BRAIN_DIR, conversationId);
      const p = path.join(convDir, ".system_generated", "logs", "transcript.jsonl");
      if (typeof hasRestrictedClientRoots === "function" && hasRestrictedClientRoots()) {
        resolvePathSafe(p);
      } else if (typeof assertPathNotSensitiveSafe === "function") {
        assertPathNotSensitiveSafe(p);
      }
      if (typeof isSensitivePathSafe === "function" && isSensitivePathSafe(p)) {
        return { content: [{ type: "text", text: "Access denied: conversation transcript is inside a blocked sensitive path." }], isError: true };
      }
      if (!fs.existsSync(p)) {
        return { content: [{ type: "text", text: `Transcript not found: ${p}` }], isError: true };
      }
      if (fs.lstatSync(convDir).isSymbolicLink() || fs.lstatSync(p).isSymbolicLink() || !isPathContainedInDir(p, BRAIN_DIR)) {
        return { content: [{ type: "text", text: "Refusing to read symbolic-linked conversation transcript." }], isError: true };
      }
      const lines = readTailLinesSafe(p, tailLines);
      const joined = lines.join("\n");
      const maxOut = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
      const out = joined.length > maxOut ? joined.slice(-maxOut) : joined;
      return { content: [{ type: "text", text: out }] };
    }
  );

  // 7. Dispatch task asynchronously to Antigravity (agy.exe) with full permissions (Plan B for heavy GUI & coding)
  server.tool(
    "dispatch_antigravity",
    "Dispatch a task asynchronously to local Antigravity (agy.exe). Automatically omits conflicting --effort when the selected model already embeds an effort suffix (e.g. -medium), and falls back from --mode auto to accept-edits on Windows builds without sandbox support. Note: mode='plan' exits after generating a plan (use accept-edits for autonomous execution).",
    {
      prompt: z.string().describe("Clear task instruction for Antigravity"),
      workspaceDir: z.string().optional().describe("Target project directory"),
      tier: z.enum(["standard", "heavy"]).optional().default("standard").describe("standard = config.agyStandardModel; heavy = config.agyHeavyModel"),
      model: z.string().optional().describe("Optional explicit Antigravity model ID override"),
      mode: z.enum(["plan", "accept-edits", "auto"]).optional().default(supportsWindowsSandbox() ? "auto" : "accept-edits").describe("Execution mode ('accept-edits' recommended on Win10; 'plan' stops after outputting a plan)"),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional().describe("Optional reasoning effort (auto-omitted if model name already ends with an effort suffix)"),
      fullPermissions: z.boolean().optional().default(true).describe("Pass --dangerously-skip-permissions for autonomous execution"),
      conversationId: z.string().optional().describe("Optional conversation ID to resume"),
      timeoutSec: z.number().int().min(30).max(1800).optional().default(600).describe("Max runtime before automatic process-tree termination (default 600s)")
    },
    async ({ prompt, workspaceDir, tier, model, mode, effort, fullPermissions, conversationId, timeoutSec }) => {
      const reg = buildAgentRegistry();
      if (reg?.entries?.agy && !reg.entries.agy.enabled) {
        return { content: [{ type: "text", text: "[dispatch_antigravity] Agent 'agy' is disabled in config.json -> agents.agy.enabled." }], isError: true };
      }
      if (conversationId && !isValidTaskId(conversationId)) {
        return { content: [{ type: "text", text: `Invalid conversationId: ${conversationId}` }], isError: true };
      }
      const resolvedDir = resolvePathSafe(workspaceDir || resolveDefaultWs());
      if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
        return { content: [{ type: "text", text: `Workspace directory not found or not a directory: ${resolvedDir}` }], isError: true };
      }
      const liveCfg = readFreshConfigSafe();
      audit("dispatch_antigravity", { workspaceDir: resolvedDir, tier, model: model || "(cfg)", mode, effort: effort || null, conversationId, timeoutSec, prompt: prompt.slice(0, 200) });
      return await launchAntigravityTask({
        prompt,
        workspaceDir: resolvedDir,
        tier,
        model,
        mode,
        effort,
        fullPermissions,
        conversationId,
        timeoutSec,
        liveCfg,
        agyBinOverride: reg?.entries?.agy?.command,
        envOverride: reg?.entries?.agy?.env
      });
    }
  );

  // 8. Dispatch task asynchronously to official Gemini CLI (supports both Google OAuth and API key)
  server.tool(
    "dispatch_gemini_cli",
    "Dispatch a task asynchronously to local official Gemini CLI (supports Google OAuth login or GEMINI_API_KEY via geminiCliAuthMode='auto'|'oauth'|'api_key', with automatic JS bundle resolution and timeout circuit-breaker).",
    {
      prompt: z.string().describe("Prompt for Gemini CLI"),
      workspaceDir: z.string().optional(),
      model: z.string().optional().describe("Optional Gemini model override (e.g. gemini-3.5-flash-lite)"),
      timeoutSec: z.number().int().min(15).max(900).optional().default(180).describe("Max runtime before automatic process-tree termination (default 180s)")
    },
    async ({ prompt, workspaceDir, model, timeoutSec }) => {
      const reg = buildAgentRegistry();
      if (reg?.entries?.gemini && !reg.entries.gemini.enabled) {
        return { content: [{ type: "text", text: "[dispatch_gemini_cli] Agent 'gemini' is disabled in config.json -> agents.gemini.enabled." }], isError: true };
      }
      const resolvedDir = resolvePathSafe(workspaceDir || resolveDefaultWs());
      if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
        return { content: [{ type: "text", text: `Workspace directory not found or not a directory: ${resolvedDir}` }], isError: true };
      }
      const liveCfg = readFreshConfigSafe();
      audit("dispatch_gemini_cli", { workspaceDir: resolvedDir, model: model || liveCfg.geminiCliDefaultModel || "(cli-default)", timeoutSec, prompt: prompt.slice(0, 200) });
      return await launchGeminiCliTask({
        prompt,
        workspaceDir: resolvedDir,
        model,
        timeoutSec,
        liveCfg,
        binOverride: reg?.entries?.gemini?.command,
        envOverride: reg?.entries?.gemini?.env
      });
    }
  );

  // 8b. Pluggable user-selectable multi-agent dispatcher (Claude Code, Codex, Cline, OpenCode, Aider, DSH, Antigravity, Gemini CLI, or any custom CLI in config.json)
  server.tool(
    "dispatch_agent",
    "Dispatch async tasks to local CLI agents the user enabled in config.json 'agents' (claude, codex, cline, opencode, aider, dsh, agy, gemini, custom). action: list | run | list_skills | read_skill.",
    {
      action: z.enum(["list", "run", "list_skills", "read_skill"]).default("list").describe("'list' agents, 'run' an async task, 'list_skills' local SKILL.md skills, 'read_skill' by skill name"),
      agent: z.string().optional().describe("Agent ID from action='list' (required when action='run'); skill name when action='read_skill'"),
      prompt: z.string().optional().describe("Task prompt for the agent (required when action='run')"),
      workspaceDir: z.string().optional().describe("Target workspace directory"),
      model: z.string().optional().describe("Optional model override for the chosen agent"),
      timeoutSec: z.number().int().min(15).max(1800).optional().describe("Optional timeout override in seconds"),
      extraArgs: z.array(z.string()).max(12).optional().describe("Optional extra CLI flags (only honored when allowExtraArgs=true for that agent in config.json)")
    },
    async ({ action, agent, prompt, workspaceDir, model, timeoutSec, extraArgs }) => {
      if (action === "list_skills" || action === "read_skill") {
        const restrictedClient = typeof hasRestrictedClientRoots === "function" && hasRestrictedClientRoots();
        const rawSkills = collectLocalSkills(readFreshConfigSafe()).filter((s) => {
          if (!restrictedClient) return true;
          try { resolvePathSafe(s.path); return true; } catch { return false; }
        });
        const deriveSourceLabel = (srcDir) => {
          const norm = String(srcDir || "").replace(/\\/g, "/").replace(/\/+$/, "");
          const parts = norm.split("/").filter(Boolean);
          if (parts.length >= 2 && parts[parts.length - 1].toLowerCase() === "skills") {
            return parts[parts.length - 2];
          }
          return parts[parts.length - 1] || "local";
        };
        const skills = rawSkills.map((s) => {
          const sourceLabel = deriveSourceLabel(s.source);
          return { ...s, sourceLabel, id: `${sourceLabel}/${s.name}` };
        });
        if (action === "list_skills") {
          audit("dispatch_agent", { action, count: skills.length });
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                ok: true,
                count: skills.length,
                skills: skills.map(({ id, name, sourceLabel, description, path: p }) => ({ id, name, source: sourceLabel, description, path: p }))
              }, null, 2)
            }]
          };
        }
        const wantedRaw = String(agent || prompt || "").trim();
        const wanted = wantedRaw.toLowerCase();
        const wantedColon = wanted.replace(":", "/");
        audit("dispatch_agent", { action, skill: wanted });
        const exactNameMatches = wanted ? skills.filter((s) => s.name.toLowerCase() === wanted) : [];
        const hit = wanted
          ? (
            skills.find((s) => s.id.toLowerCase() === wanted || s.id.toLowerCase() === wantedColon) ||
            skills.find((s) => s.path.toLowerCase() === wanted) ||
            exactNameMatches[0] ||
            skills.find((s) => s.id.toLowerCase().includes(wanted) || s.name.toLowerCase().includes(wanted))
          )
          : null;
        if (!hit) {
          return { content: [{ type: "text", text: `Skill '${wanted}' not found. Call dispatch_agent(action='list_skills') first.` }], isError: true };
        }
        let realSkillPath = hit.path;
        try {
          if (fs.lstatSync(hit.path).isSymbolicLink() || !isPathContainedInDir(hit.path, hit.source)) {
            return { content: [{ type: "text", text: "Refusing to read symbolic-linked SKILL.md." }], isError: true };
          }
          realSkillPath = fs.realpathSync(hit.path);
          if (typeof isSensitivePathSafe === "function" && isSensitivePathSafe(realSkillPath)) {
            return { content: [{ type: "text", text: "Access denied: skill file is inside a blocked sensitive path." }], isError: true };
          }
        } catch (err) {
          return { content: [{ type: "text", text: `Skill file unreadable: ${err?.message || err}` }], isError: true };
        }
        if (path.basename(realSkillPath).toLowerCase() !== "skill.md") {
          return { content: [{ type: "text", text: "Invalid SKILL.md target." }], isError: true };
        }
        const body = fs.readFileSync(realSkillPath, "utf8");
        const cap = 16000;
        const altMatches = exactNameMatches.length > 1 && exactNameMatches[0] === hit
          ? exactNameMatches.slice(1).map((s) => s.id)
          : [];
        const disambigNote = altMatches.length
          ? `Note: Multiple skills share name '${hit.name}'. Other matches: ${altMatches.join(", ")} (pass id like '${altMatches[0]}' to select).\n`
          : "";
        return { content: [{ type: "text", text: `Skill: ${hit.id}\nPath: ${hit.path}\n${disambigNote}\n${body.length > cap ? body.slice(0, cap) + "\n...[truncated; use read_file for the rest]" : body}` }] };
      }
      const { liveCfg, entries } = buildAgentRegistry();
      if (action === "list") {
        audit("dispatch_agent", { action: "list" });
        const enabledAgents = [];
        const detectedNotEnabled = [];
        const notInstalled = [];
        for (const a of Object.values(entries)) {
          const summary = {
            id: a.id,
            label: a.label,
            description: a.description,
            installed: a.installed,
            custom: a.custom,
            command: a.resolvedCommand || a.command,
            defaultModel: a.defaultModel || "(cli default)",
            timeoutSec: a.timeoutSec
          };
          if (a.enabled) enabledAgents.push(summary);
          else if (a.installed) detectedNotEnabled.push(summary);
          else notInstalled.push({ id: a.id, label: a.label });
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              enabledAgents,
              detectedNotEnabled,
              notInstalled,
              hint: "Users choose which local CLI agents to enable via config.json ('agents.<id>.enabled = true') or by running scripts/setup.ps1 -EnableAgents <ids>. Any custom CLI can also be added under config.json -> agents."
            }, null, 2)
          }]
        };
      }

      const agentId = String(agent || "").trim();
      if (!agentId) {
        return { content: [{ type: "text", text: "agent is required when action='run'. Call dispatch_agent(action='list') first." }], isError: true };
      }
      if (!prompt || !prompt.trim()) {
        return { content: [{ type: "text", text: "prompt is required when action='run'." }], isError: true };
      }
      const entry = Object.hasOwn(entries, agentId) ? entries[agentId] : null;
      if (!entry) {
        const known = Object.keys(entries).join(", ");
        return { content: [{ type: "text", text: `Unknown agent '${agentId}'. Available IDs: ${known}. Add custom agents under config.json -> agents.` }], isError: true };
      }
      if (!entry.enabled) {
        return {
          content: [{
            type: "text",
            text: `Agent '${agentId}' (${entry.label}) is currently disabled in config.json (installed=${entry.installed}). Enable it by setting agents.${agentId}.enabled = true in config.json or running scripts/setup.ps1 -EnableAgents ${agentId}.`
          }],
          isError: true
        };
      }

      const resolvedDir = resolvePathSafe(workspaceDir || resolveDefaultWs());
      if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
        return { content: [{ type: "text", text: `Workspace directory not found or not a directory: ${resolvedDir}` }], isError: true };
      }
      const effectiveTimeout = timeoutSec || entry.timeoutSec || 300;
      const resolvedModel = (model && model.trim()) || entry.defaultModel || "";
      audit("dispatch_agent", { action: "run", agent: agentId, workspaceDir: resolvedDir, model: resolvedModel || "(default)", timeoutSec: effectiveTimeout, prompt: prompt.slice(0, 200) });

      if (entry.builtinRunner === "agy") {
        return await launchAntigravityTask({ prompt, workspaceDir: resolvedDir, model: resolvedModel || undefined, timeoutSec: effectiveTimeout, liveCfg, agyBinOverride: entry.command, envOverride: entry.env });
      }
      if (entry.builtinRunner === "gemini") {
        return await launchGeminiCliTask({ prompt, workspaceDir: resolvedDir, model: resolvedModel || undefined, timeoutSec: effectiveTimeout, liveCfg, binOverride: entry.command, envOverride: entry.env });
      }

      if (!entry.resolvedCommand) {
        return {
          content: [{ type: "text", text: `Agent '${agentId}' executable not found (${entry.command}). Install it or set agents.${agentId}.command in config.json.` }],
          isError: true
        };
      }

      const target = resolveCmdShimTarget(entry.resolvedCommand);
      const callerExtra = (entry.allowExtraArgs && Array.isArray(extraArgs)) ? extraArgs : [];
      const isRawCmdShim = target.unwrapped === "direct" && /\.(cmd|bat)$/i.test(target.exe);
      if (isRawCmdShim) {
        const cmdMetaRe = /[&|<>^%!\r\n"]/;
        if (resolvedModel && cmdMetaRe.test(resolvedModel)) {
          return { content: [{ type: "text", text: `[dispatch_agent security] Refused model containing cmd.exe metacharacters for raw .cmd/.bat shim "${agentId}".` }], isError: true };
        }
        for (const a of callerExtra) {
          if (cmdMetaRe.test(String(a))) {
            return { content: [{ type: "text", text: `[dispatch_agent security] Refused extraArgs containing cmd.exe metacharacters for raw .cmd/.bat shim "${agentId}".` }], isError: true };
          }
        }
      }
      // cmd.exe cannot carry newlines and interprets &|<>^%!"; sanitize only for un-unwrappable .cmd/.bat shims
      const safePrompt = isRawCmdShim ? prompt.replace(/\r?\n+/g, " ").replace(/[&|<>^%!"]/g, " ") : prompt;
      const finalArgs = expandAgentArgs(entry.args, {
        prompt: safePrompt,
        cwd: resolvedDir,
        model: resolvedModel,
        modelFlag: entry.modelFlag,
        extraArgs: [...entry.extraArgs, ...callerExtra]
      });

      const isWin = process.platform === "win32";
      const childEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (k.toUpperCase().startsWith("GEMINI_HUB_")) continue;
        if (v !== undefined) childEnv[k] = v;
      }
      for (const [k, v] of Object.entries(target.env || {})) {
        if (v !== undefined && v !== null) childEnv[k] = String(v);
      }
      const hasEnvKey = (name) => Object.keys(childEnv).some((k) => (isWin ? k.toUpperCase() === name.toUpperCase() : k === name) && childEnv[k]);
      if (entry.injectProxy) {
        const proxy = await detectProxyUrl();
        if (proxy && !hasEnvKey("HTTPS_PROXY")) childEnv.HTTPS_PROXY = proxy;
        if (proxy && !hasEnvKey("HTTP_PROXY")) childEnv.HTTP_PROXY = proxy;
      }
      for (const k of entry.stripEnv) {
        if (isWin) {
          const targetUpper = String(k).toUpperCase();
          for (const existing of Object.keys(childEnv)) {
            if (existing.toUpperCase() === targetUpper) delete childEnv[existing];
          }
        } else {
          delete childEnv[k];
        }
      }
      for (const [k, v] of Object.entries(entry.env)) {
        if (v === undefined || v === null) continue;
        if (isWin) {
          const targetUpper = k.toUpperCase();
          for (const existing of Object.keys(childEnv)) {
            if (existing !== k && existing.toUpperCase() === targetUpper) delete childEnv[existing];
          }
        }
        childEnv[k] = String(v);
      }
      { const pk = Object.keys(childEnv).find((k) => k.toLowerCase() === "path") || "PATH"; childEnv[pk] = mergeFreshPath(childEnv[pk] || ""); }

      const safePrefix = `ag_${agentId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "cli"}`;
      const task = spawnAsyncJob({
        prefix: safePrefix,
        exe: target.exe,
        args: [...target.argsPrefix, ...finalArgs],
        cwd: resolvedDir,
        label: `[${agentId}${resolvedModel ? `:${resolvedModel}` : ""}] ${prompt.slice(0, 85)}`,
        shell: false,
        env: childEnv,
        replaceEnv: true,
        timeoutMs: effectiveTimeout * 1000
      });
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            taskId: task.id,
            agent: agentId,
            label: entry.label,
            status: "running",
            model: resolvedModel || "(cli default)",
            timeoutSec: effectiveTimeout,
            unwrappedMode: target.unwrapped,
            ...(isRawCmdShim && safePrompt !== prompt ? { promptSanitized: "Newlines/double quotes were flattened because this agent is launched through a .cmd shim." } : {}),
            workspaceDir: resolvedDir,
            tip: "Call wait_task(taskId) or get_task_status(taskId) to inspect progress/output."
          }, null, 2)
        }]
      };
    }
  );

  // 9. Check async task status & output (supports incremental stdoutOffset/stderrOffset)
  server.tool(
    "get_task_status",
    "Get live status and output of any async task. Supports incremental stdoutOffset/stderrOffset to avoid repeating prior logs.",
    {
      taskId: z.string().describe("Task ID returned by dispatch_* / run_shell(asyncMode=true) / run_script(asyncMode=true) / cocos_build"),
      raw: z.boolean().optional().default(false).describe("If true, return uncompacted stdout/stderr"),
      stdoutOffset: z.number().int().min(0).optional().default(0).describe("Pass previous nextStdoutOffset to read only new output"),
      stderrOffset: z.number().int().min(0).optional().default(0).describe("Pass previous nextStderrOffset to read only new errors")
    },
    async ({ taskId, raw, stdoutOffset, stderrOffset }) => {
      audit("get_task_status", { taskId, raw, stdoutOffset, stderrOffset });
      const task = loadTask(taskId);
      if (!task || !canAccessTask(task)) return { content: [{ type: "text", text: `Task not found: ${taskId}` }], isError: true };
      const outSlice = sliceIncremental(task.stdoutTail, task.stdoutTotalChars, stdoutOffset);
      const errSlice = sliceIncremental(task.stderrTail, task.stderrTotalChars, stderrOffset);
      const outRaw = outSlice.text || (stdoutOffset > 0 ? "" : "(no stdout yet)");
      const errRaw = errSlice.text || "";
      const outCompact = raw || stdoutOffset > 0 ? { compacted: false, text: outRaw } : compactLogSafe(outRaw, { maxChars: 6000 });
      const errCompact = raw || stderrOffset > 0 ? { compacted: false, text: errRaw } : compactLogSafe(errRaw, { maxChars: 3000 });

      let gitChanges = null;
      if (task.status !== "running" && task.cwd && fs.existsSync(path.join(task.cwd, ".git"))) {
        try {
          const { stdout } = await execFileAsync("git", ["-C", task.cwd, "status", "--short"], { timeout: 5000 });
          const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
          gitChanges = lines.length ? lines.slice(0, 20) : [];
        } catch {}
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            id: task.id,
            status: task.status,
            cwd: task.cwd,
            startedAt: task.startedAt,
            finishedAt: task.finishedAt,
            exitCode: task.exitCode,
            nextStdoutOffset: outSlice.nextOffset,
            nextStderrOffset: errSlice.nextOffset,
            firstStdoutOffset: outSlice.firstOffset,
            firstStderrOffset: errSlice.firstOffset,
            stdoutDroppedBeforeOffset: outSlice.droppedBeforeTail,
            stderrDroppedBeforeOffset: errSlice.droppedBeforeTail,
            compacted: Boolean(outCompact.compacted || errCompact.compacted),
            ...(outCompact.compacted || errCompact.compacted ? { fullLogHint: `Retained output tail saved in tasks/${task.id}.json (or call get_task_status with raw=true).` } : {}),
            ...(gitChanges !== null ? { gitChanges } : {}),
            output: outCompact.text,
            errors: errCompact.text
          }, null, 2)
        }]
      };
    }
  );

  // 10. List recent tasks (sorted by startedAt / mtimeMs descending, with optional filters)
  server.tool(
    "list_tasks",
    "List recent background tasks dispatched through this hub, sorted newest-first by start time (never truncated alphabetically). Supports optional status, prefix, and limit filters.",
    {
      limit: z.number().int().min(1).max(100).optional().default(20).describe("Max number of recent tasks to return (default 20)"),
      status: z.enum(["all", "running", "done", "failed", "cancelled", "timeout", "orphaned"]).optional().default("all").describe("Optional task status filter"),
      prefix: z.string().optional().describe("Optional task ID prefix filter (e.g. 'cocos', 'agy', 'gcli', 'sh', 'script')")
    },
    async ({ limit, status, prefix }) => {
      audit("list_tasks", { limit, status, prefix: prefix || null });
      const normPrefix = prefix ? prefix.trim().toLowerCase() : "";
      const records = [];
      for (const f of fs.readdirSync(TASKS_DIR)) {
        if (!f.endsWith(".json")) continue;
        const full = path.join(TASKS_DIR, f);
        try {
          const stat = fs.statSync(full);
          const diskTask = JSON.parse(fs.readFileSync(full, "utf8"));
          const liveTask = reconcileTaskIfDead(tasks.get(diskTask.id) || diskTask);
          if (!canAccessTask(liveTask)) continue;
          if (status !== "all" && liveTask.status !== status) continue;
          if (normPrefix) {
            const idLower = String(liveTask.id || "").toLowerCase();
            const agentLower = String(liveTask.agent || "").toLowerCase();
            if (
              !idLower.startsWith(`${normPrefix}_`) &&
              !idLower.startsWith(normPrefix) &&
              !idLower.startsWith(`ag_${normPrefix}`) &&
              agentLower !== normPrefix
            ) continue;
          }
          const sortTs = Date.parse(liveTask.startedAt || "") || stat.mtimeMs || 0;
          records.push({ sortTs, task: liveTask });
        } catch {}
      }
      records.sort((a, b) => b.sortTs - a.sortTs);
      const summary = records.slice(0, limit).map(({ task: t }) => ({
        id: t.id,
        status: t.status,
        exitCode: t.exitCode ?? null,
        startedAt: t.startedAt,
        finishedAt: t.finishedAt ?? null,
        cwd: t.cwd,
        label: t.label
      }));
      return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
    }
  );

  // 11. Cancel a running async task
  server.tool(
    "cancel_task",
    "Cancel/terminate a running background task (and its child process tree) by taskId.",
    {
      taskId: z.string().describe("Task ID returned by dispatch_* / run_shell(asyncMode=true) / run_script(asyncMode=true) / cocos_build")
    },
    async ({ taskId }) => {
      audit("cancel_task", { taskId });
      let task = loadTask(taskId);
      if (!task || !canAccessTask(task)) {
        return { content: [{ type: "text", text: `Task not found: ${taskId}` }], isError: true };
      }
      if (task.status !== "running") {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ ok: true, id: task.id, status: task.status, note: "Task is not running." }, null, 2)
          }]
        };
      }

      const cancel = activeTaskCancels.get(taskId);
      let note;
      let killed = false;
      if (!cancel) {
        note = "This instance does not own the task. Cancellation was not attempted.";
      } else {
        const result = await cancel();
        killed = result.killed;
        if (result.requested) {
          // The owning close/finally handler persists the terminal state.
          const deadline = Date.now() + 3500;
          while (task.status === "running" && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 50));
            const refreshed = loadTask(taskId);
            if (refreshed) task = refreshed;
          }
        } else {
          const refreshed = loadTask(taskId);
          if (refreshed) task = refreshed;
        }
        if (task.status !== "cancelled") note = "Cancellation was not confirmed.";
      }
      const ok = task.status === "cancelled";
      return {
        isError: !ok,
        content: [{ type: "text", text: JSON.stringify({
          ok, id: task.id, pid: task.pid, status: task.status, killed: ok && killed, note
        }, null, 2) }]
      };
    }
  );

  server.tool(
    "local_memory",
    "Share project memory with local Antigravity MEMORY.md + MEMORY.gemini.md (bounded read returning newest tail by default to protect context, keyword search, or guarded append <=10 lines).",
    {
      action: z.enum(["read", "search", "append"]).default("read"),
      query: z.string().optional().describe("Keyword for action='search'"),
      entry: z.string().optional().describe("Concise note (<=10 lines) for action='append'"),
      maxChars: z.number().int().min(1000).max(48000).optional().default(12000).describe("Max chars returned for action='read' (default 12000; keeps newest tail)"),
      tailLines: z.number().int().min(0).max(500).optional().default(0).describe("Optional newest line limit per memory file for action='read' (0 = auto by maxChars)")
    },
    async ({ action, query, entry, maxChars, tailLines }) => {
      audit("local_memory", { action, query: query?.slice(0, 80), entryLen: entry?.length || 0, maxChars, tailLines });
      try {
        const { memoryPath, sidecarPath, handoffPath } = getMemoryPaths();
        if (typeof hasRestrictedClientRoots === "function" && hasRestrictedClientRoots()) {
          resolvePathSafe(memoryPath);
          resolvePathSafe(sidecarPath);
          if (handoffPath) resolvePathSafe(handoffPath);
        } else if (typeof assertPathNotSensitiveSafe === "function") {
          assertPathNotSensitiveSafe(memoryPath);
          assertPathNotSensitiveSafe(sidecarPath);
          if (handoffPath) assertPathNotSensitiveSafe(handoffPath);
        }
        if (typeof isSensitivePathSafe === "function" && (isSensitivePathSafe(memoryPath) || isSensitivePathSafe(sidecarPath) || (handoffPath && isSensitivePathSafe(handoffPath)))) {
          return { content: [{ type: "text", text: "[local_memory security] Access denied: memory path is inside a blocked sensitive path." }], isError: true };
        }
        const res = localMemorySafe({
          action,
          query,
          entry,
          memoryPath,
          sidecarPath,
          handoffPath,
          authorLabel: requestClientId,
          maxMainLines: 100,
          maxChars,
          tailLines
        });
        if (action === "append") {
          memorySync.markMemoryWrittenBy(requestClientId);
        }
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[local_memory error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 38. Blocking wait for single or multiple async tasks (supports incremental offsets, sendInput, and taskIds[] any/all)
  server.tool(
    "wait_task",
    "Wait up to maxWaitSec (default 45s) for one async task (taskId) OR multiple async tasks (taskIds[], waitMode='any'|'all') to finish. Supports optional sendInput (single-task stdin) and incremental stdoutOffset/stderrOffset.",
    {
      taskId: z.string().optional().describe("Single Task ID returned by dispatch_* / run_shell(asyncMode=true) / run_script(asyncMode=true) / cocos_build"),
      taskIds: z.array(z.string()).min(1).max(10).optional().describe("Multiple Task IDs to wait on in a single call"),
      waitMode: z.enum(["any", "all"]).optional().default("any").describe("For taskIds[]: 'any' returns as soon as any task completes; 'all' waits until all tasks finish or maxWaitSec elapses"),
      maxWaitSec: z.number().int().min(1).max(55).optional().default(45).describe("Max seconds to wait before returning progress"),
      pollMs: z.number().int().min(200).max(5000).optional().default(1000),
      raw: z.boolean().optional().default(false),
      stdoutOffset: z.number().int().min(0).optional().default(0),
      stderrOffset: z.number().int().min(0).optional().default(0),
      offsets: z.record(z.string(), z.object({
        stdoutOffset: z.number().int().min(0).optional(),
        stderrOffset: z.number().int().min(0).optional()
      })).optional().describe("Optional per-task incremental offsets keyed by taskId for taskIds[] batch polling"),
      sendInput: z.string().optional().describe("Optional text to write to a single running task's stdin before waiting (include \\n if needed)")
    },
    async ({ taskId, taskIds, waitMode, maxWaitSec, pollMs, raw, stdoutOffset, stderrOffset, offsets, sendInput }, extra) => {
      const hasMulti = Array.isArray(taskIds) && taskIds.length > 0;
      if (!taskId && !hasMulti) {
        return { content: [{ type: "text", text: "Either taskId or taskIds[] is required." }], isError: true };
      }

      const started = Date.now();
      const deadline = started + maxWaitSec * 1000;

      // Multi-task batch wait path
      if (hasMulti) {
        const mergedIds = [...new Set([...(taskId ? [taskId] : []), ...taskIds])];
        audit("wait_task", { taskIds: mergedIds, waitMode, maxWaitSec });

        const readAll = () => mergedIds.map((id) => {
          const t = loadTask(id);
          return { id, task: canAccessTask(t) ? t : null };
        });
        let snapshots = readAll();
        const isDone = (list) => {
          const existing = list.filter((x) => x.task);
          if (existing.length === 0) return true;
          if (waitMode === "all") return existing.every((x) => x.task.status !== "running");
          return existing.some((x) => x.task.status !== "running");
        };

        while (!isDone(snapshots) && Date.now() < deadline) {
          if (extra?._meta?.progressToken !== undefined && typeof extra?.sendNotification === "function") {
            const elapsed = Math.round((Date.now() - started) / 1000);
            try {
              await extra.sendNotification({
                method: "notifications/progress",
                params: { progressToken: extra._meta.progressToken, progress: elapsed, total: maxWaitSec, message: `Waiting for ${mergedIds.length} task(s)... (${elapsed}s)` }
              });
            } catch {}
          }
          await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(50, deadline - Date.now()))));
          snapshots = readAll();
        }

        const perOutChars = Math.max(1200, Math.floor(8000 / mergedIds.length));
        const perErrChars = Math.max(600, Math.floor(3500 / mergedIds.length));
        const completedIds = [];
        const runningIds = [];
        const missingIds = [];
        const taskSummaries = [];

        for (const { id, task } of snapshots) {
          if (!task) {
            missingIds.push(id);
            taskSummaries.push({ id, found: false, status: "not_found" });
            continue;
          }
          if (task.status === "running") runningIds.push(id);
          else completedIds.push(id);

          const taskOffsets = offsets?.[id] || {};
          const reqOutOffset = Number(taskOffsets.stdoutOffset ?? stdoutOffset ?? 0) || 0;
          const reqErrOffset = Number(taskOffsets.stderrOffset ?? stderrOffset ?? 0) || 0;
          const outSlice = sliceIncremental(task.stdoutTail, task.stdoutTotalChars, reqOutOffset);
          const errSlice = sliceIncremental(task.stderrTail, task.stderrTotalChars, reqErrOffset);
          const outRaw = outSlice.text || (reqOutOffset > 0 ? "" : "(no stdout yet)");
          const errRaw = errSlice.text || "";
          const outCompact = raw || reqOutOffset > 0 ? { compacted: false, text: outRaw } : compactLogSafe(outRaw, { maxChars: perOutChars });
          const errCompact = raw || reqErrOffset > 0 ? { compacted: false, text: errRaw } : compactLogSafe(errRaw, { maxChars: perErrChars });
          taskSummaries.push({
            id: task.id,
            status: task.status,
            exitCode: task.exitCode,
            cwd: task.cwd,
            startedAt: task.startedAt,
            finishedAt: task.finishedAt,
            nextStdoutOffset: outSlice.nextOffset,
            nextStderrOffset: errSlice.nextOffset,
            firstStdoutOffset: outSlice.firstOffset,
            firstStderrOffset: errSlice.firstOffset,
            stdoutDroppedBeforeOffset: outSlice.droppedBeforeTail,
            stderrDroppedBeforeOffset: errSlice.droppedBeforeTail,
            compacted: Boolean(outCompact.compacted || errCompact.compacted),
            output: outCompact.text,
            errors: errCompact.text
          });
        }

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              waitMode,
              waitedSec: Math.round((Date.now() - started) / 1000),
              allFinished: runningIds.length === 0 && missingIds.length === 0,
              completedIds,
              runningIds,
              ...(missingIds.length ? { missingIds } : {}),
              ...(typeof sendInput === "string" && sendInput.length > 0 ? { sendInputIgnored: "sendInput is only supported when waiting on a single taskId (ignored in taskIds[] batch mode)." } : {}),
              tasks: taskSummaries
            }, null, 2)
          }]
        };
      }

      // Single-task backward-compatible wait path
      audit("wait_task", { taskId, maxWaitSec, hasInput: Boolean(sendInput) });
      let task = loadTask(taskId);
      if (!task || !canAccessTask(task)) {
        return { content: [{ type: "text", text: `Task not found: ${taskId}` }], isError: true };
      }
      let inputSent = false;
      if (typeof sendInput === "string" && sendInput.length > 0) {
        const child = taskProcesses.get(taskId);
        if (child && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          try {
            child.stdin.write(sendInput);
            inputSent = true;
          } catch {}
        }
      }
      while (task && task.status === "running" && Date.now() < deadline) {
        if (extra?._meta?.progressToken !== undefined && typeof extra?.sendNotification === "function") {
          const elapsed = Math.round((Date.now() - started) / 1000);
          try {
            await extra.sendNotification({
              method: "notifications/progress",
              params: { progressToken: extra._meta.progressToken, progress: elapsed, total: maxWaitSec, message: `Waiting for task ${taskId}... (${elapsed}s)` }
            });
          } catch {}
        }
        await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(50, deadline - Date.now()))));
        task = loadTask(taskId);
      }
      if (!task) {
        return { content: [{ type: "text", text: `Task disappeared while waiting: ${taskId}` }], isError: true };
      }
      const outSlice = sliceIncremental(task.stdoutTail, task.stdoutTotalChars, stdoutOffset);
      const errSlice = sliceIncremental(task.stderrTail, task.stderrTotalChars, stderrOffset);
      const outRaw = outSlice.text || (stdoutOffset > 0 ? "" : "(no stdout yet)");
      const errRaw = errSlice.text || "";
      const outCompact = raw || stdoutOffset > 0 ? { compacted: false, text: outRaw } : compactLogSafe(outRaw, { maxChars: 6000 });
      const errCompact = raw || stderrOffset > 0 ? { compacted: false, text: errRaw } : compactLogSafe(errRaw, { maxChars: 3000 });

      let gitChanges = null;
      if (task.status !== "running" && task.cwd && fs.existsSync(path.join(task.cwd, ".git"))) {
        try {
          const { stdout } = await execFileAsync("git", ["-C", task.cwd, "status", "--short"], { timeout: 5000 });
          const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
          gitChanges = lines.length ? lines.slice(0, 20) : [];
        } catch {}
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            id: task.id,
            status: task.status,
            waitedSec: Math.round((Date.now() - started) / 1000),
            ...(typeof sendInput === "string" ? { inputSent } : {}),
            cwd: task.cwd,
            startedAt: task.startedAt,
            finishedAt: task.finishedAt,
            exitCode: task.exitCode,
            nextStdoutOffset: outSlice.nextOffset,
            nextStderrOffset: errSlice.nextOffset,
            firstStdoutOffset: outSlice.firstOffset,
            firstStderrOffset: errSlice.firstOffset,
            stdoutDroppedBeforeOffset: outSlice.droppedBeforeTail,
            stderrDroppedBeforeOffset: errSlice.droppedBeforeTail,
            compacted: Boolean(outCompact.compacted || errCompact.compacted),
            output: outCompact.text,
            errors: errCompact.text,
            ...(gitChanges !== null ? { gitChanges } : {})
          }, null, 2)
        }]
      };
    }
  );
}
