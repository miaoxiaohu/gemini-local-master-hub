import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import { validateToolPathArgs } from "../security-core.mjs";

const lastWin32DesktopScales = new Map();
const lastWin32WindowScales = new Map();

function setBoundedScale(map, key, val, limit = 128) {
  if (map.has(key)) map.delete(key);
  while (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, val);
}

function normalizeHotkeyToken(raw) {
  const s = String(raw ?? "");
  if (s === " ") return "space";
  return s.trim();
}

function sanitizeClientTag(clientId) {
  const cleaned = String(clientId || "local").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
  return cleaned || "local";
}

function pruneClientDesktopCaptures(dir, clientTag, keep = 20) {
  if (!dir) return;
  try {
    const prefix = `desktop_${clientTag}_`;
    const entries = fs.readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && f.endsWith(".png"))
      .map((f) => {
        const full = path.join(dir, f);
        try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of entries.slice(keep)) {
      try { fs.rmSync(old.full, { force: true }); } catch {}
    }
  } catch {}
}

function normalizeCaptureResult(cap) {
  if (cap && typeof cap === "object" && typeof cap.file === "string") {
    return {
      file: cap.file,
      originX: Number.isFinite(Number(cap.originX)) ? Number(cap.originX) : 0,
      originY: Number.isFinite(Number(cap.originY)) ? Number(cap.originY) : 0
    };
  }
  return { file: String(cap || ""), originX: 0, originY: 0 };
}

function extractNormalizedCoords(text) {
  const out = [];
  const raw = String(text || "");
  const toStrictNum = (v) => (
    typeof v === "number"
      ? v
      : (typeof v === "string" && v.trim() !== "" ? Number(v) : NaN)
  );
  for (const m of raw.matchAll(/\{[^{}]{3,240}\}/g)) {
    try {
      const obj = JSON.parse(m[0]);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const x = toStrictNum(obj.x);
        const y = toStrictNum(obj.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          out.push({ x, y });
        }
      }
    } catch {}
  }
  return out;
}

