import { z } from "zod";
import { isLoopbackHttpUrl, validateToolPathArgs } from "../security-core.mjs";

export function assertSafeBrowserNavigationUrl(rawUrl, cfg = {}) {
  if (rawUrl === undefined || rawUrl === null) return;
  const trimmed = String(rawUrl).trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid navigation URL "${trimmed.slice(0, 120)}".`);
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== "http:" && proto !== "https:") {
    throw new Error(`Refused browser navigation to disallowed scheme "${proto}" (only http:// and https:// are permitted).`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    host === "169.254.169.254" ||
    host === "169.254.170.2" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "fd00:ec2::254" ||
    host === "::ffff:169.254.169.254" ||
    host === "::ffff:a9fe:a9fe" ||
    host === "::ffff:169.254.170.2" ||
    host === "::ffff:a9fe:aa02"
  ) {
    throw new Error(`Refused browser navigation to cloud metadata host "${host}".`);
  }
  const isLoopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0.0.0.0" ||
    host === "::" ||
    /^127\./.test(host) ||
    /^::ffff:(?:127\.|7f[0-9a-f]{2}:|0\.0\.0\.0$|0:0$)/i.test(host);
  if (isLoopback) {
    const effectivePort = parsed.port ? Number(parsed.port) : (proto === "https:" ? 443 : 80);
    const hubPort = Number(cfg?.port) || 28790;
    const adminPort = Number(cfg?.adminPort) || (hubPort + 1);
    if (effectivePort === hubPort || effectivePort === adminPort) {
      throw new Error(`Refused browser navigation to local Hub/Admin Console endpoint (${parsed.origin}).`);
    }
  }
}

