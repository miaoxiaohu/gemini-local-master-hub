import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { sanitizeChildEnv } from "../mcp-hub.mjs";

function jsonSchemaToZod(propDef, depth = 0) {
  if (!propDef || typeof propDef !== "object" || depth > 4) return z.any();
  let schema;
  if (Array.isArray(propDef.enum) && propDef.enum.length > 0 && propDef.enum.every((v) => typeof v === "string")) {
    schema = propDef.enum.length === 1 ? z.literal(propDef.enum[0]) : z.enum(propDef.enum);
  } else {
    const rawType = Array.isArray(propDef.type)
      ? (propDef.type.find((t) => t !== "null") || "any")
      : propDef.type;
    switch (rawType) {
      case "string":
        schema = z.string();
        break;
      case "integer":
        schema = z.number().int();
        break;
      case "number":
        schema = z.number();
        break;
      case "boolean":
        schema = z.boolean();
        break;
      case "array":
        schema = z.array(propDef.items ? jsonSchemaToZod(propDef.items, depth + 1) : z.any());
        break;
      case "object": {
        const subProps = propDef.properties && typeof propDef.properties === "object" ? propDef.properties : null;
        if (subProps && Object.keys(subProps).length > 0) {
          const req = new Set(Array.isArray(propDef.required) ? propDef.required : []);
          const shape = {};
          for (const [k, v] of Object.entries(subProps)) {
            let f = jsonSchemaToZod(v, depth + 1);
            if (!req.has(k)) f = f.optional();
            shape[k] = f;
          }
          schema = propDef.additionalProperties === false ? z.object(shape) : z.object(shape).passthrough();
        } else {
          schema = z.record(z.string(), z.any());
        }
        break;
      }
      default:
        schema = z.any();
    }
  }
  if (Array.isArray(propDef.type) && propDef.type.includes("null")) {
    schema = schema.nullable();
  }
  return schema;
}