export function registerDesktopTools(server, ctx) {
  const {
    IS_WIN,
    ROOT_DIR,
    TMP_CAPTURES_DIR,
    requestClientId,
    getConfig,
    audit,
    resolvePathSafe,
    execFileAsync,
    execPowershellAsync,
    callCuaTool,
    getCuaStatus,
    canUseWin32DesktopFallback,
    runWin32DesktopFallback,
    captureToTempPng,
    clickWithFallback,
    visionInspectGemini
  } = ctx;
  const config = new Proxy({}, { get: (_, prop) => getConfig()?.[prop] });
  const clientKey = String(requestClientId || "local");
  const clientTag = sanitizeClientTag(clientKey);
  const isPrivilegedClient = !requestClientId || requestClientId === "local" || requestClientId === "stdio";

  const recordWindowScale = (pid, window_id, scaleX = 1, scaleY = 1) => {
    const entry = {
      scaleX: Number(scaleX) > 0 ? Number(scaleX) : 1,
      scaleY: Number(scaleY) > 0 ? Number(scaleY) : 1,
      ts: Date.now()
    };
    if (window_id) setBoundedScale(lastWin32WindowScales, `${clientKey}:hwnd:${window_id}`, entry);
    if (pid) setBoundedScale(lastWin32WindowScales, `${clientKey}:pid:${pid}`, entry);
  };

  const recordFullResCaptureScale = (pid, window_id, originX = 0, originY = 0) => {
    if (!pid && !window_id) {
      setBoundedScale(lastWin32DesktopScales, clientKey, {
        scaleX: 1,
        scaleY: 1,
        originX: Number.isFinite(Number(originX)) ? Number(originX) : 0,
        originY: Number.isFinite(Number(originY)) ? Number(originY) : 0,
        ts: Date.now()
      }, 64);
    } else {
      recordWindowScale(pid, window_id, 1, 1);
    }
  };

  const mapDesktopFallbackPoint = (x, y, scope, pid, window_id) => {
    const isDesktopCoords = scope === "desktop" || (!pid && !window_id);
    if (isDesktopCoords) {
      const scaleState = lastWin32DesktopScales.get(clientKey);
      if (scaleState && (Date.now() - scaleState.ts) < 10 * 60 * 1000) {
        return {
          x: Math.round(Number(x) * scaleState.scaleX + scaleState.originX),
          y: Math.round(Number(y) * scaleState.scaleY + scaleState.originY)
        };
      }
      return { x: Math.round(Number(x)), y: Math.round(Number(y)) };
    }
    const hwndState = window_id ? lastWin32WindowScales.get(`${clientKey}:hwnd:${window_id}`) : null;
    const pidState = pid ? lastWin32WindowScales.get(`${clientKey}:pid:${pid}`) : null;
    const winState = (hwndState && pidState)
      ? (pidState.ts > hwndState.ts ? pidState : hwndState)
      : (hwndState || pidState);
    if (winState && (Date.now() - winState.ts) < 10 * 60 * 1000) {
      return {
        x: Math.round(Number(x) * winState.scaleX),
        y: Math.round(Number(y) * winState.scaleY)
      };
    }
    return { x: Math.round(Number(x)), y: Math.round(Number(y)) };
  };

  const resolveScreenshotOrPathSafe = (imgPath) => {
    const resolved = path.resolve(String(imgPath || ""));
    if (TMP_CAPTURES_DIR) {
      const capDir = path.resolve(TMP_CAPTURES_DIR);
      const isCaseInsens = process.platform === "win32" || process.platform === "darwin";
      const parentCmp = isCaseInsens ? path.dirname(resolved).toLowerCase() : path.dirname(resolved);
      const capCmp = isCaseInsens ? capDir.toLowerCase() : capDir;
      if (parentCmp === capCmp && /\.(png|jpe?g|webp|bmp)$/i.test(resolved) && fs.existsSync(resolved)) {
        const base = path.basename(resolved);
        const ownerMatch = base.match(/^desktop_([a-zA-Z0-9_-]+)_\d+_[0-9a-f]+\.png$/i);
        if (!isPrivilegedClient && ownerMatch && ownerMatch[1] !== clientTag) {
          throw new Error(`Screenshot "${base}" belongs to another client. Access denied.`);
        }
        try {
          if (!fs.lstatSync(resolved).isSymbolicLink()) return resolved;
        } catch {}
      }
    }
    return resolvePathSafe(imgPath);
  };

  // 11. List visible/top-level desktop windows
  server.tool(
    "desktop_list_windows",
    "List top-level Windows desktop windows with pid, window_id (HWND), app_name, title, and bounds. Call this first to find target pid/window_id.",
    {
      app: z.string().optional().describe("Optional case-insensitive app name filter"),
      pid: z.number().int().optional().describe("Optional process ID filter"),
      on_screen_only: z.boolean().optional().default(true).describe("Only return currently on-screen windows (default true)")
    },
    async ({ app, pid, on_screen_only }) => {
      audit("desktop_list_windows", { app, pid, on_screen_only });
      if (typeof getCuaStatus === "function" && !getCuaStatus().binaryExists && typeof canUseWin32DesktopFallback === "function" && canUseWin32DesktopFallback()) {
        try {
          const psArgs = ["-Action", "list-windows"];
          if (app) psArgs.push("-App", app);
          if (pid) psArgs.push("-TargetPid", String(pid));
          if (on_screen_only === false) psArgs.push("-OnScreenOnly", "0");
          const parsed = await runWin32DesktopFallback(psArgs, 15000);
          return { content: [{ type: "text", text: JSON.stringify(parsed, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_list_windows win32 fallback error] ${err?.message || err}` }], isError: true };
        }
      }
      return await callCuaTool("list_windows", { app, pid, on_screen_only });
    }
  );

  // 12. Inspect a window's UIA accessibility tree + optional screenshot
  server.tool(
    "desktop_get_window_state",
    "Read a window's Windows UIA accessibility tree (returns element_tokens like s00000001:5 for reliable clicking/typing) and optional screenshot. Set include_screenshot=false for ultra-fast text-only UIA tree reads.",
    {
      pid: z.number().int().describe("Process ID from desktop_list_windows"),
      window_id: z.number().int().describe("HWND window_id from desktop_list_windows"),
      include_screenshot: z.boolean().optional().default(false).describe("Include window screenshot PNG (default false for fast UIA-only reads; set true only if your MCP client renders image blocks)"),
      include_accessibility_tree: z.boolean().optional().default(true).describe("Include UIA element tree (default true)"),
      query: z.string().optional().describe("Optional case-insensitive substring filter (a|b for either)"),
      max_elements: z.number().int().min(1).max(1000).optional().default(150).describe("Max UIA nodes to walk (default 150)"),
      max_image_dimension: z.number().int().min(0).max(2560).optional().default(1280).describe("Max screenshot long edge in px (default 1280 for fast transfer)"),
      since: z.string().optional().describe("Pass 'latest' or prior snapshot_id to get only UIA tree diffs")
    },
    async (args) => {
      audit("desktop_get_window_state", { pid: args.pid, window_id: args.window_id, include_screenshot: args.include_screenshot, query: args.query });
      if (
        typeof getCuaStatus === "function" &&
        !getCuaStatus().binaryExists &&
        typeof canUseWin32DesktopFallback === "function" &&
        canUseWin32DesktopFallback()
      ) {
        try {
          if (args.include_screenshot) {
            const outFile = path.join(TMP_CAPTURES_DIR, `desktop_${clientTag}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.png`);
            const psArgs = ["-Action", "capture", "-TargetPid", String(args.pid), "-WindowId", String(args.window_id), "-OutPath", outFile];
            if (args.max_image_dimension > 0) psArgs.push("-MaxDimension", String(args.max_image_dimension));
            const info = await runWin32DesktopFallback(psArgs, 20000);
            pruneClientDesktopCaptures(TMP_CAPTURES_DIR, clientTag, 20);
            recordWindowScale(args.pid, args.window_id, info?.scaleX, info?.scaleY);
            const content = [
              {
                type: "text",
                text: JSON.stringify({
                  ...info,
                  imagePath: outFile,
                  backend: "win32-fallback",
                  note: "Captured window screenshot via Win32 fallback (cua-driver is not installed so UIA accessibility tree is unavailable)."
                }, null, 2)
              }
            ];
            try {
              if (fs.existsSync(outFile)) {
                content.push({ type: "image", data: fs.readFileSync(outFile).toString("base64"), mimeType: "image/png" });
              }
            } catch {}
            return { content };
          }
          const targetPid = Number(args.pid) || 0;
          const targetWid = Number(args.window_id) || 0;
          const listed = await runWin32DesktopFallback(["-Action", "list-windows", "-TargetPid", String(targetPid), "-OnScreenOnly", "0"], 15000);
          const windows = Array.isArray(listed?.windows) ? listed.windows : [];
          let matched = targetWid > 0
            ? (windows.find((w) => Number(w.window_id) === targetWid) || null)
            : (targetPid > 0 ? (windows[0] || null) : null);
          if (!matched && targetWid > 0 && targetPid > 0) {
            const allListed = await runWin32DesktopFallback(["-Action", "list-windows", "-TargetPid", "0", "-OnScreenOnly", "0"], 15000);
            const allWindows = Array.isArray(allListed?.windows) ? allListed.windows : [];
            matched = allWindows.find((w) => Number(w.window_id) === targetWid) || null;
          }
          if (!matched) {
            return {
              content: [{ type: "text", text: `[desktop_get_window_state win32 fallback] Target window not found for pid=${args.pid}, window_id=${args.window_id}. Call desktop_list_windows to refresh handles.` }],
              isError: true
            };
          }
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                ok: true,
                backend: "win32-fallback",
                pid: matched.pid ?? args.pid,
                window_id: matched.window_id ?? args.window_id,
                app_name: matched.app_name || "",
                title: matched.title || "",
                bounds: matched.bounds || null,
                visible: Boolean(matched.visible),
                minimized: Boolean(matched.minimized),
                accessibilityTreeAvailable: false,
                note: "Returned window geometry and state via Win32 fallback (cua-driver is not installed so UIA accessibility tree is unavailable; pass include_screenshot=true for a window screenshot)."
              }, null, 2)
            }]
          };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_get_window_state win32 fallback error] ${err?.message || err}` }], isError: true };
        }
      }
      return await callCuaTool("get_window_state", args);
    }
  );

  // 13. Full-desktop screenshot (vision-only)
  server.tool(
    "desktop_get_desktop_state",
    "Capture the full primary desktop screenshot (vision-only, no UIA tree). Use coordinates from this image with scope='desktop'.",
    {
      max_image_dimension: z.number().int().min(0).max(2560).optional().default(1280).describe("Max screenshot long edge in px (default 1280)")
    },
    async ({ max_image_dimension }) => {
      audit("desktop_get_desktop_state", { max_image_dimension });
      if (typeof getCuaStatus === "function" && !getCuaStatus().binaryExists && typeof canUseWin32DesktopFallback === "function" && canUseWin32DesktopFallback()) {
        try {
          const outFile = path.join(TMP_CAPTURES_DIR, `desktop_${clientTag}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.png`);
          const psArgs = ["-Action", "capture", "-OutPath", outFile];
          if (max_image_dimension > 0) psArgs.push("-MaxDimension", String(max_image_dimension));
          const info = await runWin32DesktopFallback(psArgs, 20000);
          pruneClientDesktopCaptures(TMP_CAPTURES_DIR, clientTag, 20);
          setBoundedScale(lastWin32DesktopScales, clientKey, {
            scaleX: Number(info?.scaleX) > 0 ? Number(info.scaleX) : 1,
            scaleY: Number(info?.scaleY) > 0 ? Number(info.scaleY) : 1,
            originX: Number.isFinite(Number(info?.originX)) ? Number(info.originX) : 0,
            originY: Number.isFinite(Number(info?.originY)) ? Number(info.originY) : 0,
            ts: Date.now()
          }, 64);
          const content = [
            { type: "text", text: JSON.stringify({ ...info, imagePath: outFile, backend: "win32-fallback" }, null, 2) }
          ];
          try {
            if (fs.existsSync(outFile)) {
              content.push({ type: "image", data: fs.readFileSync(outFile).toString("base64"), mimeType: "image/png" });
            }
          } catch {}
          return { content };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_get_desktop_state win32 fallback error] ${err?.message || err}` }], isError: true };
        }
      }
      return await callCuaTool("get_desktop_state", { max_image_dimension });
    }
  );

  // 14. Bring a window to foreground
  server.tool(
    "desktop_bring_to_front",
    "Activate and bring a window to the OS foreground.",
    {
      pid: z.number().int().describe("Target process ID"),
      window_id: z.number().int().optional().describe("Optional HWND window_id")
    },
    async ({ pid, window_id }) => {
      audit("desktop_bring_to_front", { pid, window_id });
      if (typeof getCuaStatus === "function" && !getCuaStatus().binaryExists && typeof canUseWin32DesktopFallback === "function" && canUseWin32DesktopFallback()) {
        try {
          const psArgs = ["-Action", "bring-to-front", "-TargetPid", String(pid)];
          if (window_id) psArgs.push("-WindowId", String(window_id));
          const res = await runWin32DesktopFallback(psArgs, 10000);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_bring_to_front win32 fallback error] ${err?.message || err}` }], isError: true };
        }
      }
      return await callCuaTool("bring_to_front", { pid, window_id });
    }
  );

  // 15. Click UI element (preferred: element_token) or pixel coordinates
  server.tool(
    "desktop_click",
    "Click a UI element by element_token (from desktop_get_window_state, works in background without stealing focus) OR by x/y screenshot pixels. If background click returns background_unavailable, retry with delivery_mode='foreground'.",
    {
      element_token: z.string().optional().describe("Element handle '<snapshot_id>:<row>' from desktop_get_window_state (preferred)"),
      pid: z.number().int().optional().describe("Target process ID (required for window-scope x/y clicks)"),
      window_id: z.number().int().optional().describe("Target HWND (optional with element_token)"),
      x: z.number().optional().describe("X pixel coordinate in screenshot space (pair with y)"),
      y: z.number().optional().describe("Y pixel coordinate in screenshot space (pair with x)"),
      scope: z.enum(["window", "desktop"]).optional().describe("Coordinate scope: 'window' (default) or 'desktop'"),
      button: z.enum(["left", "right", "middle"]).optional().default("left"),
      count: z.number().int().min(1).max(3).optional().default(1).describe("1=single, 2=double, 3=triple click"),
      delivery_mode: z.enum(["background", "foreground"]).optional().describe("Default 'background'; use 'foreground' only after background_unavailable")
    },
    async (args) => {
      audit("desktop_click", args);
      if (typeof getCuaStatus === "function" && !getCuaStatus().binaryExists && typeof canUseWin32DesktopFallback === "function" && canUseWin32DesktopFallback() && !args.element_token && args.x !== undefined && args.y !== undefined) {
        try {
          const pt = mapDesktopFallbackPoint(args.x, args.y, args.scope, args.pid, args.window_id);
          const psArgs = ["-Action", "click", "-X", String(pt.x), "-Y", String(pt.y)];
          if (args.scope !== "desktop") {
            if (args.pid) psArgs.push("-TargetPid", String(args.pid));
            if (args.window_id) psArgs.push("-WindowId", String(args.window_id));
          }
          if (args.button) psArgs.push("-Button", args.button);
          if (args.count) psArgs.push("-Count", String(args.count));
          const res = await runWin32DesktopFallback(psArgs, 15000);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_click win32 fallback error] ${err?.message || err}` }], isError: true };
        }
      }
      return await callCuaTool("click", args);
    }
  );

  // 16. Type text into a UI element or focused window
  server.tool(
    "desktop_type_text",
    "Type text into a UIA element (by element_token), a window pixel location (pid + x/y), or the current foreground app (scope='desktop').",
    {
      text: z.string().describe("Text to type"),
      element_token: z.string().optional().describe("Element handle from desktop_get_window_state"),
      pid: z.number().int().optional().describe("Target process ID"),
      window_id: z.number().int().optional().describe("Target HWND"),
      x: z.number().optional().describe("Optional window screenshot X to click before typing"),
      y: z.number().optional().describe("Optional window screenshot Y to click before typing"),
      scope: z.enum(["window", "desktop"]).optional().describe("Use 'desktop' with no pid/window_id to type into current foreground app"),
      delivery_mode: z.enum(["background", "foreground"]).optional(),
      literal: z.boolean().optional().describe("Type text verbatim without stripping trailing agent-protocol tags (cua-driver 0.72+)")
    },
    async (args) => {
      audit("desktop_type_text", { ...args, text: args.text.slice(0, 100) });
      if (typeof getCuaStatus === "function" && !getCuaStatus().binaryExists && typeof canUseWin32DesktopFallback === "function" && canUseWin32DesktopFallback() && !args.element_token) {
        try {
          const psArgs = ["-Action", "type-text", "-TextB64", Buffer.from(String(args.text ?? ""), "utf8").toString("base64")];
          if (args.scope !== "desktop") {
            if (args.pid) psArgs.push("-TargetPid", String(args.pid));
            if (args.window_id) psArgs.push("-WindowId", String(args.window_id));
          }
          if (args.x !== undefined && args.y !== undefined) {
            const pt = mapDesktopFallbackPoint(args.x, args.y, args.scope, args.pid, args.window_id);
            psArgs.push("-HasPoint", "1", "-X", String(pt.x), "-Y", String(pt.y));
          }
          const res = await runWin32DesktopFallback(psArgs, 15000);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_type_text win32 fallback error] ${err?.message || err}` }], isError: true };
        }
      }
      return await callCuaTool("type_text", args);
    }
  );

  // 17. Press single key or hotkey combination
  server.tool(
    "desktop_hotkey",
    "Press a single key (e.g. ['return'], ['escape'], ['tab']) or key combination (e.g. ['ctrl','c'], ['ctrl','v'], ['alt','f4']).",
    {
      keys: z.array(z.string()).min(1).describe("1 key for press_key (e.g. ['return']), or 2+ keys for hotkey (e.g. ['ctrl','c'])"),
      pid: z.number().int().optional().describe("Target process ID"),
      window_id: z.number().int().optional().describe("Target HWND"),
      element_token: z.string().optional().describe("Optional element_token"),
      scope: z.enum(["window", "desktop"]).optional().describe("Use 'desktop' to send to current foreground app"),
      delivery_mode: z.enum(["background", "foreground"]).optional()
    },
    async ({ keys, ...rest }) => {
      audit("desktop_hotkey", { keys, ...rest });
      if (typeof getCuaStatus === "function" && !getCuaStatus().binaryExists && typeof canUseWin32DesktopFallback === "function" && canUseWin32DesktopFallback() && !rest.element_token) {
        try {
          const cleanKeys = keys.map(normalizeHotkeyToken).filter(Boolean);
          const psArgs = ["-Action", "hotkey", "-KeysB64", Buffer.from(JSON.stringify(cleanKeys), "utf8").toString("base64")];
          if (rest.scope !== "desktop") {
            if (rest.pid) psArgs.push("-TargetPid", String(rest.pid));
            if (rest.window_id) psArgs.push("-WindowId", String(rest.window_id));
          }
          const res = await runWin32DesktopFallback(psArgs, 10000);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_hotkey win32 fallback error] ${err?.message || err}` }], isError: true };
        }
      }
      if (keys.length === 1) {
        return await callCuaTool("press_key", { key: keys[0], ...rest });
      }
      return await callCuaTool("hotkey", { keys, ...rest });
    }
  );

  // 18. Scroll window or desktop
  server.tool(
    "desktop_scroll",
    "Scroll up/down/left/right in a window or at desktop coordinates.",
    {
      direction: z.enum(["up", "down", "left", "right"]),
      amount: z.number().int().min(1).max(50).optional().default(3),
      by: z.enum(["line", "page"]).optional().default("line"),
      pid: z.number().int().optional(),
      window_id: z.number().int().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      scope: z.enum(["window", "desktop"]).optional(),
      delivery_mode: z.enum(["background", "foreground"]).optional()
    },
    async (args) => {
      audit("desktop_scroll", args);
      if (typeof getCuaStatus === "function" && !getCuaStatus().binaryExists && typeof canUseWin32DesktopFallback === "function" && canUseWin32DesktopFallback()) {
        try {
          const psArgs = ["-Action", "scroll", "-Direction", args.direction, "-Amount", String(args.amount ?? 3), "-By", args.by || "line"];
          if (args.scope !== "desktop") {
            if (args.pid) psArgs.push("-TargetPid", String(args.pid));
            if (args.window_id) psArgs.push("-WindowId", String(args.window_id));
          }
          if (args.x !== undefined && args.y !== undefined) {
            const pt = mapDesktopFallbackPoint(args.x, args.y, args.scope, args.pid, args.window_id);
            psArgs.push("-HasPoint", "1", "-X", String(pt.x), "-Y", String(pt.y));
          }
          const res = await runWin32DesktopFallback(psArgs, 15000);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_scroll win32 fallback error] ${err?.message || err}` }], isError: true };
        }
      }
      return await callCuaTool("scroll", args);
    }
  );

  // 19. Read or write Windows clipboard
  server.tool(
    "desktop_clipboard",
    "Read or write the Windows system clipboard (plain text, or image_path / file_path when writing).",
    {
      action: z.enum(["read", "write"]).describe("'read' or 'write'"),
      include_text: z.boolean().optional().default(true).describe("Include plain-text content when action='read' (default true)"),
      text: z.string().optional().describe("Plain text to write (for action='write')"),
      image_path: z.string().optional().describe("Absolute local image path to place on the clipboard (for action='write')"),
      file_path: z.string().optional().describe("Absolute local file path to place on the clipboard as a file URL (for action='write')")
    },
    async ({ action, include_text, text, image_path, file_path }) => {
      audit("desktop_clipboard", { action, include_text, len: text?.length || 0, hasImage: Boolean(image_path), hasFile: Boolean(file_path) });
      const useWin32Fallback = typeof getCuaStatus === "function" && !getCuaStatus().binaryExists && typeof canUseWin32DesktopFallback === "function" && canUseWin32DesktopFallback();
      if (action === "read") {
        if (useWin32Fallback) {
          try {
            const psArgs = ["-Action", "clipboard-read", "-IncludeText", include_text === false ? "0" : "1"];
            const res = await runWin32DesktopFallback(psArgs, 10000);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          } catch (err) {
            return { content: [{ type: "text", text: `[desktop_clipboard win32 fallback error] ${err?.message || err}` }], isError: true };
          }
        }
        return await callCuaTool("clipboard_read", { include_text: include_text !== false });
      }
      const provided = [
        typeof text === "string" ? "text" : null,
        image_path ? "image_path" : null,
        file_path ? "file_path" : null
      ].filter(Boolean);
      if (provided.length === 0) {
        return { content: [{ type: "text", text: "Provide one of text, image_path, or file_path when action='write'" }], isError: true };
      }
      if (provided.length > 1) {
        return { content: [{ type: "text", text: `Provide exactly one of text, image_path, or file_path (received: ${provided.join(", ")})` }], isError: true };
      }
      if (typeof text === "string") {
        if (useWin32Fallback) {
          try {
            const psArgs = ["-Action", "clipboard-write", "-TextB64", Buffer.from(text, "utf8").toString("base64")];
            const res = await runWin32DesktopFallback(psArgs, 10000);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          } catch (err) {
            return { content: [{ type: "text", text: `[desktop_clipboard win32 fallback error] ${err?.message || err}` }], isError: true };
          }
        }
        return await callCuaTool("clipboard_write", { text });
      }
      try {
        if (image_path) {
          const resolved = resolvePathSafe(image_path);
          if (!fs.existsSync(resolved)) {
            return { content: [{ type: "text", text: `image_path not found: ${resolved}` }], isError: true };
          }
          if (useWin32Fallback) {
            const psArgs = ["-Action", "clipboard-write", "-ImagePath", resolved];
            const res = await runWin32DesktopFallback(psArgs, 10000);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          return await callCuaTool("clipboard_write", { image_path: resolved });
        }
        const resolved = resolvePathSafe(file_path);
        if (!fs.existsSync(resolved)) {
          return { content: [{ type: "text", text: `file_path not found: ${resolved}` }], isError: true };
        }
        if (useWin32Fallback) {
          const psArgs = ["-Action", "clipboard-write", "-FilePath", resolved];
          const res = await runWin32DesktopFallback(psArgs, 10000);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        }
        return await callCuaTool("clipboard_write", { file_path: resolved });
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_clipboard error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 20. Batch multiple desktop actions in ONE round-trip (cua-driver 0.71.1 run_steps)
  server.tool(
    "desktop_run_steps",
    "Execute multiple GUI actions (click, type_text, press_key, hotkey, scroll, set_value, etc.) in ONE round-trip with optional end-of-batch UIA observation. Strongly recommended for multi-step sequences to avoid public-network round-trip latency.",
    {
      steps: z.array(z.record(z.any())).min(1).max(32).describe("Ordered action steps, e.g. [{tool:'click', args:{role:'button', name:'Send'}}, {tool:'press_key', args:{key:'return'}}]"),
      app: z.string().optional().describe("Default app name for steps"),
      window: z.string().optional().describe("Default window title substring"),
      pid: z.number().int().optional().describe("Default pid"),
      window_id: z.number().int().optional().describe("Default window_id"),
      delay_ms: z.number().int().min(0).max(2000).optional().default(0),
      delivery_mode: z.enum(["background", "foreground"]).optional(),
      foreground_fallback: z.boolean().optional().default(true).describe("Auto-retry in foreground if a step is refused in background (default true)"),
      observe: z.record(z.any()).optional().describe("Optional get_window_state args to observe result after batch, e.g. {include_screenshot:false}")
    },
    async (args) => {
      audit("desktop_run_steps", { stepCount: args.steps.length, app: args.app, pid: args.pid });
      try {
        const pathKeys = [
          "screenshot_out_file", "filePath", "file_path", "path", "paths",
          "outputPath", "output_path", "output_dir", "dir", "destination_root",
          "savePath", "save_path", "launch_path", "file", "files", "cwd",
          "image_path", "imagePath", "script_path", "scriptPath",
          "trajectory_path", "trajectoryPath", "app_path", "appPath",
          "executable", "exe"
        ];
        if (args.observe && typeof args.observe === "object") {
          validateToolPathArgs(args.observe, pathKeys, resolvePathSafe);
        }
        for (const st of args.steps || []) {
          if (st && typeof st === "object") {
            validateToolPathArgs(st, pathKeys, resolvePathSafe);
            if (st.args && typeof st.args === "object") {
              validateToolPathArgs(st.args, pathKeys, resolvePathSafe);
            }
          }
        }
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_run_steps security] ${err?.message || err}` }], isError: true };
      }
      return await callCuaTool("run_steps", args, 90000);
    }
  );

  // 21. Drag-and-drop gesture (cua-driver 0.71.1 drag)
  server.tool(
    "desktop_drag",
    "Press-drag-release mouse gesture from (from_x, from_y) to (to_x, to_y). Ideal for Canvas/game aiming, dragging heroes in formation, or dragging UI nodes in Cocos Creator.",
    {
      from_x: z.number().describe("Start X in window-local (or desktop) screenshot pixels"),
      from_y: z.number().describe("Start Y in window-local (or desktop) screenshot pixels"),
      to_x: z.number().describe("End X in window-local (or desktop) screenshot pixels"),
      to_y: z.number().describe("End Y in window-local (or desktop) screenshot pixels"),
      pid: z.number().int().optional().describe("Target process ID (omit for scope='desktop')"),
      window_id: z.number().int().optional().describe("Target HWND"),
      scope: z.enum(["window", "desktop"]).optional().describe("'window' (default) or 'desktop'"),
      button: z.enum(["left", "right", "middle"]).optional().default("left"),
      duration_ms: z.number().int().min(0).max(10000).optional().default(500).describe("Drag duration in ms (default 500)"),
      steps: z.number().int().min(1).max(200).optional().default(20).describe("Intermediate move steps (default 20)"),
      delivery_mode: z.enum(["background", "foreground"]).optional().describe("Default 'background'; use 'foreground' for Canvas/Electron games if background is refused")
    },
    async (args) => {
      audit("desktop_drag", args);
      if (typeof getCuaStatus === "function" && !getCuaStatus().binaryExists && typeof canUseWin32DesktopFallback === "function" && canUseWin32DesktopFallback()) {
        try {
          const p0 = mapDesktopFallbackPoint(args.from_x, args.from_y, args.scope, args.pid, args.window_id);
          const p1 = mapDesktopFallbackPoint(args.to_x, args.to_y, args.scope, args.pid, args.window_id);
          const psArgs = [
            "-Action", "drag",
            "-X", String(p0.x),
            "-Y", String(p0.y),
            "-ToX", String(p1.x),
            "-ToY", String(p1.y),
            "-Button", args.button || "left",
            "-DurationMs", String(args.duration_ms ?? 500),
            "-Steps", String(args.steps ?? 20)
          ];
          if (args.scope !== "desktop") {
            if (args.pid) psArgs.push("-TargetPid", String(args.pid));
            if (args.window_id) psArgs.push("-WindowId", String(args.window_id));
          }
          const res = await runWin32DesktopFallback(psArgs, Math.max(15000, (args.duration_ms || 500) + 10000));
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_drag win32 fallback error] ${err?.message || err}` }], isError: true };
        }
      }
      return await callCuaTool("drag", args);
    }
  );

  // 22. Local WinRT OCR text-to-coordinate locator (zero public PNG upload, ideal for Canvas/WeChat games)
  server.tool(
    "desktop_ocr_find",
    "Run fast local Windows OCR (Chinese + English) on a window or full desktop without uploading any screenshot over the network. Returns exact (cx, cy) pixel coordinates of matched text (supports 'a|b' OR queries), and can immediately click the match when click=true.",
    {
      query: z.string().optional().default("").describe("Substring to find (case-insensitive, supports 'a|b' for multiple keywords; omit to dump all detected text lines)"),
      pid: z.number().int().optional().describe("Target window PID (pair with window_id; omit both to OCR full desktop)"),
      window_id: z.number().int().optional().describe("Target window HWND"),
      click: z.boolean().optional().default(false).describe("If true (live capture only; ignored when imagePath is set) and a match is found, immediately click match[matchIndex]"),
      matchIndex: z.number().int().min(0).optional().default(0).describe("Which match index to click when multiple matches exist (default 0)"),
      delivery_mode: z.enum(["background", "foreground"]).optional().describe("Click delivery mode when click=true (auto-falls back to foreground if background_unavailable)"),
      imagePath: z.string().optional().describe("Optional local image file path to OCR directly (supports offline tesseract/Apple Vision OCR on Linux/macOS)")
    },
    async ({ query, pid, window_id, click, matchIndex, delivery_mode, imagePath }) => {
      audit("desktop_ocr_find", { query, pid, window_id, click, matchIndex, hasImagePath: Boolean(imagePath) });
      if (!IS_WIN) {
        if (!imagePath) {
          return {
            content: [{ type: "text", text: `[desktop_ocr_find] Live screen capture OCR uses Windows WinRT OCR and requires Windows 10/11. On ${process.platform}, pass imagePath to run offline Apple Vision / Tesseract OCR.` }],
            isError: true
          };
        }
        try {
          const resolvedImg = resolveScreenshotOrPathSafe(imagePath);
          let text = "";
          let engine = "tesseract";
          if (process.platform === "darwin") {
            const swiftCode = `import Foundation\nimport Vision\nimport AppKit\nguard let img = NSImage(contentsOfFile: CommandLine.arguments[1]), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { exit(2) }\nlet req = VNRecognizeTextRequest()\nreq.recognitionLevel = .accurate\ntry VNImageRequestHandler(cgImage: cg).perform([req])\nfor obs in req.results ?? [] { if let top = obs.topCandidates(1).first { print(top.string) } }`;
            try {
              const res = await execFileAsync("swift", ["-e", swiftCode, resolvedImg], { timeout: 25000 });
              text = res.stdout || "";
              engine = "apple-vision";
            } catch {
              const res = await execFileAsync("tesseract", [resolvedImg, "stdout"], { timeout: 20000 });
              text = res.stdout || "";
            }
          } else {
            const res = await execFileAsync("tesseract", [resolvedImg, "stdout"], { timeout: 20000 });
            text = res.stdout || "";
          }
          const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const qTerms = String(query || "").split("|").map((s) => s.trim().toLowerCase()).filter(Boolean);
          const matches = qTerms.length ? lines.filter((l) => qTerms.some((t) => l.toLowerCase().includes(t))).map((l) => ({ text: l })) : [];
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, engine, lineCount: lines.length, lines, matches }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_ocr_find offline OCR error] ${err?.message || err}` }], isError: true };
        }
      }
      let tmpPng = null;
      let captureOrigin = { originX: 0, originY: 0 };
      try {
        if (imagePath) {
          tmpPng = resolveScreenshotOrPathSafe(imagePath);
        } else {
          const cap = normalizeCaptureResult(await captureToTempPng({ pid, window_id }));
          tmpPng = cap.file;
          captureOrigin = { originX: cap.originX, originY: cap.originY };
          recordFullResCaptureScale(pid, window_id, cap.originX, cap.originY);
        }
        const scriptPath = path.join(ROOT_DIR, "winrt-ocr.ps1");
        const ocrPs = "& $env:HUB_PS_SCRIPT -ImagePath $env:HUB_OCR_IMG -Query $env:HUB_OCR_QUERY";
        const { stdout } = await execPowershellAsync(
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(ocrPs, "utf16le").toString("base64")],
          {
            timeout: 20000,
            env: { ...process.env, HUB_PS_SCRIPT: scriptPath, HUB_OCR_IMG: tmpPng, HUB_OCR_QUERY: query || "" }
          }
        );
        const parsed = JSON.parse(stdout.trim());
        let clicked = null;
        let clickSkippedReason = null;
        if (click && imagePath) {
          clickSkippedReason = "Auto-click is disabled when imagePath is provided (static images may be scaled or stale; omit imagePath to OCR and click the live screen).";
        } else if (click && !imagePath && Array.isArray(parsed.matches) && parsed.matches[matchIndex]) {
          const m = parsed.matches[matchIndex];
          const clickX = (!pid && !window_id) ? (m.cx + captureOrigin.originX) : m.cx;
          const clickY = (!pid && !window_id) ? (m.cy + captureOrigin.originY) : m.cy;
          const clickRes = await clickWithFallback({ pid, window_id, x: clickX, y: clickY, delivery_mode });
          clicked = {
            target: m,
            isError: Boolean(clickRes.isError),
            result: clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "ok"
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ ...parsed, clicked, ...(clickSkippedReason ? { clickSkippedReason } : {}) }, null, 2) }]
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `[desktop_ocr_find error] ${err?.message || err}` }],
          isError: true
        };
      } finally {
        if (tmpPng && !imagePath) {
          try { fs.rmSync(tmpPng, { force: true }); } catch {}
        }
      }
    }
  );

  // 23. Local pixel template matching (C# coarse-to-fine NCC via template-match.ps1, zero public PNG upload)
  server.tool(
    "desktop_find_image",
    "Locate a local template PNG (e.g. red dot, icon, game button) inside a window or full desktop using fast local C# coarse-to-fine normalized cross-correlation (template-match.ps1). Optionally clicks the center (cx, cy) immediately when click=true.",
    {
      templatePath: z.string().describe("Absolute path to the template PNG/JPG image on this machine"),
      pid: z.number().int().optional().describe("Target window PID (pair with window_id; omit both to search full desktop)"),
      window_id: z.number().int().optional().describe("Target window HWND"),
      threshold: z.number().min(0.1).max(1.0).optional().default(0.8).describe("Match score threshold 0..1 (default 0.80)"),
      scales: z.string().optional().default("1.0").describe("Comma-separated scale factors to test, e.g. '1.0' or '0.8,0.9,1.0,1.1,1.2'"),
      click: z.boolean().optional().default(false).describe("If true and found=true, immediately click (cx, cy)"),
      delivery_mode: z.enum(["background", "foreground"]).optional()
    },
    async ({ templatePath, pid, window_id, threshold, scales, click, delivery_mode }) => {
      if (!IS_WIN) {
        audit("desktop_find_image", { templatePath, pid, window_id, threshold, scales, click, unsupportedPlatform: process.platform });
        return {
          content: [{ type: "text", text: `[desktop_find_image] Local .NET C# template matching uses Windows System.Drawing / PowerShell and requires Windows 10/11. Not supported on ${process.platform}.` }],
          isError: true
        };
      }
      const resolvedTemplate = resolveScreenshotOrPathSafe(templatePath);
      audit("desktop_find_image", { templatePath: resolvedTemplate, pid, window_id, threshold, scales, click });
      if (!fs.existsSync(resolvedTemplate)) {
        return { content: [{ type: "text", text: `Template image not found: ${resolvedTemplate}` }], isError: true };
      }
      let tmpPng = null;
      let captureOrigin = { originX: 0, originY: 0 };
      try {
        const cap = normalizeCaptureResult(await captureToTempPng({ pid, window_id }));
        tmpPng = cap.file;
        captureOrigin = { originX: cap.originX, originY: cap.originY };
        recordFullResCaptureScale(pid, window_id, cap.originX, cap.originY);
        const scriptPath = path.join(ROOT_DIR, "template-match.ps1");
        const tplPs = "& $env:HUB_PS_SCRIPT -ScreenPath $env:HUB_TPL_SCREEN -TemplatePath $env:HUB_TPL_IMG -Threshold ([double]$env:HUB_TPL_THRESH) -Scales $env:HUB_TPL_SCALES";
        const { stdout } = await execPowershellAsync(
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(tplPs, "utf16le").toString("base64")],
          {
            timeout: 25000,
            env: {
              ...process.env,
              HUB_PS_SCRIPT: scriptPath,
              HUB_TPL_SCREEN: tmpPng,
              HUB_TPL_IMG: resolvedTemplate,
              HUB_TPL_THRESH: String(threshold),
              HUB_TPL_SCALES: String(scales)
            }
          }
        );
        const parsed = JSON.parse(stdout.trim());
        let clicked = null;
        if (click && parsed.found) {
          const clickX = (!pid && !window_id) ? (parsed.cx + captureOrigin.originX) : parsed.cx;
          const clickY = (!pid && !window_id) ? (parsed.cy + captureOrigin.originY) : parsed.cy;
          const clickRes = await clickWithFallback({ pid, window_id, x: clickX, y: clickY, delivery_mode });
          clicked = {
            x: clickX,
            y: clickY,
            isError: Boolean(clickRes.isError),
            result: clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "ok"
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ ...parsed, clicked }, null, 2) }]
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `[desktop_find_image error] ${err?.message || err}` }],
          isError: true
        };
      } finally {
        if (tmpPng) {
          try { fs.rmSync(tmpPng, { force: true }); } catch {}
        }
      }
    }
  );

  // 30. Local Vision Inspect via free-tier Gemini Flash API (bypasses MCP image stripping & handles stylized game UI)
  server.tool(
    "vision_inspect",
    "Inspect a local image file (imagePath) OR a live window/desktop screenshot locally using free-tier Gemini Flash Vision API, returning pure-text analysis and real window pixel coordinates (pixelCoords, converted from 0~1000 normalized model coordinates). Bypasses MCP clients that strip image blocks and recognizes stylized game fonts/icons that WinRT OCR misses. Set click=true to auto-click the converted pixelCoords.",
    {
      prompt: z.string().describe("What to inspect or which button/icon to locate, e.g. 'Find the center coordinates of the 日常 button'"),
      imagePath: z.string().optional().describe("Optional absolute path to a local PNG/JPG to inspect (omit to capture live window or desktop)"),
      pid: z.number().int().optional().describe("Target window PID for live capture (pair with window_id; omit both to capture full desktop)"),
      window_id: z.number().int().optional().describe("Target window HWND for live capture"),
      model: z.string().optional().default("gemini-3.5-flash-lite"),
      maxDimension: z.number().int().min(256).max(2048).optional().default(1280),
      crop: z.object({
        x: z.number().min(0),
        y: z.number().min(0),
        width: z.number().min(1),
        height: z.number().min(1)
      }).optional().describe("Optional pixel crop region {x, y, width, height} before inspecting; returned pixelCoords are auto-offset back to full-image space"),
      click: z.boolean().optional().default(false).describe("If true (live capture only) and the answer contains {\"x\":0..1000,\"y\":0..1000}, convert to real pixelCoords and click immediately"),
      delivery_mode: z.enum(["background", "foreground"]).optional()
    },
    async ({ prompt, imagePath, pid, window_id, model, maxDimension, crop, click, delivery_mode }) => {
      audit("vision_inspect", { imagePath, pid, window_id, model, crop, click, prompt: prompt.slice(0, 120) });
      let tmpPng = null;
      let captureOrigin = { originX: 0, originY: 0 };
      try {
        let targetImg;
        if (imagePath) {
          targetImg = resolveScreenshotOrPathSafe(imagePath);
        } else {
          const cap = normalizeCaptureResult(await captureToTempPng({ pid, window_id }));
          tmpPng = cap.file;
          targetImg = cap.file;
          captureOrigin = { originX: cap.originX, originY: cap.originY };
          recordFullResCaptureScale(pid, window_id, cap.originX, cap.originY);
        }
        const res = await visionInspectGemini({
          imagePath: targetImg,
          prompt,
          tmpDir: TMP_CAPTURES_DIR,
          model,
          maxDimension,
          crop: crop || null,
          apiKey: config.visionGeminiApiKey || process.env.VISION_GEMINI_API_KEY || config.geminiApiKey || process.env.GEMINI_API_KEY,
          proxyUrl: config.visionProxyUrl || "",
          fallbackUrl: config.visionFallbackUrl || "",
          fallbackModels: config.visionFallbackModels
        });
        const allMatches = extractNormalizedCoords(res.answer);
        let pixelCoords = null;
        let allPixelCoords;
        const coordW = Number(res.cropApplied?.width || res.originalSize?.width || 0);
        const coordH = Number(res.cropApplied?.height || res.originalSize?.height || 0);
        if (allMatches.length > 0 && coordW > 0 && coordH > 0) {
          const w = Math.max(1, coordW);
          const h = Math.max(1, coordH);
          const ox = res.cropApplied ? Number(res.cropApplied.x) : 0;
          const oy = res.cropApplied ? Number(res.cropApplied.y) : 0;
          const toPixel = (nx, ny) => ({
            x: ox + Math.max(0, Math.min(w - 1, Math.round((Number(nx) * w) / 1000))),
            y: oy + Math.max(0, Math.min(h - 1, Math.round((Number(ny) * h) / 1000)))
          });
          const converted = allMatches.map((m) => ({
            normalized: { x: m.x, y: m.y },
            ...toPixel(m.x, m.y)
          }));
          pixelCoords = { x: converted[0].x, y: converted[0].y };
          if (converted.length > 1) {
            allPixelCoords = converted;
          }
        }
        let clicked = null;
        let clickSkippedReason = null;
        if (click && imagePath) {
          clickSkippedReason = "Auto-click is disabled when imagePath is provided (static images may be scaled or stale; omit imagePath to inspect and click the live screen).";
        } else if (click && !imagePath && pixelCoords) {
          const clickX = (!pid && !window_id) ? (pixelCoords.x + captureOrigin.originX) : pixelCoords.x;
          const clickY = (!pid && !window_id) ? (pixelCoords.y + captureOrigin.originY) : pixelCoords.y;
          const clickRes = await clickWithFallback({ pid, window_id, x: clickX, y: clickY, delivery_mode });
          clicked = {
            x: clickX,
            y: clickY,
            isError: Boolean(clickRes.isError),
            result: clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "ok"
          };
        }
        const out = { ...res, pixelCoords, ...(allPixelCoords ? { allPixelCoords } : {}), clicked, ...(clickSkippedReason ? { clickSkippedReason } : {}) };
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[vision_inspect error] ${err?.message || err}` }], isError: true };
      } finally {
        if (tmpPng) {
          try { fs.rmSync(tmpPng, { force: true }); } catch {}
        }
      }
    }
  );

  // 42. Extended CUA-Driver 0.73.1+ Desktop, Diagnostics & Visual Control
  server.tool(
    "desktop_window_control",
    "Extended cua-driver 0.73.1+ control: window/app ops, cursor/zoom/page, accessibility tree, diagnostics (health_report, verify_state, check_permissions), visual regions, recording/replay, cua run_script.",
    {
      action: z.enum([
        "set_window_frame",
        "launch_app",
        "kill_app",
        "list_apps",
        "invoke_menu",
        "set_value",
        "move_cursor",
        "get_cursor_position",
        "get_screen_size",
        "zoom",
        "page",
        "get_accessibility_tree",
        "health_report",
        "verify_state",
        "check_permissions",
        "parse_visual_regions",
        "start_recording",
        "stop_recording",
        "get_recording_state",
        "replay_trajectory",
        "run_script"
      ]),
      args: z.record(z.any()).optional().default({}).describe("Arguments passed directly to cua-driver")
    },
    async ({ action, args }) => {
      audit("desktop_window_control", { action });
      try {
        validateToolPathArgs(
          args,
          [
            "filePath", "file_path", "path", "scriptPath", "script_path",
            "outputPath", "output_path", "output_dir", "dir",
            "savePath", "save_path", "launch_path",
            "trajectoryPath", "trajectory_path", "cwd", "file", "files",
            "appPath", "app_path", "executable", "exe", "imagePath", "image_path",
            "screenshot_out_file"
          ],
          resolvePathSafe
        );
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_window_control security] ${err?.message || err}` }], isError: true };
      }
      return await callCuaTool(action, args || {}, 60000);
    }
  );
}