export function registerBrowserTools(server, ctx) {
  const {
    IS_STDIO_MODE,
    requestClientId,
    getConfig,
    audit,
    resolvePathSafe,
    notifyDesktop,
    callCuaTool,
    callDevtoolsTool,
    getDevtoolsStatus
  } = ctx;

  // 36. CUA-Driver Browser Automation (human-like browser control via cua-driver 0.73.1+)
  server.tool(
    "browser_cua",
    "Control local browsers via cua-driver 0.73.1+. Get pid/window_id from desktop_list_windows, call 'prepare' ({pid, window_id, strategy:{kind:'existing_profile'}}) before 'get_state'.",
    {
      action: z.enum([
        "prepare",
        "get_state",
        "navigate",
        "click",
        "type",
        "select",
        "dialog",
        "download",
        "set_input_files",
        "pointer",
        "motion_policy"
      ]).describe("cua-driver browser action"),
      args: z.record(z.any()).optional().default({}).describe("Action arguments passed directly to cua-driver (e.g. {pid, window_id, strategy:{kind:'existing_profile'}} for prepare; {target_id, tab_id, url} for navigate; {target_id, tab_id, files:[...]} for set_input_files).")
    },
    async ({ action, args }) => {
      const toolMap = {
        prepare: "browser_prepare",
        get_state: "get_browser_state",
        navigate: "browser_navigate",
        click: "browser_click",
        type: "browser_type",
        select: "browser_select",
        dialog: "browser_dialog",
        download: "browser_download",
        set_input_files: "browser_set_input_files",
        pointer: "browser_pointer",
        motion_policy: "browser_motion_policy"
      };
      const cuaTool = toolMap[action];
      audit("browser_cua", { action, cuaTool });
      try {
        if (action === "navigate" || (args && typeof args.url === "string")) {
          assertSafeBrowserNavigationUrl(args?.url, getConfig?.() || {});
        }
        validateToolPathArgs(
          args,
          [
            "files", "paths", "file", "filePath", "file_path", "path",
            "destination_root", "output_dir", "savePath", "save_path",
            "outputPath", "output_path", "screenshot_out_file"
          ],
          resolvePathSafe
        );
      } catch (err) {
        return { content: [{ type: "text", text: `[browser_cua security] ${err?.message || err}` }], isError: true };
      }
      return await callCuaTool(cuaTool, args || {}, 60000);
    }
  );

  // 37. Chrome DevTools MCP Bridge (Full 33-tool parity; auto-attaches to 9222 / browserUrl / autoConnect)
  server.tool(
    "browser_devtools",
    "Chrome DevTools via chrome-devtools-mcp (all 33 actions). Auto-attaches to http://127.0.0.1:9222 or launches an isolated profile.",
    {
      action: z.enum([
        "list_pages",
        "new_page",
        "select_page",
        "close_page",
        "navigate_page",
        "take_snapshot",
        "take_screenshot",
        "click",
        "hover",
        "drag",
        "fill",
        "fill_form",
        "type_text",
        "press_key",
        "upload_file",
        "evaluate_script",
        "list_console_messages",
        "get_console_message",
        "list_network_requests",
        "get_network_request",
        "wait_for",
        "handle_dialog",
        "emulate",
        "resize_page",
        "get_css_styles",
        "lighthouse_audit",
        "performance_start_trace",
        "performance_stop_trace",
        "performance_analyze_insight",
        "take_heapsnapshot",
        "set_logpoints",
        "screencast_start",
        "screencast_stop"
      ]).describe("chrome-devtools-mcp tool name"),
      args: z.record(z.any()).optional().default({}).describe("Tool arguments passed directly to chrome-devtools-mcp"),
      reconnect: z.boolean().optional().default(false).describe("Reset and re-probe/re-attach the DevTools bridge before running action"),
      browserUrl: z.string().optional().describe("Optional Chrome remote debugging URL override when reconnect=true")
    },
    async ({ action, args, reconnect, browserUrl }) => {
      audit("browser_devtools", { action, reconnect, ...(browserUrl ? { browserUrl } : {}) });
      if (browserUrl && !isLoopbackHttpUrl(browserUrl)) {
        return {
          content: [{ type: "text", text: `[browser_devtools security] Refused non-loopback browserUrl "${browserUrl}". Only http(s)://127.0.0.1, localhost, or [::1] are permitted.` }],
          isError: true
        };
      }
      try {
        if ((action === "new_page" || action === "navigate_page") && args?.url !== undefined) {
          assertSafeBrowserNavigationUrl(args.url, getConfig?.() || {});
        }
        validateToolPathArgs(
          args,
          ["filePath", "filePaths", "path", "outputPath", "outputDirPath", "savePath", "files", "requestFilePath", "responseFilePath"],
          resolvePathSafe
        );
      } catch (err) {
        return { content: [{ type: "text", text: `[browser_devtools security] ${err?.message || err}` }], isError: true };
      }
      return await callDevtoolsTool(action, args || {}, 60000, {
        clientId: requestClientId,
        reconnect: Boolean(reconnect || browserUrl),
        browserUrl: browserUrl || "",
        persistBrowserUrl: Boolean(reconnect)
      });
    }
  );

  // 53. Human-in-the-loop browser handoff alert (2FA, CAPTCHA, manual login/approval)
  server.tool(
    "browser_ask_user",
    "Pause automated browser flow and alert the local user via desktop notification to perform a manual step (login, 2FA, CAPTCHA, or confirmation) in the open Chrome tab, without ever attempting to bypass security checks.",
    {
      reason: z.string().describe("Concise reason human action is needed (e.g. 'Complete 2FA login' or 'Solve CAPTCHA')"),
      instructions: z.string().optional().default("").describe("Step-by-step instructions for the user"),
      url: z.string().optional().default("").describe("Current browser URL for context"),
      waitSec: z.number().int().min(0).max(45).optional().default(0).describe("Optional short wait (0-45s, default 0 returns immediately so cloud client can prompt the user)")
    },
    async ({ reason, instructions, url, waitSec }) => {
      audit("browser_ask_user", { reason: reason.slice(0, 120), url: url.slice(0, 120), waitSec });
      const cfg = getConfig?.() || {};
      const msg = [reason, instructions, url].filter(Boolean).join(" — ");
      const notified = (!IS_STDIO_MODE && cfg.desktopNotifications !== false)
        ? Boolean(notifyDesktop("Gemini Hub — Browser Action Needed", msg, { minIntervalMs: 1000 }))
        : false;
      if (waitSec > 0) {
        await new Promise((r) => setTimeout(r, waitSec * 1000));
      }
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            ok: true,
            handoffRequired: true,
            notified,
            clientId: requestClientId,
            reason,
            instructions: instructions || null,
            url: url || null,
            devtoolsStatus: getDevtoolsStatus(),
            nextStep: "Ask the user to confirm once the manual browser step is complete, then resume in the same tab."
          }, null, 2)
        }]
      };
    }
  );
}
