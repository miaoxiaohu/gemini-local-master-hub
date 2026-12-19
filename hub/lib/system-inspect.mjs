import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileAsync, execPowershellAsync, buildPowershellInvocation, formatLocalTimestamp, stripPowershellClixml } from "./exec-utils.mjs";
import { compileSensitivePathMatcher } from "../security-core.mjs";

export function formatBytesHuman(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let val = n / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function detectFileEncoding(filePath, maxSampleBytes = 8192) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxSampleBytes);
    const n = fs.readSync(fd, buf, 0, maxSampleBytes, 0);
    if (n === 0) return "empty";
    const sample = buf.subarray(0, n);
    if (n >= 3 && sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf) return "utf8-bom";
    if (n >= 2 && sample[0] === 0xff && sample[1] === 0xfe) return "utf16le-bom";
    if (n >= 2 && sample[0] === 0xfe && sample[1] === 0xff) return "utf16be-bom";

    let nulCount = 0;
    let oddNulCount = 0;
    for (let i = 0; i < n; i++) {
      if (sample[i] === 0) {
        nulCount++;
        if (i % 2 === 1) oddNulCount++;
      }
    }
    if (nulCount > 0) {
      if (n >= 8 && oddNulCount >= Math.floor(n / 4) && oddNulCount >= nulCount * 0.8) {
        return "utf16le";
      }
      return "binary";
    }

    // Trim any incomplete trailing UTF-8 multibyte sequence at the sample cut boundary
    let end = n;
    if (n === maxSampleBytes) {
      let back = 0;
      while (back < 4 && end > 0 && (sample[end - 1] & 0xc0) === 0x80) {
        end--;
        back++;
      }
      if (end > 0 && (sample[end - 1] & 0x80) !== 0) end--;
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(sample.subarray(0, end));
      return "utf8";
    } catch {
      return "non-utf8-text";
    }
  } catch {
    return "unknown";
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function runPsEncoded(psScript, timeout = 12000) {
  const full = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue';\n${psScript}`;
  const encoded = Buffer.from(full, "utf16le").toString("base64");
  return execPowershellAsync(["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { timeout });
}

function matchesOrQuery(text, query) {
  const q = String(query || "").trim();
  if (!q) return true;
  const hay = String(text || "").toLowerCase();
  const terms = q.split("|").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (terms.length === 0) return true;
  return terms.some((t) => hay.includes(t));
}

function stripProxyCredentials(raw) {
  if (!raw) return "";
  return String(raw)
    .replace(/((?:https?|socks[45]h?):\/\/)[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(/(^|[;\s=])[^@\s/:;]+:[^@\s/;]+@(?=[a-z0-9._-])/gi, "$1[REDACTED]@");
}

async function statfsWithTimeout(targetPath, timeoutMs = 1500) {
  let timer = null;
  try {
    return await Promise.race([
      fs.promises.statfs(targetPath),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("statfs timeout")), timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getDiskSpaceList() {
  const disks = [];
  if (process.platform === "win32") {
    const letters = Array.from({ length: 24 }, (_, idx) => String.fromCharCode(67 + idx));
    const settled = await Promise.allSettled(
      letters.map(async (letter) => {
        const st = await statfsWithTimeout(`${letter}:\\`, 1500);
        const totalBytes = Number(st.bsize) * Number(st.blocks);
        const freeBytes = Number(st.bsize) * Number(st.bavail);
        if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
        const usedBytes = Math.max(0, totalBytes - freeBytes);
        const gib = 1073741824;
        const mib = 1048576;
        return {
          drive: `${letter}:`,
          freeGB: Number((freeBytes / gib).toFixed(2)),
          usedGB: Number((usedBytes / gib).toFixed(2)),
          totalGB: Number((totalBytes / gib).toFixed(2)),
          freeMB: Number((freeBytes / mib).toFixed(2)),
          usedMB: Number((usedBytes / mib).toFixed(2)),
          totalMB: Number((totalBytes / mib).toFixed(2)),
          humanFree: formatBytesHuman(freeBytes),
          humanTotal: formatBytesHuman(totalBytes),
          freePercent: Number(((freeBytes / totalBytes) * 100).toFixed(1)),
          usedPercent: Number(((usedBytes / totalBytes) * 100).toFixed(1)),
          freeBytes,
          totalBytes
        };
      })
    );
    for (const r of settled) {
      if (r.status === "fulfilled" && r.value) disks.push(r.value);
    }
    return disks;
  }

  try {
    const { stdout } = await execFileAsync("df", ["-Pk"], { timeout: 6000 });
    const lines = stdout.trim().split(/\r?\n/).slice(1);
    const gib = 1073741824;
    for (const ln of lines) {
      const m = ln.trim().match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
      if (!m) continue;
      const totalBytes = Number(m[2]) * 1024;
      const usedBytes = Number(m[3]) * 1024;
      const freeBytes = Number(m[4]) * 1024;
      if (totalBytes <= 0) continue;
      disks.push({
        filesystem: m[1],
        mount: m[6],
        freeGB: Number((freeBytes / gib).toFixed(2)),
        usedGB: Number((usedBytes / gib).toFixed(2)),
        totalGB: Number((totalBytes / gib).toFixed(2)),
        freePercent: Number(((freeBytes / totalBytes) * 100).toFixed(1)),
        usedPercent: Number(((usedBytes / totalBytes) * 100).toFixed(1)),
        freeBytes,
        totalBytes
      });
    }
    if (disks.length > 0) return disks;
  } catch {}

  try {
    const st = fs.statfsSync("/");
    const totalBytes = Number(st.bsize) * Number(st.blocks);
    const freeBytes = Number(st.bsize) * Number(st.bavail);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const gib = 1073741824;
    disks.push({
      mount: "/",
      freeGB: Number((freeBytes / gib).toFixed(2)),
      usedGB: Number((usedBytes / gib).toFixed(2)),
      totalGB: Number((totalBytes / gib).toFixed(2)),
      freePercent: Number(((freeBytes / totalBytes) * 100).toFixed(1)),
      usedPercent: Number(((usedBytes / totalBytes) * 100).toFixed(1)),
      freeBytes,
      totalBytes
    });
  } catch {}
  return disks;
}

async function probeSingleToolchain(name, versionArgs, { explicitPath = "", extraPaths = [] } = {}) {
  const isWin = process.platform === "win32";
  let resolvedPath = explicitPath && fs.existsSync(explicitPath) ? explicitPath : "";
  if (!resolvedPath && Array.isArray(extraPaths)) {
    for (const p of extraPaths) {
      if (p && fs.existsSync(p)) { resolvedPath = p; break; }
    }
  }

  if (!resolvedPath) {
    try {
      const locator = isWin ? "where.exe" : "which";
      const { stdout } = await execFileAsync(locator, [name], { timeout: 2500 });
      const candidates = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (isWin) {
        resolvedPath =
          candidates.find((c) => /\.(exe|cmd|bat)$/i.test(c)) ||
          candidates[0] ||
          "";
      } else {
        resolvedPath = candidates[0] || "";
      }
    } catch {
      return { name, installed: false };
    }
  }

  if (!resolvedPath) return { name, installed: false };

  // Special fast path for flutter: read SDK version file directly instead of invoking slow flutter CLI
  if (name === "flutter") {
    try {
      let realFlutter = resolvedPath;
      try { realFlutter = fs.realpathSync(resolvedPath); } catch {}
      const verFile = path.resolve(path.dirname(realFlutter), "..", "version");
      if (fs.existsSync(verFile)) {
        return {
          name,
          installed: true,
          path: resolvedPath,
          version: fs.readFileSync(verFile, "utf8").trim().split(/\r?\n/)[0]
        };
      }
    } catch {}
    return { name, installed: true, path: resolvedPath, version: "(installed; version file not found)" };
  }

  try {
    let stdout = "";
    let stderr = "";
    if (isWin && /\.(cmd|bat)$/i.test(resolvedPath)) {
      const psScript = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $ProgressPreference = 'SilentlyContinue'; $a = @(); if ($env:HUB_TOOL_ARGS_JSON) { $a = @(ConvertFrom-Json $env:HUB_TOOL_ARGS_JSON) }; $out = (& $env:HUB_TOOL_BIN @a 2>&1 | ForEach-Object { $_.ToString() }) -join \"`n\"; $code = $LASTEXITCODE; Write-Output $out; if ($null -ne $code -and $code -ne 0) { exit $code }";
      const enc = Buffer.from(psScript, "utf16le").toString("base64");
      ({ stdout, stderr } = await execPowershellAsync(
        ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", enc],
        {
          timeout: 5000,
          env: {
            ...process.env,
            HUB_TOOL_BIN: resolvedPath,
            HUB_TOOL_ARGS_JSON: JSON.stringify(versionArgs || [])
          }
        }
      ));
    } else {
      ({ stdout, stderr } = await execFileAsync(resolvedPath, versionArgs, { timeout: 5000 }));
    }
    const raw = stripPowershellClixml(stdout).trim() || stripPowershellClixml(stderr).trim();
    const firstLine = raw.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
    return { name, installed: true, healthy: Boolean(firstLine), path: resolvedPath, version: firstLine ? firstLine.slice(0, 140) : null };
  } catch (err) {
    const cleanErr = stripPowershellClixml(err?.stdout || err?.stderr || "").trim();
    const errLines = cleanErr.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const summary = errLines.slice(0, 2).join(" | ");
    const reason = summary ? summary.slice(0, 220) : (err?.killed ? "version check timed out" : `exit code ${err?.code ?? "unknown"}`);
    return { name, installed: true, healthy: false, path: resolvedPath, version: null, error: reason };
  }
}

export async function systemInspectSafe({
  action,
  dirPath = "",
  filePath = "",
  filePaths = [],
  query = "",
  maxResults = 50,
  includeSha256 = false,
  resolvePathSafe = (p) => path.resolve(p),
  isSensitivePath = null,
  redactText = null,
  rgPath = "",
  hubDir = ""
} = {}) {
  const act = String(action || "").trim().toLowerCase();
  const limit = Math.max(1, Math.min(150, Number(maxResults) || 50));
  const safeRedact = typeof redactText === "function" ? redactText : (s) => String(s ?? "");

  if (act === "disk_space") {
    const disks = await getDiskSpaceList();
    return { ok: true, action: "disk_space", platform: process.platform, disks };
  }

  if (act === "dir_size") {
    if (!dirPath) throw new Error("dirPath is required for action='dir_size'");
    const resolved = resolvePathSafe(dirPath);
    if (!fs.existsSync(resolved)) throw new Error(`Directory not found: ${resolved}`);
    if (!fs.statSync(resolved).isDirectory()) throw new Error(`Path is not a directory: ${resolved}`);

    const maxFiles = 50000;
    const maxMs = 8000;
    const started = Date.now();
    let totalFiles = 0;
    let totalDirs = 0;
    let totalBytes = 0;
    let skippedEntries = 0;
    let truncated = false;
    let truncateReason = "";

    const childStats = new Map();
    const topFiles = [];
    const pushTopFile = (entry) => {
      if (topFiles.length < 20) {
        topFiles.push(entry);
        topFiles.sort((a, b) => b.bytes - a.bytes);
      } else if (entry.bytes > topFiles[topFiles.length - 1].bytes) {
        topFiles[topFiles.length - 1] = entry;
        topFiles.sort((a, b) => b.bytes - a.bytes);
      }
    };

    const compiledSens = typeof isSensitivePath === "function" ? null : compileSensitivePathMatcher();
    const sensitiveCheck = typeof isSensitivePath === "function"
      ? isSensitivePath
      : (p) => compiledSens(p).blocked;

    const stack = [{ dir: resolved, bucket: null }];
    let checkedInDir = 0;
    while (stack.length > 0) {
      if (Date.now() - started > maxMs) {
        truncated = true;
        truncateReason = `time limit (${maxMs}ms)`;
        break;
      }
      const { dir, bucket } = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        skippedEntries++;
        continue;
      }
      for (const e of entries) {
        if (++checkedInDir % 250 === 0 && Date.now() - started > maxMs) {
          truncated = true;
          truncateReason = `time limit (${maxMs}ms)`;
          break;
        }
        if (totalFiles >= maxFiles) {
          truncated = true;
          truncateReason = `file limit (${maxFiles})`;
          break;
        }
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (sensitiveCheck(full)) {
          skippedEntries++;
          continue;
        }
        const topBucket = bucket || e.name;
        if (!childStats.has(topBucket)) {
          childStats.set(topBucket, { name: topBucket, isDirectory: e.isDirectory(), bytes: 0, files: 0 });
        }
        const rec = childStats.get(topBucket);

        if (e.isDirectory()) {
          totalDirs++;
          stack.push({ dir: full, bucket: topBucket });
        } else {
          let st;
          try {
            st = fs.lstatSync(full);
          } catch {
            skippedEntries++;
            continue;
          }
          if (!st.isFile()) continue;
          const sz = Number(st.size) || 0;
          totalFiles++;
          totalBytes += sz;
          rec.bytes += sz;
          rec.files += 1;
          pushTopFile({
            relPath: path.relative(resolved, full),
            bytes: sz,
            humanSize: formatBytesHuman(sz),
            mtimeIso: st.mtime.toISOString()
          });
        }
      }
      if (truncated) break;
    }

    const topChildren = [...childStats.values()]
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 15)
      .map((c) => ({
        name: c.name,
        isDirectory: c.isDirectory,
        files: c.files,
        bytes: c.bytes,
        humanSize: formatBytesHuman(c.bytes)
      }));

    return {
      ok: true,
      action: "dir_size",
      dirPath: resolved,
      totalFiles,
      totalDirs,
      totalBytes,
      totalHuman: formatBytesHuman(totalBytes),
      skippedEntries,
      truncated,
      ...(truncated ? { truncateReason } : {}),
      elapsedMs: Date.now() - started,
      topChildren,
      topFiles
    };
  }

  if (act === "file_stat") {
    const rawList = [];
    if (typeof filePath === "string" && filePath.trim()) rawList.push(filePath.trim());
    if (Array.isArray(filePaths)) {
      for (const p of filePaths) {
        if (typeof p === "string" && p.trim()) rawList.push(p.trim());
      }
    }
    if (rawList.length === 0) throw new Error("filePath or filePaths[] is required for action='file_stat'");

    // Normalize & deduplicate paths before enforcing the 30-file cap (case-insensitive on Windows & macOS APFS)
    const isCaseInsensitive = process.platform === "win32" || process.platform === "darwin";
    const seenKeys = new Set();
    const dedupEntries = [];
    for (const raw of rawList) {
      if (dedupEntries.length >= 30) break;
      let resolved;
      try {
        resolved = resolvePathSafe(raw);
      } catch (err) {
        const errKey = `err:${raw}`;
        if (!seenKeys.has(errKey)) {
          seenKeys.add(errKey);
          dedupEntries.push({ ok: false, raw, error: err?.message || String(err) });
        }
        continue;
      }
      let realKey = resolved;
      if (isCaseInsensitive) {
        try { realKey = (fs.realpathSync?.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved)).toLowerCase(); }
        catch { realKey = resolved.toLowerCase(); }
      }
      if (seenKeys.has(realKey)) continue;
      seenKeys.add(realKey);
      dedupEntries.push({ ok: true, resolved });
    }

    const items = dedupEntries.map((entry) => {
      if (!entry.ok) return { path: entry.raw, ok: false, error: entry.error };
      const resolved = entry.resolved;
      let lst;
      try {
        lst = fs.lstatSync(resolved);
      } catch {
        return { path: resolved, ok: true, exists: false };
      }
      try {
        const isSymlink = lst.isSymbolicLink();
        let st = lst;
        if (isSymlink) {
          try {
            st = fs.statSync(resolved);
          } catch {
            return { path: resolved, ok: true, exists: false, isSymlink: true, isDanglingSymlink: true };
          }
        }
        const info = {
          path: resolved,
          ok: true,
          exists: true,
          isFile: st.isFile(),
          isDirectory: st.isDirectory(),
          isSymlink,
          bytes: st.size,
          humanSize: formatBytesHuman(st.size),
          mtimeIso: st.mtime.toISOString(),
          mtimeLocal: formatLocalTimestamp(st.mtime),
          ctimeIso: st.ctime.toISOString()
        };
        if (st.isFile()) {
          const enc = detectFileEncoding(resolved);
          info.encoding = enc;
          let cachedBuf = null;
          if (enc !== "binary" && enc !== "unknown" && st.size <= 5 * 1024 * 1024) {
            try {
              cachedBuf = fs.readFileSync(resolved);
              if (cachedBuf.length === 0) {
                info.lineCount = 0;
              } else if (enc === "utf16le" || enc === "utf16le-bom" || enc === "utf16be-bom") {
                const startOff = (enc === "utf16le-bom" || enc === "utf16be-bom") ? 2 : 0;
                const isBE = enc === "utf16be-bom";
                let nl = 0;
                let lastWasLf = false;
                for (let i = startOff; i + 1 < cachedBuf.length; i += 2) {
                  const unit = isBE ? ((cachedBuf[i] << 8) | cachedBuf[i + 1]) : (cachedBuf[i] | (cachedBuf[i + 1] << 8));
                  lastWasLf = unit === 0x000a;
                  if (lastWasLf) nl++;
                }
                info.lineCount = cachedBuf.length <= startOff ? 0 : (lastWasLf ? nl : nl + 1);
              } else {
                let nl = 0;
                for (let i = 0; i < cachedBuf.length; i++) {
                  if (cachedBuf[i] === 10) nl++;
                }
                info.lineCount = cachedBuf[cachedBuf.length - 1] === 10 ? nl : nl + 1;
              }
            } catch {}
          }
          if (includeSha256 && st.size <= 20 * 1024 * 1024) {
            try {
              const hashBuf = cachedBuf || fs.readFileSync(resolved);
              info.sha256 = crypto.createHash("sha256").update(hashBuf).digest("hex");
            } catch {}
          }
        }
        return info;
      } catch (err) {
        return { path: resolved, ok: false, error: err?.message || String(err) };
      }
    });
    return { ok: true, action: "file_stat", count: items.length, items };
  }

  if (act === "toolchains") {
    const specs = [
      ["node", ["--version"]],
      ["npm", ["--version"]],
      ["pnpm", ["--version"]],
      ["yarn", ["--version"]],
      ["bun", ["--version"]],
      ["git", ["--version"]],
      ["python", ["--version"]],
      ["python3", ["--version"]],
      ["rustc", ["--version"]],
      ["cargo", ["--version"]],
      ["go", ["version"]],
      ["dotnet", ["--version"]],
      ["flutter", ["--version"]],
      ["java", ["-version"]],
      ["adb", ["version"]],
      ["ffmpeg", ["-version"]],
      ["cloudflared", ["--version"], "", hubDir ? [path.join(hubDir, "bin", process.platform === "win32" ? "cloudflared.exe" : "cloudflared")] : []],
      ["tailscale", ["version"]],
      ["gh", ["--version"]],
      ["rg", ["--version"], rgPath]
    ];

    const filteredSpecs = query
      ? specs.filter(([n]) => matchesOrQuery(n, query))
      : specs;

    const probed = await Promise.all(
      filteredSpecs.map(([name, args, explicit, extraPaths]) => probeSingleToolchain(name, args, { explicitPath: explicit || "", extraPaths: extraPaths || [] }))
    );

    const extras = {};
    let browsersTotalInstalledCount;
    if (process.platform === "win32") {
      if (!query || matchesOrQuery("webview2 edge", query)) {
        const regKeys = [
          "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
          "HKCU\\Software\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
        ];
        let wv2 = null;
        for (const rk of regKeys) {
          try {
            const { stdout } = await execFileAsync("reg.exe", ["query", rk, "/v", "pv"], { timeout: 2500 });
            const m = stdout.match(/pv\s+REG_SZ\s+([^\r\n]+)/i);
            if (m && m[1] && m[1].trim() !== "0.0.0.0") {
              wv2 = { installed: true, version: m[1].trim(), regKey: rk };
              break;
            }
          } catch {}
        }
        extras.webview2Runtime = wv2 || { installed: false };
      }

      if (!query || matchesOrQuery("msvc vs visual studio build tools", query)) {
        const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
        const vswhere = path.join(pf86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
        if (fs.existsSync(vswhere)) {
          try {
            const { stdout } = await execFileAsync(vswhere, ["-latest", "-products", "*", "-format", "json"], { timeout: 4000 });
            const arr = JSON.parse(stdout.trim() || "[]");
            extras.visualStudio = arr.map((v) => ({
              displayName: v.displayName,
              version: v.installationVersion,
              installationPath: v.installationPath
            }));
          } catch {
            extras.visualStudio = [{ vswhereFound: true, error: "failed to parse vswhere output" }];
          }
        } else {
          extras.visualStudio = [];
        }
      }

      const browserQueryTokens = String(query || "").toLowerCase().split(/[\s,|]+/).filter(Boolean);
      const browserKeywords = ["browser", "browsers", "chrome", "edge", "firefox"];
      const matchesBrowserToken = (token, keyword) => token === keyword || (token.length >= 3 && (keyword.includes(token) || token.includes(keyword)));
      const wantsBrowserProbe = !query ||
        browserQueryTokens.some((t) => browserKeywords.some((k) => matchesBrowserToken(t, k)));
      if (wantsBrowserProbe) {
        const localApp = process.env.LOCALAPPDATA || "";
        const prog = process.env.ProgramFiles || "C:\\Program Files";
        const prog86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
        const findFirst = (paths) => paths.find((p) => p && fs.existsSync(p)) || null;
        const allBrowsers = {
          chrome: findFirst([
            path.join(prog, "Google", "Chrome", "Application", "chrome.exe"),
            path.join(prog86, "Google", "Chrome", "Application", "chrome.exe"),
            ...(localApp ? [path.join(localApp, "Google", "Chrome", "Application", "chrome.exe")] : [])
          ]),
          edge: findFirst([
            path.join(prog86, "Microsoft", "Edge", "Application", "msedge.exe"),
            path.join(prog, "Microsoft", "Edge", "Application", "msedge.exe")
          ]),
          firefox: findFirst([
            path.join(prog, "Mozilla Firefox", "firefox.exe"),
            path.join(prog86, "Mozilla Firefox", "firefox.exe")
          ])
        };
        browsersTotalInstalledCount = Object.values(allBrowsers).filter(Boolean).length;
        if (!query || browserQueryTokens.some((t) => t === "browser" || t === "browsers")) {
          extras.browsers = allBrowsers;
        } else {
          const matchedBrowsers = {};
          for (const [bName, bPath] of Object.entries(allBrowsers)) {
            if (browserQueryTokens.some((t) => matchesBrowserToken(t, bName))) {
              matchedBrowsers[bName] = bPath;
            }
          }
          extras.browsers = matchedBrowsers;
        }
      }
    }

    const installed = probed.filter((t) => t.installed);
    const missing = probed.filter((t) => !t.installed).map((t) => t.name);
    const browsersInstalledCount = extras.browsers
      ? Object.values(extras.browsers).filter(Boolean).length
      : undefined;
    return {
      ok: true,
      action: "toolchains",
      platform: process.platform,
      installedCount: installed.length,
      cliInstalledCount: installed.length,
      ...(browsersInstalledCount !== undefined ? { browsersInstalledCount } : {}),
      ...(browsersTotalInstalledCount !== undefined ? { browsersTotalInstalledCount } : {}),
      installed,
      missing,
      ...(Object.keys(extras).length > 0 ? { extras } : {})
    };
  }

  if (act === "processes") {
    let list = [];
    if (process.platform === "win32") {
      const ps = `
        $arr = @(Get-CimInstance Win32_Process | ForEach-Object {
          [ordered]@{
            pid = [int]$_.ProcessId
            ppid = [int]$_.ParentProcessId
            name = [string]$_.Name
            workingSetMB = [math]::Round(($_.WorkingSetSize / 1MB), 1)
            startedAt = if ($_.CreationDate) { $_.CreationDate.ToString('o') } else { $null }
            commandLine = if ($_.CommandLine) { [string]$_.CommandLine } else { '' }
          }
        })
        ConvertTo-Json -InputObject $arr -Compress
      `;
      const { stdout } = await runPsEncoded(ps, 12000);
      const parsed = JSON.parse(stdout.trim() || "[]");
      list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
    } else {
      const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,rss=,args="], { timeout: 8000 });
      for (const ln of stdout.split(/\r?\n/)) {
        const m = ln.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
        if (!m) continue;
        const cmdLine = (m[4] || "").trim();
        const appMatch = cmdLine.match(/\/([^/]+\.app)\/Contents\/MacOS\/([^\s]+)/);
        const firstTok = cmdLine.split(/\s+/)[0] || "";
        const procName = appMatch ? appMatch[2] : (path.basename(firstTok) || firstTok);
        list.push({
          pid: Number(m[1]),
          ppid: Number(m[2]),
          workingSetMB: Number((Number(m[3]) / 1024).toFixed(1)),
          name: procName,
          commandLine: cmdLine
        });
      }
    }

    // Redact commandLine BEFORE query filtering so Secret Shield cannot be bypassed via query oracle
    const sanitizedList = list.map((p) => ({
      ...p,
      commandLine: safeRedact(String(p.commandLine || ""))
    }));
    const filtered = sanitizedList
      .filter((p) => matchesOrQuery(`${p.name} ${p.commandLine} ${p.pid}`, query))
      .sort((a, b) => (b.workingSetMB || 0) - (a.workingSetMB || 0));

    return {
      ok: true,
      action: "processes",
      totalMatched: filtered.length,
      shown: Math.min(filtered.length, limit),
      processes: filtered.slice(0, limit).map((p) => ({
        ...p,
        commandLine: String(p.commandLine || "").slice(0, 240)
      }))
    };
  }

  if (act === "listening_ports") {
    if (process.platform === "win32") {
      const ps = `
        $procMap = @{}
        Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procMap[$_.Id] = $_.ProcessName }
        $ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Sort-Object LocalPort | ForEach-Object {
          [ordered]@{
            localAddress = [string]$_.LocalAddress
            port = [int]$_.LocalPort
            pid = [int]$_.OwningProcess
            processName = [string]($procMap[[int]$_.OwningProcess])
          }
        })
        ConvertTo-Json -InputObject $ports -Depth 3 -Compress
      `;
      const { stdout } = await runPsEncoded(ps, 10000);
      const parsed = JSON.parse(stdout.trim() || "[]");
      const rawPorts = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
      const seenPort = new Set();
      const ports = rawPorts.filter((p) => {
        const k = `${p.port}:${p.pid}:${p.localAddress}`;
        if (seenPort.has(k)) return false;
        seenPort.add(k);
        return matchesOrQuery(`${p.port} ${p.processName} ${p.pid} ${p.localAddress}`, query);
      });
      return {
        ok: true,
        action: "listening_ports",
        listeningPortsTotal: ports.length,
        listeningPorts: ports.slice(0, limit)
      };
    }
    let portLines = [];
    try {
      let stdout = "";
      if (process.platform === "darwin") {
        ({ stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { timeout: 8000 }));
      } else {
        try {
          ({ stdout } = await execFileAsync("ss", ["-tlpnH"], { timeout: 8000 }));
        } catch {
          ({ stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { timeout: 8000 }));
        }
      }
      portLines = stdout.split(/\r?\n/).filter((l) => l.trim() && matchesOrQuery(l, query)).slice(0, limit);
    } catch {}
    return { ok: true, action: "listening_ports", platform: process.platform, listeningPortsRaw: portLines };
  }

  if (act === "scheduled_tasks") {
    if (process.platform === "win32") {
      const ps = `
        $tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskPath -notlike '\\Microsoft\\*' } | ForEach-Object {
          $a = $_.Actions | Select-Object -First 1
          [ordered]@{
            taskName = [string]$_.TaskName
            taskPath = [string]$_.TaskPath
            state = [string]$_.State
            execute = if ($a -and $a.Execute) { [string]$a.Execute } else { '' }
            arguments = if ($a -and $a.Arguments) { [string]$a.Arguments } else { '' }
          }
        })
        ConvertTo-Json -InputObject $tasks -Depth 3 -Compress
      `;
      const { stdout } = await runPsEncoded(ps, 12000);
      const parsed = JSON.parse(stdout.trim() || "[]");
      const rawTasks = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
      const tasks = rawTasks
        .map((t) => ({ ...t, arguments: safeRedact(String(t.arguments || "")) }))
        .filter((t) => matchesOrQuery(`${t.taskName} ${t.taskPath} ${t.execute} ${t.arguments}`, query))
        .map((t) => ({ ...t, arguments: t.arguments.slice(0, 180) }));
      return {
        ok: true,
        action: "scheduled_tasks",
        scheduledTasksTotal: tasks.length,
        scheduledTasks: tasks.slice(0, limit)
      };
    }
    return {
      ok: true,
      action: "scheduled_tasks",
      platform: process.platform,
      scheduledTasksTotal: 0,
      scheduledTasks: [],
      note: "Scheduled Tasks enumeration is supported on Windows; use cron/launchd inspection on POSIX."
    };
  }

  if (act === "services_and_tasks") {
    if (process.platform === "win32") {
      const ps = `
        $procMap = @{}
        Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procMap[$_.Id] = $_.ProcessName }
        $ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Sort-Object LocalPort | ForEach-Object {
          [ordered]@{
            localAddress = [string]$_.LocalAddress
            port = [int]$_.LocalPort
            pid = [int]$_.OwningProcess
            processName = [string]($procMap[[int]$_.OwningProcess])
          }
        })
        $tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskPath -notlike '\\Microsoft\\*' } | ForEach-Object {
          $a = $_.Actions | Select-Object -First 1
          [ordered]@{
            taskName = [string]$_.TaskName
            taskPath = [string]$_.TaskPath
            state = [string]$_.State
            execute = if ($a -and $a.Execute) { [string]$a.Execute } else { '' }
            arguments = if ($a -and $a.Arguments) { [string]$a.Arguments } else { '' }
          }
        })
        ConvertTo-Json -InputObject ([ordered]@{ listeningPorts = $ports; scheduledTasks = $tasks }) -Depth 4 -Compress
      `;
      const { stdout } = await runPsEncoded(ps, 12000);
      const parsed = JSON.parse(stdout.trim() || "{}");
      const rawPorts = Array.isArray(parsed.listeningPorts) ? parsed.listeningPorts : [];
      const rawTasks = Array.isArray(parsed.scheduledTasks) ? parsed.scheduledTasks : [];

      // Deduplicate identical (port, pid, localAddress) entries
      const seenPort = new Set();
      const ports = rawPorts.filter((p) => {
        const k = `${p.port}:${p.pid}:${p.localAddress}`;
        if (seenPort.has(k)) return false;
        seenPort.add(k);
        return matchesOrQuery(`${p.port} ${p.processName} ${p.pid} ${p.localAddress}`, query);
      });
      const tasks = rawTasks
        .map((t) => ({ ...t, arguments: safeRedact(String(t.arguments || "")) }))
        .filter((t) => matchesOrQuery(`${t.taskName} ${t.taskPath} ${t.execute} ${t.arguments}`, query))
        .map((t) => ({ ...t, arguments: t.arguments.slice(0, 180) }));

      return {
        ok: true,
        action: "services_and_tasks",
        listeningPortsTotal: ports.length,
        listeningPorts: ports.slice(0, limit),
        scheduledTasksTotal: tasks.length,
        scheduledTasks: tasks.slice(0, limit)
      };
    }

    let portLines = [];
    try {
      let stdout = "";
      if (process.platform === "darwin") {
        ({ stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { timeout: 8000 }));
      } else {
        try {
          ({ stdout } = await execFileAsync("ss", ["-tlpnH"], { timeout: 8000 }));
        } catch {
          ({ stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { timeout: 8000 }));
        }
      }
      portLines = stdout.split(/\r?\n/).filter((l) => l.trim() && matchesOrQuery(l, query)).slice(0, limit);
    } catch {}
    return { ok: true, action: "services_and_tasks", platform: process.platform, listeningPortsRaw: portLines };
  }

  if (act === "machine_overview") {
    const cpus = os.cpus() || [];
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const gib = 1073741824;

    const [disks, winExtra] = await Promise.all([
      getDiskSpaceList(),
      process.platform === "win32"
        ? runPsEncoded(`
            $gpus = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object {
              [ordered]@{
                name = [string]$_.Name
                adapterRamGB = if ($_.AdapterRAM) { [math]::Round(($_.AdapterRAM / 1GB), 2) } else { $null }
                driverVersion = [string]$_.DriverVersion
                resolution = if ($_.CurrentHorizontalResolution) { "$($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)" } else { $null }
              }
            })
            $inet = Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue
            ConvertTo-Json -InputObject ([ordered]@{
              gpus = $gpus
              winProxyEnable = [bool]($inet.ProxyEnable -eq 1)
              winProxyServer = if ($inet.ProxyServer) { [string]$inet.ProxyServer } else { '' }
            }) -Depth 4 -Compress
          `, 8000)
          .then(({ stdout }) => JSON.parse(stdout.trim() || "{}"))
          .catch(() => ({}))
        : Promise.resolve({})
    ]);

    const envProxy = {};
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
      if (process.env[k]) envProxy[k] = stripProxyCredentials(process.env[k]);
    }

    return {
      ok: true,
      action: "machine_overview",
      os: {
        platform: process.platform,
        release: os.release(),
        version: typeof os.version === "function" ? os.version() : "",
        arch: os.arch(),
        hostname: os.hostname(),
        uptimeHours: Number((os.uptime() / 3600).toFixed(2))
      },
      nodeVersion: process.version,
      cpu: {
        model: cpus[0]?.model || "unknown",
        cores: cpus.length,
        speedMHz: cpus[0]?.speed || 0
      },
      memory: {
        totalGB: Number((totalMem / gib).toFixed(2)),
        usedGB: Number((usedMem / gib).toFixed(2)),
        freeGB: Number((freeMem / gib).toFixed(2)),
        usedPercent: Number(((usedMem / totalMem) * 100).toFixed(1))
      },
      ...(Array.isArray(winExtra.gpus) ? { gpus: winExtra.gpus } : {}),
      proxy: {
        ...(process.platform === "win32" ? {
          systemProxyEnabled: Boolean(winExtra.winProxyEnable),
          systemProxyServer: stripProxyCredentials(winExtra.winProxyServer || "")
        } : {}),
        env: envProxy
      },
      disks
    };
  }

  throw new Error(`Unsupported system_inspect action '${action}'. Supported: disk_space, dir_size, file_stat, toolchains, processes, listening_ports, scheduled_tasks, services_and_tasks, machine_overview.`);
}