export function registerSystemTools(server, ctx) {
  const {
    IS_WIN,
    ROOT_DIR,
    TRASH_DIR,
    TMP_CAPTURES_DIR,
    DEFAULT_CWD,
    DEFAULT_WORKSPACE,
    getConfig,
    audit,
    resolvePathSafe,
    execFileAsync,
    execPowershellAsync,
    killProcessTree,
    buildPowershellInvocation,
    buildShellInvocation,
    startCocosBuildJob,
    cocosProjectLocks,
    loadTask,
    fsManageSafe,
    checkpointStore,
    mcpHub,
    scanLocalMcpConfigs,
    systemInspectSafe,
    resolveRipgrepPath
  } = ctx;
  const config = new Proxy({}, { get: (_, prop) => getConfig()?.[prop] });

  // 24. One-click async Cocos Creator 3.8.8 CLI build (managed lifecycle: lock + clean env + hang reaper + settle + serial postbuild)
  server.tool(
    "cocos_build",
    "Run a headless Cocos Creator CLI build asynchronously for wechatgame or web-mobile with per-project mutex lock, cleaned env (strips proxy & ELECTRON_RUN_AS_NODE), post-'Finished in' hung-process reaping, output disk-settle wait, and strictly serial tools/postbuild_wechat.py execution (postbuild exit code determines final task status).",
    {
      platform: z.enum(["wechatgame", "web-mobile", "web-desktop", "bytedance-mini-game"]).optional().default("wechatgame"),
      projectDir: z.string().optional().describe("Cocos project root directory (defaults to effective workspace)"),
      configPath: z.string().optional().describe("Build config JSON (default tools/build-wechat.json | build-web.json | build-web-desktop.json | build-bytedance.json)"),
      runPostbuild: z.boolean().optional().default(true).describe("Run tools/postbuild_wechat.py after wechatgame build finishes and settles on disk (default true)"),
      timeoutSec: z.number().int().min(30).max(1800).optional().default(600).describe("Max Cocos build duration before terminating process tree (default 600s)"),
      finishGraceSec: z.number().int().min(2).max(60).optional().default(12).describe("Seconds to wait for Cocos to exit cleanly after logging 'Finished in' before reaping process tree (default 12s)")
    },
    async ({ platform, projectDir, configPath, runPostbuild, timeoutSec, finishGraceSec }) => {
      const fallbackWorkspace = typeof ctx.getEffectiveDefaultWorkspace === "function"
        ? ctx.getEffectiveDefaultWorkspace()
        : DEFAULT_WORKSPACE;
      const resolvedProject = resolvePathSafe(projectDir || fallbackWorkspace);
      const cocosExe = config.cocosCreatorPath || "";
      const cfgFile = configPath
        ? resolvePathSafe(configPath)
        : path.join(resolvedProject, "tools", ({ wechatgame: "build-wechat.json", "web-mobile": "build-web.json", "web-desktop": "build-web-desktop.json", "bytedance-mini-game": "build-bytedance.json" })[platform] || "build-web.json");

      audit("cocos_build", { platform, resolvedProject, cfgFile, runPostbuild, timeoutSec, finishGraceSec });
      if (!cocosExe) {
        return { content: [{ type: "text", text: "cocosCreatorPath is not configured in config.json." }], isError: true };
      }
      if (!fs.existsSync(cocosExe)) {
        return { content: [{ type: "text", text: `CocosCreator.exe not found at ${cocosExe}` }], isError: true };
      }
      if (!fs.existsSync(cfgFile)) {
        return { content: [{ type: "text", text: `Build config not found at ${cfgFile}` }], isError: true };
      }

      const lockKey = (IS_WIN || process.platform === "darwin") ? resolvedProject.toLowerCase() : resolvedProject;
      const existingLock = cocosProjectLocks.get(lockKey);
      if (existingLock) {
        const activeTask = loadTask(existingLock.taskId);
        if (activeTask && activeTask.status === "running") {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                ok: false,
                error: "A Cocos build is already running for this project (per-project mutex lock active).",
                activeTaskId: existingLock.taskId,
                platform: existingLock.platform,
                startedAt: existingLock.startedAt,
                projectDir: resolvedProject,
                tip: "Wait with wait_task(activeTaskId) or stop it with cancel_task(activeTaskId)."
              }, null, 2)
            }],
            isError: true
          };
        }
        cocosProjectLocks.delete(lockKey);
      }

      const pyExe = config.pythonPath || "python";
      const postScript = path.join(resolvedProject, "tools", "postbuild_wechat.py");
      const { task, outputDir } = startCocosBuildJob({
        cocosExe,
        projectDir: resolvedProject,
        cfgFile,
        platform,
        runPostbuild,
        pyExe,
        postScript,
        timeoutSec,
        finishGraceSec
      });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            taskId: task.id,
            status: "running",
            platform,
            projectDir: resolvedProject,
            configPath: cfgFile,
            outputDir,
            willRunPostbuild: Boolean(platform === "wechatgame" && runPostbuild && fs.existsSync(postScript)),
            timeoutSec,
            finishGraceSec,
            tip: "Call wait_task(taskId) or get_task_status(taskId) to monitor build and postbuild progress."
          }, null, 2)
        }]
      };
    }
  );

  // 29. Persistent process & port manager (list_ports / start_detached via WMI / stop_pid / safe_cleanup)
  server.tool(
    "manage_process",
    "Inspect listening ports/processes, launch detached persistent background services via WMI Win32_Process Create (survives shell exit), stop a specific PID, or run safe browser cleanup.",
    {
      action: z.enum(["list_ports", "start_detached", "stop_pid", "safe_cleanup"]),
      ports: z.array(z.number().int()).optional().describe("Optional port filter for action='list_ports'"),
      commandLine: z.string().optional().describe("Exact command line to launch detached via WMI (for action='start_detached')"),
      cwd: z.string().optional().describe("Working directory for action='start_detached'"),
      pid: z.number().int().optional().describe("Exact PID to terminate (for action='stop_pid')")
    },
    async ({ action, ports, commandLine, cwd, pid }) => {
      audit("manage_process", { action, ports, pid, commandLine: commandLine?.slice(0, 150) });
      try {
        if (action === "list_ports") {
          if (!IS_WIN) {
            let stdout = "";
            let hasHeader = true;
            if (process.platform === "darwin") {
              ({ stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { timeout: 15000 }));
            } else {
              try {
                ({ stdout } = await execFileAsync("ss", ["-tlpnH"], { timeout: 15000 }));
                hasHeader = false;
              } catch {
                ({ stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { timeout: 15000 }));
              }
            }
            let lines = stdout.split(/\r?\n/).filter((l) => l.trim());
            if (Array.isArray(ports) && ports.length > 0) {
              const portRes = ports.map((p) => new RegExp(`[:.]${Number(p)}(?:\\b|\\s|$)`));
              lines = lines.filter((l, idx) => (hasHeader && idx === 0) || portRes.some((re) => re.test(l)));
            }
            const out = lines.slice(0, 45).join("\n").trim();
            return { content: [{ type: "text", text: out || "[]" }] };
          }
          const filter = Array.isArray(ports) && ports.length > 0
            ? `Where-Object { $_.LocalPort -in @(${ports.join(",")}) } | `
            : "";
          const ps = `$seen = @{}; $arr = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ${filter}Sort-Object LocalPort, LocalAddress | ForEach-Object { $k = "$($_.LocalPort):$($_.OwningProcess):$($_.LocalAddress)"; if (-not $seen.ContainsKey($k)) { $seen[$k] = $true; $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; [ordered]@{ localAddress=[string]$_.LocalAddress; port=[int]$_.LocalPort; pid=[int]$_.OwningProcess; name=$p.ProcessName } } } | Select-Object -First 40); ConvertTo-Json -InputObject $arr -Compress`;
          const inv = buildPowershellInvocation(ps, { tmpDir: TMP_CAPTURES_DIR, prefix: "mp_ports" });
          try {
            const { stdout } = await execPowershellAsync(inv.args, { timeout: 15000 });
            return { content: [{ type: "text", text: stdout.trim() || "[]" }] };
          } finally {
            inv.cleanup();
          }
        }
        if (action === "start_detached") {
          if (!commandLine) return { content: [{ type: "text", text: "commandLine is required for start_detached" }], isError: true };
          const fallbackCwd = typeof ctx.getEffectiveDefaultCwd === "function" ? ctx.getEffectiveDefaultCwd() : DEFAULT_CWD;
          const workDir = resolvePathSafe(cwd || fallbackCwd);
          if (!fs.existsSync(workDir) || !fs.statSync(workDir).isDirectory()) {
            return { content: [{ type: "text", text: `[manage_process] Working directory not found or not a directory: ${workDir}` }], isError: true };
          }
          if (!IS_WIN) {
            const shellExe = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
            const spawnResult = await new Promise((resolve) => {
              let settled = false;
              const child = spawn(shellExe, ["-c", commandLine], { cwd: workDir, env: sanitizeChildEnv(), detached: true, stdio: "ignore" });
              child.once("error", (err) => {
                if (settled) return;
                settled = true;
                resolve({ ok: false, error: err?.message || String(err) });
              });
              child.once("spawn", () => {
                if (settled) return;
                settled = true;
                child.unref();
                resolve({ ok: true, pid: child.pid });
              });
            });
            if (!spawnResult.ok) {
              return { content: [{ type: "text", text: `[manage_process start_detached error] ${spawnResult.error}` }], isError: true };
            }
            return { content: [{ type: "text", text: JSON.stringify({ returnValue: 0, processId: spawnResult.pid, cwd: workDir }) }] };
          }
          const ps = "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:HUB_DETACH_CMD; CurrentDirectory = $env:HUB_DETACH_CWD }; [ordered]@{ returnValue=$r.ReturnValue; processId=$r.ProcessId; cwd=$env:HUB_DETACH_CWD } | ConvertTo-Json -Compress";
          const inv = buildPowershellInvocation(ps, { tmpDir: TMP_CAPTURES_DIR, prefix: "mp_start" });
          try {
            const { stdout } = await execPowershellAsync(inv.args, {
              timeout: 15000,
              env: sanitizeChildEnv({ HUB_DETACH_CMD: commandLine, HUB_DETACH_CWD: workDir })
            });
            const rawText = stdout.trim();
            let parsed = null;
            try { parsed = JSON.parse(rawText); } catch {}
            if (parsed && parsed.returnValue !== 0) {
              const codeHints = { 2: "Access Denied", 3: "Insufficient Privilege", 8: "Unknown Failure", 9: "Path Not Found", 21: "Invalid Parameter" };
              return {
                content: [{ type: "text", text: JSON.stringify({ ...parsed, ok: false, error: codeHints[parsed.returnValue] || `Win32_Process.Create failed (returnValue=${parsed.returnValue})` }) }],
                isError: true
              };
            }
            return { content: [{ type: "text", text: rawText }] };
          } finally {
            inv.cleanup();
          }
        }
        if (action === "stop_pid") {
          if (!pid || pid <= 0) return { content: [{ type: "text", text: "Valid positive pid is required for stop_pid" }], isError: true };
          if (pid === process.pid || pid === process.ppid) {
            return { content: [{ type: "text", text: `Refusing to terminate hub server/daemon PID (${pid}).` }], isError: true };
          }
          const killed = await killProcessTree(pid);
          if (!killed) {
            return { content: [{ type: "text", text: JSON.stringify({ stoppedPid: pid, ok: false, error: `Failed to terminate process tree for PID ${pid} (not found or access denied).` }) }], isError: true };
          }
          return { content: [{ type: "text", text: JSON.stringify({ stoppedPid: pid, ok: true, treeKilled: true }) }] };
        }
        if (action === "safe_cleanup") {
          const cleanupScript = config.safeCleanupScript;
          if (!cleanupScript) {
            return { content: [{ type: "text", text: "safeCleanupScript is not configured in config.json." }], isError: true };
          }
          const resolvedCleanup = resolvePathSafe(cleanupScript);
          if (!fs.existsSync(resolvedCleanup)) {
            return { content: [{ type: "text", text: `Safe cleanup script not found: ${resolvedCleanup}` }], isError: true };
          }
          const runnerExe = IS_WIN ? "powershell.exe" : (fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh");
          const runnerArgs = IS_WIN ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolvedCleanup] : [resolvedCleanup];
          const { stdout, stderr } = await execFileAsync(runnerExe, runnerArgs, { timeout: 20000 });
          return { content: [{ type: "text", text: (stdout || stderr || "safe_cleanup completed").trim() }] };
        }
        return { content: [{ type: "text", text: `Unsupported action: ${action}` }], isError: true };
      } catch (err) {
        return { content: [{ type: "text", text: `[manage_process error] ${err?.stderr || err?.message || err}` }], isError: true };
      }
    }
  );

  // 39. Safe filesystem management (move / copy / delete with trash backup / mkdir)
  server.tool(
    "fs_manage",
    "Safely move, copy, delete (to hub trash by default), mkdir, restore_backup, or list_checkpoints / restore_checkpoint.",
    {
      action: z.enum(["move", "copy", "delete", "mkdir", "restore_backup", "list_checkpoints", "restore_checkpoint"]),
      sourcePath: z.string().optional().describe("Absolute source path (directory for mkdir; backupPath for restore_backup)"),
      destPath: z.string().optional().describe("Destination (required for move/copy; optional for restore_backup, defaults to original file)"),
      checkpointId: z.string().optional().describe("Checkpoint ID for action='restore_checkpoint'"),
      overwrite: z.boolean().optional().default(false),
      backupOnDelete: z.boolean().optional().default(true).describe("When action='delete', move to hub trash directory instead of permanent unlink")
    },
    async ({ action, sourcePath, destPath, checkpointId, overwrite, backupOnDelete }) => {
      audit("fs_manage", { action, sourcePath, destPath, checkpointId, overwrite, backupOnDelete });
      try {
        if (action === "list_checkpoints") {
          const allCps = checkpointStore.listCheckpoints({ limit: 50 });
          const visible = allCps.filter((cp) => {
            const files = Array.isArray(cp?.files) ? cp.files : [];
            if (!files.length) return true;
            return files.every((f) => {
              const fp = f?.filePath || f?.path;
              if (!fp) return true;
              try {
                resolvePathSafe(fp);
                return true;
              } catch {
                return false;
              }
            });
          }).slice(0, 20);
          return { content: [{ type: "text", text: JSON.stringify({ checkpoints: visible }, null, 2) }] };
        }
        if (action === "restore_checkpoint") {
          const cpRes = checkpointStore.restoreCheckpoint(checkpointId, { resolvePathSafe });
          return { content: [{ type: "text", text: JSON.stringify(cpRes, null, 2) }] };
        }
        if (!sourcePath) throw new Error("sourcePath is required for this fs_manage action.");
        const res = fsManageSafe({
          action,
          sourcePath,
          destPath,
          overwrite,
          backupOnDelete,
          trashDir: TRASH_DIR,
          resolvePathSafe
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[fs_manage error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 40. External stdio MCP Hub Aggregator (Catalog / Direct / Scan)
  server.tool(
    "mcp_hub",
    "Aggregate external local stdio MCP servers configured in config.json -> externalMcpServers. Supports 'list_servers', 'scan' (discover IDE MCPs), 'search' (find tools in catalog mode), 'call' (invoke an external MCP tool), and 'reconnect'.",
    {
      action: z.enum(["list_servers", "scan", "search", "call", "reconnect"]).default("list_servers"),
      query: z.string().optional().describe("Search query for action='search'"),
      server: z.string().optional().describe("External MCP server ID (required for action='call', optional for 'search'/'reconnect')"),
      tool: z.string().optional().describe("Tool name on external MCP server (required for action='call')"),
      arguments: z.record(z.string(), z.any()).optional().describe("Arguments object for action='call'"),
      limit: z.number().int().min(1).max(50).optional().default(20)
    },
    async ({ action, query, server: srvId, tool, arguments: toolArgs, limit }) => {
      audit("mcp_hub", { action, server: srvId || null, tool: tool || null, query: query?.slice(0, 60) });
      try {
        if (action === "list_servers") {
          return { content: [{ type: "text", text: JSON.stringify({ servers: mcpHub.listServers() }, null, 2) }] };
        }
        if (action === "scan") {
          if (ctx.hasRestrictedClientRoots?.({ sensitiveScan: true })) {
            return {
              content: [{ type: "text", text: "[mcp_hub security] Refused action='scan' because allowedRoots sandbox is active (scanning local IDE configs reads files outside allowedRoots). Enable allowAllPaths or allowBuiltInMcpScan=true in config.json, or use the local Studio Admin Console scan button." }],
              isError: true
            };
          }
          const redact = typeof ctx.redactText === "function" ? ctx.redactText : (s) => s;
          const discovered = scanLocalMcpConfigs().map((entry) => ({
            ...entry,
            args: Array.isArray(entry.args) ? entry.args.map((a) => redact(String(a))) : []
          }));
          return { content: [{ type: "text", text: JSON.stringify({ discovered }, null, 2) }] };
        }
        if (action === "search") {
          const res = await mcpHub.searchTools({ query, server: srvId, limit });
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        }
        if (action === "call") {
          return await mcpHub.callTool({ server: srvId, tool, arguments: toolArgs });
        }
        if (action === "reconnect") {
          const res = await mcpHub.reconnect(srvId);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        }
        throw new Error(`Unsupported mcp_hub action: ${action}`);
      } catch (err) {
        return { content: [{ type: "text", text: `[mcp_hub error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 47. Read-only system, disk, file stat, toolchain, process & hardware inspector (zero shell required)
  server.tool(
    "system_inspect",
    "Read-only system & environment inspector (zero shell required, readOnlyHint=true): check disk_space (all drives), dir_size (folder bytes + top files), file_stat (exact bytes/mtime/encoding/lines/sha256 for 1-30 deduplicated files), toolchains (CLI tools + WebView2/MSVC/browsers with separate cliInstalledCount & browsersInstalledCount), processes, listening_ports (fast ports-only query), scheduled_tasks (Windows tasks-only query), services_and_tasks (combined), or machine_overview (OS/CPU/RAM/GPU/proxy/disks).",
    {
      action: z.enum([
        "disk_space",
        "dir_size",
        "file_stat",
        "toolchains",
        "processes",
        "listening_ports",
        "scheduled_tasks",
        "services_and_tasks",
        "machine_overview"
      ]).describe("Read-only inspection action"),
      dirPath: z.string().optional().describe("Target directory absolute path (required for action='dir_size')"),
      filePath: z.string().optional().describe("Single file absolute path (for action='file_stat')"),
      filePaths: z.array(z.string()).max(30).optional().describe("Up to 30 file absolute paths (for action='file_stat')"),
      query: z.string().optional().describe("Optional case-insensitive substring/OR filter ('a|b') for toolchains, processes, listening_ports, scheduled_tasks, or services_and_tasks"),
      maxResults: z.number().int().min(1).max(150).optional().default(50).describe("Max entries returned for processes / listening_ports / scheduled_tasks / services_and_tasks"),
      includeSha256: z.boolean().optional().default(false).describe("Include SHA-256 hash for files <=20MB (for action='file_stat')")
    },
    async ({ action, dirPath, filePath, filePaths, query, maxResults, includeSha256 }) => {
      audit("system_inspect", { action, dirPath: dirPath || null, filePath: filePath || null, count: Array.isArray(filePaths) ? filePaths.length : 0, query: query || null });
      try {
        const res = await systemInspectSafe({
          action,
          dirPath,
          filePath,
          filePaths,
          query,
          maxResults,
          includeSha256,
          resolvePathSafe,
          isSensitivePath: ctx.isSensitivePathSafe || null,
          redactText: typeof ctx.redactText === "function" ? ctx.redactText : null,
          rgPath: resolveRipgrepPath(config.rgPath || ""),
          hubDir: ROOT_DIR
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[system_inspect error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // Register warmed direct-mode external MCP tools (mode: "direct")
  for (const dt of mcpHub.getDirectTools()) {
    const props = (dt.inputSchema && typeof dt.inputSchema.properties === "object") ? dt.inputSchema.properties : {};
    const requiredSet = new Set(Array.isArray(dt.inputSchema?.required) ? dt.inputSchema.required : []);
    const zodShape = {};
    for (const [k, propDef] of Object.entries(props)) {
      const desc = propDef && typeof propDef.description === "string" ? propDef.description.slice(0, 200) : undefined;
      let field = jsonSchemaToZod(propDef, 0);
      if (desc) field = field.describe(desc);
      if (!requiredSet.has(k)) field = field.optional();
      zodShape[k] = field;
    }
    server.tool(
      dt.mcpName,
      dt.description,
      zodShape,
      async (toolArgs) => {
        audit(dt.mcpName, { server: dt.server, tool: dt.tool });
        try {
          return await mcpHub.callTool({ server: dt.server, tool: dt.tool, arguments: toolArgs || {} });
        } catch (err) {
          return { content: [{ type: "text", text: `[${dt.mcpName} error] ${err?.message || err}` }], isError: true };
        }
      }
    );
  }
}
