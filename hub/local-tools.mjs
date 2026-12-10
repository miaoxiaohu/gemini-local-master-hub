import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn, spawnSync } from "node:child_process";

const DEFAULT_EXCLUDES = new Set([
  ".git",
  "node_modules",
  "library",
  "temp",
  "build",
  "dist",
  ".next",
  "__pycache__",
  ".venv",
  "venv",
  "tmp_captures",
  "_backup"
]);

function execFileAsync(exe, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function killTreeSyncOrAsync(pid, child) {
  if (pid && process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 8000 }, () => {
        try { child?.kill("SIGKILL"); } catch {}
        resolve();
      });
    });
  }
  if (pid && process.platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); } catch {}
  }
  try { child?.kill("SIGKILL"); } catch {}
  return Promise.resolve();
}

function execManagedProcess(exe, args, { cwd, env, timeoutMs = 45000, maxOutputBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer = null;

    const child = spawn(exe, args, {
      cwd,
      env: env || process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const done = (err, code) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (timedOut) {
        const e = new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s`);
        e.code = 124;
        e.timedOut = true;
        e.stdout = stdout;
        e.stderr = `${stderr}\n[Timed out after ${Math.round(timeoutMs / 1000)}s; process tree terminated]`.trim();
        reject(e);
        return;
      }
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      if (code !== 0) {
        const e = new Error(`Process exited with code ${code}`);
        e.code = code;
        e.stdout = stdout;
        e.stderr = stderr;
        reject(e);
        return;
      }
      resolve({ stdout, stderr });
    };

    if (timeoutMs > 0) {
      timer = setTimeout(async () => {
        if (settled) return;
        timedOut = true;
        await killTreeSyncOrAsync(child.pid, child);
        try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
        done(null, 124);
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }

    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
      if (stdout.length > maxOutputBytes) stdout = stdout.slice(-maxOutputBytes);
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
      if (stderr.length > maxOutputBytes) stderr = stderr.slice(-maxOutputBytes);
    });
    child.on("error", (err) => done(err, 1));
    child.on("close", (code) => done(null, code ?? 0));
  });
}

function formatLocalDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// 1. Safe surgical edit_file (preserves UTF-8 BOM and CRLF/LF)
let EDIT_BACKUP_DIR = path.join(os.tmpdir(), "gemini-hub-edit-backups");
export function configureEditBackupDir(dir) {
  if (dir && typeof dir === "string") EDIT_BACKUP_DIR = dir;
}
export function getEditBackupDir() {
  return EDIT_BACKUP_DIR;
}
function saveEditBackup(filePath, origBuf) {
  try {
    fs.mkdirSync(EDIT_BACKUP_DIR, { recursive: true });
    const safeBase = path.basename(filePath).replace(/[^\w.\-]+/g, "_").slice(0, 80);
    const p = path.join(EDIT_BACKUP_DIR, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${safeBase}.bak`);
    fs.writeFileSync(p, origBuf);
    fs.writeFileSync(`${p}.json`, JSON.stringify({ originalPath: filePath, savedAt: new Date().toISOString(), bytes: origBuf.length }));
    return p;
  } catch {
    return null;
  }
}
function findUniqueTrimmedBlockMatch(normRaw, normTarget) {
  const rawLines = normRaw.split("\n");
  const targetLines = normTarget.split("\n");
  const trimmedTarget = targetLines.map((l) => l.trim());
  // Guard: require at least one meaningful non-empty line to avoid matching blank lines
  if (!trimmedTarget.some((l) => l.length > 0)) return { matches: [] };
  const matches = [];
  for (let i = 0; i <= rawLines.length - targetLines.length; i++) {
    let ok = true;
    for (let j = 0; j < targetLines.length; j++) {
      if (rawLines[i + j].trim() !== trimmedTarget[j]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push(i);
    if (matches.length > 1) break;
  }
  return { matches, rawLines, targetLines };
}

function applyIndentationShift(replacementText, fileFirstLine, targetFirstLine) {
  const fileIndent = (fileFirstLine.match(/^([ \t]*)/) || ["", ""])[1];
  const targetIndent = (targetFirstLine.match(/^([ \t]*)/) || ["", ""])[1];
  if (fileIndent === targetIndent) return replacementText;
  const lines = replacementText.split("\n");
  const nonEmptyIndents = lines.filter((l) => l.trim().length > 0).map((l) => (l.match(/^([ \t]*)/) || ["", ""])[1]);
  // Find longest common leading whitespace prefix across all non-empty replacement lines
  let commonRepIndent = nonEmptyIndents[0] || "";
  for (let i = 1; i < nonEmptyIndents.length; i++) {
    const cur = nonEmptyIndents[i];
    let k = 0;
    while (k < commonRepIndent.length && k < cur.length && commonRepIndent[k] === cur[k]) k++;
    commonRepIndent = commonRepIndent.slice(0, k);
  }
  const baseToStrip = (targetIndent && nonEmptyIndents.every((ind) => ind.startsWith(targetIndent)))
    ? targetIndent
    : commonRepIndent;
  return lines.map((line) => {
    if (!line.trim()) return line;
    const stripped = baseToStrip && line.startsWith(baseToStrip) ? line.slice(baseToStrip.length) : line;
    return fileIndent + stripped;
  }).join("\n");
}

function findClosestLineHint(normRaw, normTarget) {
  const rawLines = normRaw.split("\n");
  const firstMeaningful = normTarget.split("\n").map((l) => l.trim()).find((l) => l.length >= 4);
  if (!firstMeaningful) return null;
  const targetTokens = new Set(firstMeaningful.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 2));
  if (targetTokens.size === 0) return null;
  let best = { line: 0, score: 0, preview: "" };
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    const lineTokens = trimmed.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 2);
    if (!lineTokens.length) continue;
    let overlap = 0;
    for (const tk of lineTokens) if (targetTokens.has(tk)) overlap++;
    const score = overlap / Math.max(targetTokens.size, lineTokens.length);
    if (score > best.score) {
      best = { line: i + 1, score: Number(score.toFixed(2)), preview: trimmed.slice(0, 140) };
    }
  }
  return best.score >= 0.35 ? best : null;
}

export function editFileSafe({ filePath, target, replacement, replaceAll = false, dryRun = false, fuzzyMatch = true }) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const buf = fs.readFileSync(filePath);
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const raw = (hasBom ? buf.subarray(3) : buf).toString("utf8");
  const isCrlf = raw.includes("\r\n");

  // Normalize to LF for matching so callers never trip over CRLF vs LF
  const normRaw = raw.replace(/\r\n/g, "\n");
  const normTarget = target.replace(/\r\n/g, "\n");
  const normReplacement = replacement.replace(/\r\n/g, "\n");

  if (!normTarget) throw new Error("target must be a non-empty string.");

  let count = 0;
  let pos = 0;
  while (true) {
    const idx = normRaw.indexOf(normTarget, pos);
    if (idx === -1) break;
    count++;
    pos = idx + normTarget.length;
  }

  let matchMode = "exact";
  let nextNorm = null;
  let replacedCount = 0;

  if (count === 0) {
    if (fuzzyMatch && !replaceAll) {
      const fz = findUniqueTrimmedBlockMatch(normRaw, normTarget);
      if (fz.matches.length === 1) {
        const startIdx = fz.matches[0];
        const nonEmptyOffset = fz.targetLines.findIndex((l) => l.trim().length > 0);
        const refIdx = nonEmptyOffset >= 0 ? nonEmptyOffset : 0;
        const shiftedRep = applyIndentationShift(
          normReplacement,
          fz.rawLines[startIdx + refIdx] || "",
          fz.targetLines[refIdx] || ""
        );
        const updatedLines = [
          ...fz.rawLines.slice(0, startIdx),
          ...shiftedRep.split("\n"),
          ...fz.rawLines.slice(startIdx + fz.targetLines.length)
        ];
        nextNorm = updatedLines.join("\n");
        matchMode = "fuzzy-whitespace";
        replacedCount = 1;
      } else if (fz.matches.length > 1) {
        return {
          ok: false,
          error: "Target not found verbatim, and whitespace-tolerant match was ambiguous (>1 locations). Provide more surrounding context.",
          matchCount: 0
        };
      }
    }
    if (nextNorm === null) {
      const hint = findClosestLineHint(normRaw, normTarget);
      return {
        ok: false,
        error: "Target text not found in file.",
        matchCount: 0,
        ...(hint ? { closestMatchHint: hint } : {})
      };
    }
  } else if (count > 1 && !replaceAll) {
    return {
      ok: false,
      error: `Target matched ${count} times. Provide more surrounding context or set replaceAll=true.`,
      matchCount: count
    };
  } else {
    nextNorm = replaceAll
      ? normRaw.split(normTarget).join(normReplacement)
      : normRaw.replace(normTarget, () => normReplacement);
    replacedCount = replaceAll ? count : 1;
  }

  const restored = isCrlf ? nextNorm.replace(/\n/g, "\r\n") : nextNorm;
  const outBuf = hasBom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(restored, "utf8")])
    : Buffer.from(restored, "utf8");

  let backupPath = null;
  if (!dryRun) {
    backupPath = saveEditBackup(filePath, buf);
    fs.writeFileSync(filePath, outBuf);
  }
  return {
    ok: true,
    dryRun,
    filePath,
    matchMode,
    replacedCount,
    preservedEol: isCrlf ? "CRLF" : "LF",
    preservedBom: hasBom,
    bytesBefore: buf.length,
    bytesAfter: outBuf.length,
    ...(backupPath ? { backupPath, undoHint: "Restore with fs_manage(action='restore_backup', sourcePath=backupPath)." } : {})
  };
}

// Simple wildcard (* and ?) matcher
function globToRegex(pattern) {
  const esc = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}$`, "i");
}

// 2. Pure Node recursive find_files
export function findFilesSafe({ rootDir, pattern = "*", maxResults = 100, excludeDirs = [], maxDirsScanned = 15000, maxScanMs = 15000 }) {
  if (!fs.existsSync(rootDir)) {
    throw new Error(`Directory not found: ${rootDir}`);
  }
  const excludes = new Set([...DEFAULT_EXCLUDES, ...excludeDirs.map((d) => d.toLowerCase())]);
  const re = globToRegex(pattern);
  const results = [];
  let scannedDirs = 0;
  let truncated = false;
  let limitReason = null;
  const deadline = Date.now() + maxScanMs;

  function walk(dir) {
    if (results.length >= maxResults) {
      truncated = true;
      limitReason = limitReason || "maxResults";
      return;
    }
    if (scannedDirs >= maxDirsScanned) {
      truncated = true;
      limitReason = limitReason || "maxDirsScanned";
      return;
    }
    if (scannedDirs > 0 && scannedDirs % 200 === 0 && Date.now() > deadline) {
      truncated = true;
      limitReason = limitReason || "maxScanMs";
      return;
    }
    scannedDirs++;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (results.length >= maxResults) {
        truncated = true;
        limitReason = limitReason || "maxResults";
        return;
      }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!excludes.has(e.name.toLowerCase())) {
          walk(full);
        }
      } else if (e.isFile()) {
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        if (re.test(e.name) || re.test(rel)) {
          results.push(rel);
        }
      }
    }
  }

  walk(rootDir);
  return { rootDir, pattern, count: results.length, truncated, ...(limitReason ? { limitReason } : {}), scannedDirs, files: results };
}

// 3. Pure Node zero-dependency grep_search (supports contextLines, path-aware fileGlob & filesOnly)
export function grepSearchSafe({
  rootDir,
  query,
  isRegex = false,
  caseSensitive = false,
  fileGlob = "*",
  maxResults = 80,
  excludeDirs = [],
  contextLines = 0,
  filesOnly = false,
  maxFilesScanned = 8000,
  maxScanMs = 15000
}) {
  if (!fs.existsSync(rootDir)) {
    throw new Error(`Directory not found: ${rootDir}`);
  }
  if (typeof query !== "string" || query.length === 0) {
    throw new Error("query must be a non-empty string.");
  }
  const ctx = Math.max(0, Math.min(5, Number(contextLines) || 0));
  const excludes = new Set([...DEFAULT_EXCLUDES, ...excludeDirs.map((d) => d.toLowerCase())]);
  const fileRe = globToRegex(fileGlob);
  const searchRe = isRegex
    ? new RegExp(query, caseSensitive ? "" : "i")
    : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "" : "i");

  const matches = [];
  let filesSearched = 0;
  let truncated = false;
  let limitReason = null;
  const MAX_FILE_BYTES = 2 * 1024 * 1024;
  const deadline = Date.now() + maxScanMs;

  function walk(dir) {
    if (matches.length >= maxResults) {
      truncated = true;
      limitReason = limitReason || "maxResults";
      return;
    }
    if (filesSearched >= maxFilesScanned) {
      truncated = true;
      limitReason = limitReason || "maxFilesScanned";
      return;
    }
    if (Date.now() > deadline) {
      truncated = true;
      limitReason = limitReason || "maxScanMs";
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (matches.length >= maxResults) {
        truncated = true;
        limitReason = limitReason || "maxResults";
        return;
      }
      if (filesSearched >= maxFilesScanned) {
        truncated = true;
        limitReason = limitReason || "maxFilesScanned";
        return;
      }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!excludes.has(e.name.toLowerCase())) walk(full);
        continue;
      }
      if (!e.isFile()) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (!fileRe.test(e.name) && !fileRe.test(rel)) continue;

      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.size === 0 || stat.size > MAX_FILE_BYTES) continue;

      let buf;
      try {
        buf = fs.readFileSync(full);
      } catch {
        continue;
      }
      // Skip binary files (NUL byte in first 4KB)
      const probeLen = Math.min(buf.length, 4096);
      let isBin = false;
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) {
          isBin = true;
          break;
        }
      }
      if (isBin) continue;

      filesSearched++;
      const lines = buf.toString("utf8").split(/\r?\n/);
      const hitIndices = [];
      for (let i = 0; i < lines.length; i++) {
        if (searchRe.test(lines[i])) hitIndices.push(i);
      }
      if (hitIndices.length === 0) continue;
      if (filesOnly) {
        matches.push(rel);
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
        continue;
      }
      const hitSet = ctx > 0 ? new Set(hitIndices) : null;
      const emittedLines = ctx > 0 ? new Set() : null;
      for (const i of hitIndices) {
        if (ctx > 0) {
          const lo = Math.max(0, i - ctx);
          const hi = Math.min(lines.length - 1, i + ctx);
          for (let j = lo; j <= hi; j++) {
            if (emittedLines.has(j)) continue;
            emittedLines.add(j);
            const mark = hitSet.has(j) ? ":" : "-";
            matches.push(`${rel}${mark}${j + 1}${mark} ${lines[j].trim().slice(0, 220)}`);
            if (matches.length >= maxResults) {
              truncated = true;
              return;
            }
          }
        } else {
          matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 220)}`);
          if (matches.length >= maxResults) {
            truncated = true;
            return;
          }
        }
      }
    }
  }

  walk(rootDir);
  return { rootDir, query, matchCount: matches.length, filesSearched, truncated, ...(limitReason ? { limitReason } : {}), matches };
}

// Helper: detect system proxy if HTTPS_PROXY isn't explicitly set (Windows registry on win32; env on macOS/Linux)
export async function detectProxyUrl() {
  if (process.env.HTTPS_PROXY) return process.env.HTTPS_PROXY;
  if (process.env.HTTP_PROXY) return process.env.HTTP_PROXY;
  if (process.env.https_proxy) return process.env.https_proxy;
  if (process.env.http_proxy) return process.env.http_proxy;
  if (process.platform !== "win32") return "";
  try {
    const { stdout } = await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-Command",
      "$p = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue; if ($p.ProxyEnable -eq 1 -and $p.ProxyServer) { $p.ProxyServer }"
    ], { timeout: 5000 });
    const val = stdout.trim();
    if (!val) return "";
    if (/^(https?|socks[45]h?):\/\//i.test(val)) return val;
    if (val.includes("=")) {
      const entries = Object.fromEntries(
        val
          .split(";")
          .map((seg) => seg.trim())
          .filter(Boolean)
          .map((seg) => {
            const idx = seg.indexOf("=");
            return idx > 0 ? [seg.slice(0, idx).trim().toLowerCase(), seg.slice(idx + 1).trim()] : null;
          })
          .filter(Boolean)
      );
      if (entries.https) return /^https?:\/\//i.test(entries.https) ? entries.https : `http://${entries.https}`;
      if (entries.http) return /^https?:\/\//i.test(entries.http) ? entries.http : `http://${entries.http}`;
      if (entries.socks) return /^socks/i.test(entries.socks) ? entries.socks : `socks5h://${entries.socks}`;
      const firstVal = Object.values(entries)[0];
      return firstVal ? `http://${firstVal}` : "";
    }
    return `http://${val}`;
  } catch {
    return "";
  }
}

// Helper: get image dimensions, optionally crop region, and downscale to maxDim (Windows .NET, macOS sips, or raw fallback)
async function prepareImageForVision(inputPath, tmpDir, maxDim = 1280, crop = null) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const outPath = path.join(tmpDir, `vis_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.jpg`);
  const hasCrop = Boolean(crop && Number.isFinite(crop.width) && Number.isFinite(crop.height) && crop.width > 0 && crop.height > 0);
  if (process.platform !== "win32") {
    if (process.platform === "darwin") {
      try {
        await execFileAsync("sips", ["-s", "format", "jpeg", "-Z", String(Math.max(256, maxDim)), inputPath, "--out", outPath], { timeout: 15000 });
        return { jpegPath: outPath, origW: 0, origH: 0, sentW: 0, sentH: 0, cropApplied: null };
      } catch {}
    }
    fs.copyFileSync(inputPath, outPath);
    return { jpegPath: outPath, origW: 0, origH: 0, sentW: 0, sentH: 0, cropApplied: null };
  }
  const cx = hasCrop ? Math.max(0, Math.round(Number(crop.x) || 0)) : 0;
  const cy = hasCrop ? Math.max(0, Math.round(Number(crop.y) || 0)) : 0;
  const cw = hasCrop ? Math.max(1, Math.round(Number(crop.width))) : 0;
  const ch = hasCrop ? Math.max(1, Math.round(Number(crop.height))) : 0;

  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Drawing",
    "$raw = $null; $src = $null; $dst = $null",
    "try {",
    `  $raw = [System.Drawing.Bitmap]::new('${inputPath.replace(/'/g, "''")}')`,
    "  $fw = $raw.Width; $fh = $raw.Height",
    hasCrop
      ? `  $rx = [Math]::Min($fw - 1, ${cx}); $ry = [Math]::Min($fh - 1, ${cy}); $rw = [Math]::Max(1, [Math]::Min(${cw}, $fw - $rx)); $rh = [Math]::Max(1, [Math]::Min(${ch}, $fh - $ry)); $src = $raw.Clone([System.Drawing.Rectangle]::new($rx, $ry, $rw, $rh), $raw.PixelFormat)`
      : "  $rx = 0; $ry = 0; $rw = $fw; $rh = $fh; $src = $raw",
    "  $ow = $src.Width; $oh = $src.Height",
    `  $maxD = ${Math.max(256, maxDim)}`,
    "  $scale = 1.0",
    "  if ($ow -gt $maxD -or $oh -gt $maxD) { $scale = [Math]::Min($maxD / $ow, $maxD / $oh) }",
    "  $nw = [Math]::Max(1, [int][Math]::Round($ow * $scale))",
    "  $nh = [Math]::Max(1, [int][Math]::Round($oh * $scale))",
    "  $dst = [System.Drawing.Bitmap]::new($src, [System.Drawing.Size]::new($nw, $nh))",
    `  $dst.Save('${outPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Jpeg)`,
    '  Write-Output "$ow,$oh,$nw,$nh,$rx,$ry,$fw,$fh"',
    "} finally {",
    "  if ($dst) { $dst.Dispose() }",
    "  if ($src -and -not [object]::ReferenceEquals($src, $raw)) { $src.Dispose() }",
    "  if ($raw) { $raw.Dispose() }",
    "}"
  ].join("\r\n");

  const inv = buildPowershellInvocation(ps, { tmpDir, prefix: "vis_prep" });
  try {
    const { stdout } = await execFileAsync("powershell.exe", inv.args, { timeout: 15000 });
    const [origW, origH, sentW, sentH, cropX, cropY, fullW, fullH] = stdout.trim().split(",").map(Number);
    return {
      jpegPath: outPath,
      origW,
      origH,
      sentW,
      sentH,
      cropApplied: hasCrop ? { x: cropX, y: cropY, width: origW, height: origH, fullWidth: fullW, fullHeight: fullH } : null
    };
  } finally {
    inv.cleanup();
  }
}

// 4. Local Vision Inspect via free-tier Gemini Flash API (bypasses client image stripping)
export async function visionInspectGemini({
  imagePath,
  prompt,
  tmpDir,
  model = "gemini-2.5-flash",
  maxDimension = 1280,
  crop = null,
  apiKey,
  fallbackUrl = "",
  fallbackApiKey = "",
  fallbackModels
}) {
  const key = String(
    apiKey ||
    process.env.VISION_GEMINI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    ""
  ).trim();
  const resolvedFallbackUrl = String(fallbackUrl || process.env.VISION_FALLBACK_URL || "").trim();
  const resolvedFallbackApiKey = String(fallbackApiKey || process.env.VISION_FALLBACK_API_KEY || "").trim();

  if (!key && !resolvedFallbackUrl) {
    throw new Error(
      "vision_inspect is not configured: no Gemini API key (config.visionGeminiApiKey / config.geminiApiKey / env GEMINI_API_KEY / GOOGLE_API_KEY) and no visionFallbackUrl found. Set one in hub/config.json or Admin Console (:28791)."
    );
  }

  let prepared = null;
  let bodyFile = null;
  let curlCfgFile = null;
  let fbCurlCfgFile = null;
  const curlExe = process.platform === "win32" ? "curl.exe" : "curl";
  try {
    prepared = await prepareImageForVision(imagePath, tmpDir, maxDimension, crop);
    const b64 = fs.readFileSync(prepared.jpegPath).toString("base64");
    const systemHint = [
      `Image original resolution: ${prepared.origW}x${prepared.origH} pixels.`,
      `IMPORTANT: Whenever the user asks for UI element coordinates (x, y) or a click target, you MUST ALWAYS return normalized coordinates in the 0 to 1000 range (top-left origin 0,0; bottom-right 1000,1000) — NEVER raw pixel coordinates — and include a compact JSON object in the exact format {"x": 0..1000, "y": 0..1000} (for example {"x": 500, "y": 850}) where x is horizontal (0=left, 1000=right) and y is vertical (0=top, 1000=bottom).`
    ].join(" ");

    const payload = {
      contents: [
        {
          parts: [
            { text: `${systemHint}\n\nUser request: ${prompt}` },
            { inline_data: { mime_type: "image/jpeg", data: b64 } }
          ]
        }
      ],
      generationConfig: { temperature: 0.1 }
    };

    fs.mkdirSync(tmpDir, { recursive: true });
    bodyFile = path.join(tmpDir, `vis_req_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.json`);
    fs.writeFileSync(bodyFile, JSON.stringify(payload), "utf8");

    const proxy = await detectProxyUrl();
    let answerText = "";
    let usedModel = model;
    let fallbackUsed = false;
    let primaryErr = null;

    if (key) {
      // Pass API key via curl config file header instead of CLI URL query string so it never leaks in process lists or error output
      curlCfgFile = path.join(tmpDir, `vis_cfg_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.cfg`);
      const safeKeyHeader = String(key).replace(/[\r\n"\\]/g, "");
      fs.writeFileSync(curlCfgFile, `header = "x-goog-api-key: ${safeKeyHeader}"\n`, { encoding: "utf8", mode: 0o600 });

      const candidateModels = [...new Set([
        model,
        "gemini-2.5-flash",
        "gemini-2.5-flash-lite",
        "gemini-2.0-flash"
      ].filter(Boolean))];

      for (const candidateModel of candidateModels) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent`;
          const curlArgs = [
            "-sS",
            "-X", "POST",
            "-H", "Content-Type: application/json",
            "-K", curlCfgFile,
            "--data-binary", `@${bodyFile}`,
            "--max-time", "45"
          ];
          if (proxy) {
            curlArgs.push("--proxy", proxy);
          }
          curlArgs.push(url);

          const { stdout } = await execFileAsync(curlExe, curlArgs, { timeout: 50000 });
          const resp = JSON.parse(stdout);
          if (resp.error) {
            const errCode = Number(resp.error.code || 0);
            const errStatus = String(resp.error.status || "");
            const errMsg = resp.error.message || JSON.stringify(resp.error);
            const apiErr = new Error(`Gemini API error ${errCode || ""} (${candidateModel}): ${errMsg}`);
            primaryErr = apiErr;
            // Auto-retry next stable model if requested model ID is not found on this API tier
            if (errCode === 404 || errStatus === "NOT_FOUND" || /not found/i.test(errMsg)) {
              continue;
            }
            break;
          }
          answerText = (resp.candidates?.[0]?.content?.parts || [])
            .map((p) => p.text || "")
            .filter(Boolean)
            .join("\n")
            .trim();
          if (answerText) {
            usedModel = candidateModel;
            primaryErr = null;
            break;
          }
          const blockReason = resp.promptFeedback?.blockReason;
          const finishReason = resp.candidates?.[0]?.finishReason;
          primaryErr = new Error(
            `Empty primary vision response (${candidateModel})${blockReason ? ` (blockReason=${blockReason})` : ""}${finishReason ? ` (finishReason=${finishReason})` : ""}`
          );
          break;
        } catch (err) {
          const sanitizedMsg = String(err?.message || err).replace(/([?&]key=)[^&\s"']+/gi, "$1***");
          primaryErr = new Error(sanitizedMsg);
          break;
        }
      }
    } else {
      primaryErr = new Error("GEMINI_API_KEY not set");
    }

    // Optional fallback OpenAI-compatible vision endpoint (configured via config.json or VISION_FALLBACK_URL)
    if (!answerText && resolvedFallbackUrl) {
      const fbModels = Array.isArray(fallbackModels) && fallbackModels.length
        ? fallbackModels
        : (process.env.VISION_FALLBACK_MODELS ? process.env.VISION_FALLBACK_MODELS.split(",").map((s) => s.trim()).filter(Boolean) : ["Kimi-K2.5", "DeepSeek-V4-Flash"]);
      let lastFbErr = null;
      const isLocalFb = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(resolvedFallbackUrl);
      if (resolvedFallbackApiKey && !isLocalFb && proxy) {
        fbCurlCfgFile = path.join(tmpDir, `vis_fb_cfg_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.cfg`);
        const safeFbKey = resolvedFallbackApiKey.replace(/[\r\n"\\]/g, "");
        fs.writeFileSync(fbCurlCfgFile, `header = "Authorization: Bearer ${safeFbKey}"\n`, { encoding: "utf8", mode: 0o600 });
      }
      for (const fbModel of fbModels) {
        let fbBodyFile = null;
        try {
          const fbPayload = JSON.stringify({
            model: fbModel,
            stream: false,
            max_tokens: 1024,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: `${systemHint}\n\nUser request: ${prompt}` },
                  { type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } }
                ]
              }
            ]
          });
          let fbJson;
          if (!isLocalFb && proxy) {
            fbBodyFile = path.join(tmpDir, `vis_fb_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.json`);
            fs.writeFileSync(fbBodyFile, fbPayload, "utf8");
            const fbArgs = [
              "-sS",
              "-X", "POST",
              "-H", "Content-Type: application/json"
            ];
            if (fbCurlCfgFile) fbArgs.push("-K", fbCurlCfgFile);
            fbArgs.push(
              "--data-binary", `@${fbBodyFile}`,
              "--max-time", "35",
              "--proxy", proxy,
              resolvedFallbackUrl
            );
            const { stdout: fbStdout } = await execFileAsync(curlExe, fbArgs, { timeout: 40000 });
            fbJson = JSON.parse(fbStdout);
          } else {
            const fbHeaders = { "Content-Type": "application/json" };
            if (resolvedFallbackApiKey) fbHeaders["Authorization"] = `Bearer ${resolvedFallbackApiKey}`;
            const fbRes = await fetch(resolvedFallbackUrl, {
              method: "POST",
              headers: fbHeaders,
              body: fbPayload,
              signal: AbortSignal.timeout(35000)
            });
            if (!fbRes.ok) throw new Error(`HTTP ${fbRes.status}`);
            fbJson = await fbRes.json();
          }
          const txt = String(fbJson?.choices?.[0]?.message?.content || "").trim();
          if (txt) {
            answerText = txt;
            usedModel = fbModel;
            fallbackUsed = true;
            break;
          }
        } catch (fbErr) {
          lastFbErr = fbErr;
        } finally {
          if (fbBodyFile) {
            try { fs.unlinkSync(fbBodyFile); } catch {}
          }
        }
      }
      if (!answerText) {
        throw new Error(`Primary vision failed (${primaryErr?.message || "empty primary response"}); fallback failed (${lastFbErr?.message || "empty"})`);
      }
    } else if (!answerText) {
      throw new Error(`Primary vision failed (${primaryErr?.message || "empty primary response"}); no visionFallbackUrl configured.`);
    }

    return {
      model: usedModel,
      ...(fallbackUsed ? { fallbackUsed: true, primaryError: primaryErr?.message } : {}),
      originalSize: { width: prepared.origW, height: prepared.origH },
      sentSize: { width: prepared.sentW, height: prepared.sentH },
      ...(prepared.cropApplied ? { cropApplied: prepared.cropApplied } : {}),
      answer: answerText || "(empty model response)"
    };
  } finally {
    if (prepared?.jpegPath) fs.rmSync(prepared.jpegPath, { force: true });
    if (bodyFile) fs.rmSync(bodyFile, { force: true });
    if (curlCfgFile) fs.rmSync(curlCfgFile, { force: true });
    if (fbCurlCfgFile) fs.rmSync(fbCurlCfgFile, { force: true });
  }
}

// 5. Zero-dependency code outline extractor (saves 80-90% context on large files)
export function codeOutlineSafe(filePath, { maxItems = 200, maxChars = 12000 } = {}) {
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/);
  const ext = path.extname(filePath).toLowerCase();
  const items = [];

  if (ext === ".json") {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        for (const key of Object.keys(obj).slice(0, maxItems)) {
          const val = obj[key];
          const kind = Array.isArray(val) ? `array(${val.length})` : (val === null ? "null" : typeof val);
          const idx = lines.findIndex((l) => l.includes(`"${key}"`));
          items.push({ line: idx >= 0 ? idx + 1 : 1, kind: "key", text: `${key}: ${kind}` });
        }
      }
    } catch {}
  } else if (ext === ".md" || ext === ".markdown") {
    for (let i = 0; i < lines.length && items.length < maxItems; i++) {
      const m = lines[i].match(/^(#{1,4})\s+(.+?)\s*$/);
      if (m) items.push({ line: i + 1, kind: `h${m[1].length}`, text: m[0].slice(0, 120) });
    }
  } else {
    const patterns = [
      { kind: "class", re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:public\s+|private\s+|internal\s+)?class\s+([A-Za-z_$][\w$]*)/ },
      { kind: "interface", re: /^\s*(?:export\s+)?(?:interface|type|enum|struct|trait)\s+([A-Za-z_$][\w$]*)/ },
      { kind: "function", re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/ },
      { kind: "def", re: /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/ },
      { kind: "func", re: /^\s*func\s+(?:\([^)]+\)\s+)?([A-Za-z_][\w]*)\s*\(/ },
      { kind: "const_fn", re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/ },
      { kind: "method", re: /^\s*(?:public|private|protected|static|async|override|readonly|\s){0,3}(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^={]+)?\s*\{/ },
      { kind: "ps_fn", re: /^\s*function\s+([A-Za-z_-][\w-]*)/i },
      { kind: "mcp_tool", re: /^\s*server\.tool\(\s*["']([^"']+)["']/ }
    ];
    const skipNames = new Set(["if", "for", "while", "switch", "catch", "constructor", "return", "else", "try"]);
    for (let i = 0; i < lines.length && items.length < maxItems; i++) {
      const line = lines[i];
      if (!line.trim() || line.trim().startsWith("//") || line.trim().startsWith("*")) continue;
      for (const p of patterns) {
        const m = line.match(p.re);
        if (m) {
          if (p.kind === "method" && skipNames.has(m[1])) break;
          items.push({ line: i + 1, kind: p.kind, text: line.trim().slice(0, 120) });
          break;
        }
      }
    }
  }

  const outLines = items.map((it) => `L${it.line} [${it.kind}] ${it.text}`);
  let outline = outLines.join("\n");
  let truncated = false;
  if (outline.length > maxChars) {
    outline = outline.slice(0, maxChars) + "\n... [outline truncated]";
    truncated = true;
  }

  return {
    filePath,
    totalLines: lines.length,
    symbolCount: items.length,
    truncated,
    outline: outline || "(no structural symbols detected; use read_file with line ranges)"
  };
}

// 6. Batch read multiple files / line ranges in a single MCP round-trip (fair water-filling budget)
export function batchReadSafe(items, resolvePathSafe, { maxTotalChars = 16000 } = {}) {
  const prepared = [];

  for (const item of items.slice(0, 10)) {
    const startLine = Math.max(1, item.startLine || 1);
    const endLine = Math.max(startLine, item.endLine || (startLine + 120));
    try {
      const resolved = resolvePathSafe(item.filePath);
      const lines = fs.readFileSync(resolved, "utf8").split(/\r?\n/);
      const slice = lines.slice(startLine - 1, endLine);
      const body = slice.map((l, idx) => `${startLine + idx}: ${l}`).join("\n");
      prepared.push({
        ok: true,
        filePath: resolved,
        startLine,
        endLine: Math.min(endLine, lines.length),
        totalLines: lines.length,
        body
      });
    } catch (err) {
      prepared.push({
        ok: false,
        filePath: item.filePath,
        error: err.message
      });
    }
  }

  // Max-min fairness (water-filling) so early large files never starve later entries
  const okEntries = prepared.filter((p) => p.ok);
  const totalRawChars = okEntries.reduce((sum, p) => sum + p.body.length, 0);
  const allocations = new Map();

  if (totalRawChars <= maxTotalChars) {
    for (const entry of okEntries) {
      allocations.set(entry, entry.body.length);
    }
  } else {
    const sorted = [...okEntries].sort((a, b) => a.body.length - b.body.length);
    let remaining = maxTotalChars;
    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      const remCount = sorted.length - i;
      const quota = Math.max(0, Math.floor(remaining / remCount));
      if (entry.body.length <= quota) {
        allocations.set(entry, entry.body.length);
        remaining -= entry.body.length;
      } else {
        allocations.set(entry, quota);
        remaining -= quota;
      }
    }
  }

  let totalReturnedChars = 0;
  const results = prepared.map((entry) => {
    if (!entry.ok) {
      return { ok: false, filePath: entry.filePath, error: entry.error };
    }
    const quota = allocations.get(entry) ?? 0;
    let content = entry.body;
    let truncated = false;
    if (entry.body.length > quota) {
      truncated = true;
      const sliceLimit = Math.max(80, quota);
      let cut = entry.body.slice(0, sliceLimit);
      const lastNl = cut.lastIndexOf("\n");
      if (lastNl > Math.floor(sliceLimit * 0.75)) {
        cut = cut.slice(0, lastNl);
      }
      content = `${cut}\n... [fair-quota truncated: kept ${cut.length}/${entry.body.length} chars]`;
    }
    totalReturnedChars += content.length;
    return {
      ok: true,
      filePath: entry.filePath,
      startLine: entry.startLine,
      endLine: entry.endLine,
      totalLines: entry.totalLines,
      truncated,
      content
    };
  });

  return { count: results.length, maxTotalChars, totalReturnedChars, results };
}

// 7. Atomic multi-file / multi-hunk surgical edit (preserves CRLF/LF & UTF-8 BOM, case-normalized on Windows, rollback on write failure)
export function batchEditSafe(edits, resolvePathSafe, { dryRun = false } = {}) {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("edits array must be non-empty.");
  }
  if (edits.length > 20) {
    throw new Error("Maximum 20 edits per batch_edit call.");
  }

  // Stage 1: in-memory simulation across all files (atomic validation)
  const isWin = process.platform === "win32";
  const fileStates = new Map();
  const plan = [];

  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    if (!e || typeof e.target !== "string" || !e.target.length) {
      throw new Error(`Edit #${i + 1}: target must be a non-empty string.`);
    }
    const resolved = resolvePathSafe(e.filePath);
    const stateKey = isWin ? resolved.toLowerCase() : resolved;
    if (!fileStates.has(stateKey)) {
      const rawBuf = fs.readFileSync(resolved);
      const hasBom = rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf;
      const rawText = (hasBom ? rawBuf.subarray(3) : rawBuf).toString("utf8");
      const usesCrlf = rawText.includes("\r\n");
      const norm = rawText.replace(/\r\n/g, "\n");
      fileStates.set(stateKey, { filePath: resolved, origBuf: rawBuf, hasBom, usesCrlf, norm, bytesBefore: rawBuf.length, editCount: 0 });
    }

    const st = fileStates.get(stateKey);
    const normTarget = e.target.replace(/\r\n/g, "\n");
    const normRep = (e.replacement ?? "").replace(/\r\n/g, "\n");
    const parts = st.norm.split(normTarget);
    const matchCount = parts.length - 1;
    let matchMode = "exact";

    if (matchCount === 0) {
      if (e.fuzzyMatch !== false && !e.replaceAll) {
        const fz = findUniqueTrimmedBlockMatch(st.norm, normTarget);
        if (fz.matches.length === 1) {
          const startIdx = fz.matches[0];
          const nonEmptyOffset = fz.targetLines.findIndex((l) => l.trim().length > 0);
          const refIdx = nonEmptyOffset >= 0 ? nonEmptyOffset : 0;
          const shiftedRep = applyIndentationShift(
            normRep,
            fz.rawLines[startIdx + refIdx] || "",
            fz.targetLines[refIdx] || ""
          );
          st.norm = [
            ...fz.rawLines.slice(0, startIdx),
            ...shiftedRep.split("\n"),
            ...fz.rawLines.slice(startIdx + fz.targetLines.length)
          ].join("\n");
          matchMode = "fuzzy-whitespace";
        } else {
          const hint = findClosestLineHint(st.norm, normTarget);
          const hintMsg = hint ? ` Closest line #${hint.line} (${Math.round(hint.score * 100)}%): ${hint.preview}` : "";
          throw new Error(`Edit #${i + 1} (${st.filePath}): target text not found.${hintMsg} Atomic batch aborted (no files modified).`);
        }
      } else {
        throw new Error(`Edit #${i + 1} (${st.filePath}): target text not found. Atomic batch aborted (no files modified).`);
      }
    } else if (matchCount > 1 && !e.replaceAll) {
      throw new Error(`Edit #${i + 1} (${st.filePath}): target matched ${matchCount} times; set replaceAll=true or provide more context. Atomic batch aborted.`);
    } else {
      st.norm = e.replaceAll ? parts.join(normRep) : (parts[0] + normRep + parts.slice(1).join(normTarget));
    }
    st.editCount += 1;
    plan.push({ index: i + 1, filePath: st.filePath, matchMode, replacedCount: e.replaceAll ? matchCount : 1 });
  }

  // Stage 2: commit all validated files with rollback if any write fails
  const filesSummary = [];
  const writtenBackups = [];
  try {
    for (const st of fileStates.values()) {
      const outText = st.usesCrlf ? st.norm.replace(/\n/g, "\r\n") : st.norm;
      const outBuf = st.hasBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(outText, "utf8")]) : Buffer.from(outText, "utf8");
      if (!dryRun) {
        const bk = saveEditBackup(st.filePath, st.origBuf);
        fs.writeFileSync(st.filePath, outBuf);
        writtenBackups.push({ filePath: st.filePath, origBuf: st.origBuf, backupPath: bk });
      }
      filesSummary.push({
        filePath: st.filePath,
        editsApplied: st.editCount,
        preservedEol: st.usesCrlf ? "CRLF" : "LF",
        preservedBom: st.hasBom,
        bytesBefore: st.bytesBefore,
        bytesAfter: outBuf.length,
        ...(!dryRun && writtenBackups.length ? { backupPath: writtenBackups[writtenBackups.length - 1].backupPath } : {})
      });
    }
  } catch (writeErr) {
    let rolledBack = 0;
    for (let i = writtenBackups.length - 1; i >= 0; i--) {
      try {
        fs.writeFileSync(writtenBackups[i].filePath, writtenBackups[i].origBuf);
        rolledBack++;
      } catch {}
    }
    throw new Error(`Batch write failed (${writeErr?.message || writeErr}); rolled back ${rolledBack}/${writtenBackups.length} previously written file(s).`);
  }

  return { ok: true, dryRun, totalEdits: plan.length, files: filesSummary, details: plan };
}

// 8. Zero-API-cost smart log compaction (preserves head + error/warning lines + tail)
export function compactLogSafe(rawText, { maxChars = 6000, headLines = 30, tailLines = 45 } = {}) {
  if (!rawText || typeof rawText !== "string") {
    return { compacted: false, originalChars: 0, text: "" };
  }
  if (rawText.length <= maxChars) {
    return { compacted: false, originalChars: rawText.length, text: rawText };
  }

  const lines = rawText.split(/\r?\n/);
  const total = lines.length;
  const keepIdx = new Set();

  for (let i = 0; i < Math.min(headLines, total); i++) keepIdx.add(i);
  for (let i = Math.max(0, total - tailLines); i < total; i++) keepIdx.add(i);

  const errRe = /\b(error|err!|exception|fatal|failed|failure|traceback|syntaxerror|typeerror|referenceerror|enoent|econnrefused|unhandled|exit code [1-9])\b|报错|失败|异常/i;
  let errHits = 0;
  for (let i = headLines; i < Math.max(headLines, total - tailLines); i++) {
    if (errRe.test(lines[i])) {
      errHits++;
      if (i > 0) keepIdx.add(i - 1);
      keepIdx.add(i);
      if (i + 1 < total) keepIdx.add(i + 1);
      if (errHits >= 40) break;
    }
  }

  const sorted = [...keepIdx].sort((a, b) => a - b);
  const out = [];
  let prev = -1;
  for (const idx of sorted) {
    if (prev !== -1 && idx > prev + 1) {
      out.push(`... [omitted ${idx - prev - 1} lines] ...`);
    }
    out.push(`${idx + 1}: ${lines[idx]}`);
    prev = idx;
  }

  let text = out.join("\n");
  if (text.length > maxChars) {
    const half = Math.floor(maxChars / 2) - 40;
    if (half <= 0) {
      text = text.slice(0, Math.max(0, maxChars));
    } else {
      text = text.slice(0, half) + `\n... [trimmed ${text.length - maxChars} chars; set raw=true to inspect full log] ...\n` + text.slice(-half);
    }
  }

  return {
    compacted: true,
    originalChars: rawText.length,
    originalLines: total,
    errorLinesMatched: errHits,
    text
  };
}

// 9. Safe shared local memory bridge (read/search MEMORY.md, guarded append with 100-line overflow to sidecar)
function boundMemoryTail(text, { maxChars = 12000, tailLines = 0 } = {}) {
  const raw = String(text || "");
  const totalChars = raw.length;
  const allLines = raw ? raw.split(/\r?\n/) : [];
  let working = raw;
  let truncated = false;

  if (tailLines > 0 && allLines.length > tailLines) {
    working = allLines.slice(-tailLines).join("\n");
    truncated = true;
  }
  if (maxChars > 0 && working.length > maxChars) {
    let sliced = working.slice(-maxChars);
    const firstNl = sliced.indexOf("\n");
    if (firstNl > 0 && firstNl < Math.min(240, Math.floor(maxChars * 0.2))) {
      sliced = sliced.slice(firstNl + 1);
    }
    working = sliced;
    truncated = true;
  }
  return {
    text: working,
    truncated,
    totalChars,
    returnedChars: working.length,
    totalLines: allLines.length
  };
}

export function localMemorySafe({ action = "read", query = "", entry = "", memoryPath, sidecarPath, maxMainLines = 100, maxChars = 12000, tailLines = 0 }) {
  const readIfExists = (p) => (p && fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");

  if (action === "read") {
    const mainText = readIfExists(memoryPath);
    const sideText = readIfExists(sidecarPath);
    const cap = Math.max(1000, Math.min(48000, Number(maxChars) || 12000));
    const sideBudget = sideText ? Math.min(sideText.length, Math.max(1500, Math.floor(cap * 0.35))) : 0;
    const mainBudget = Math.max(1000, cap - sideBudget);
    const mainBounded = boundMemoryTail(mainText, { maxChars: mainBudget, tailLines });
    const sideBounded = boundMemoryTail(sideText, { maxChars: sideBudget || cap, tailLines });
    const truncated = Boolean(mainBounded.truncated || sideBounded.truncated);
    return {
      ok: true,
      action: "read",
      memoryPath,
      mainLines: mainBounded.totalLines,
      mainTotalChars: mainBounded.totalChars,
      sidecarPath,
      sidecarLines: sideBounded.totalLines,
      sidecarTotalChars: sideBounded.totalChars,
      truncated,
      ...(truncated ? { hint: "Returned newest tail to protect context budget. Use action='search' for older notes or increase maxChars (up to 48000)." } : {}),
      mainContent: mainBounded.text || "(MEMORY.md not found)",
      sidecarContent: sideBounded.text || ""
    };
  }

  if (action === "search") {
    if (!query || !query.trim()) throw new Error("query is required for action='search'.");
    const q = query.trim().toLowerCase();
    const hits = [];
    for (const [label, p] of [["MEMORY.md", memoryPath], ["MEMORY.gemini.md", sidecarPath]]) {
      const txt = readIfExists(p);
      if (!txt) continue;
      txt.split(/\r?\n/).forEach((line, idx) => {
        if (line.toLowerCase().includes(q)) {
          hits.push(`${label}:${idx + 1}: ${line}`);
        }
      });
    }
    return { ok: true, action: "search", query, matchCount: hits.length, matches: hits.slice(0, 60) };
  }

  if (action === "append") {
    const cleaned = (entry || "").trim();
    if (!cleaned) throw new Error("entry is required for action='append'.");
    const entryLines = cleaned.split(/\r?\n/);
    if (entryLines.length > 10) {
      throw new Error(`Append rejected: entry has ${entryLines.length} lines (max 10 lines per append to keep memory concise).`);
    }
    const today = formatLocalDate();
    const formatted = cleaned.startsWith("## ") || cleaned.startsWith("- ")
      ? `\n${cleaned}\n`
      : `\n## [${today}] Gemini Note\n- ${cleaned}\n`;

    const mainText = readIfExists(memoryPath);
    const mainLineCount = mainText ? mainText.split(/\r?\n/).length : 0;
    const useSidecar = Boolean(sidecarPath) && (!memoryPath || (mainLineCount + entryLines.length + 2 > maxMainLines));
    const targetPath = useSidecar ? sidecarPath : memoryPath;
    if (!targetPath) {
      throw new Error("Neither memoryPath nor sidecarPath is configured.");
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    if (!fs.existsSync(targetPath)) {
      const header = useSidecar
        ? `# MEMORY (Gemini Shared Sidecar)\n\n> Overflow / Gemini-authored notes (main MEMORY.md stays within ${maxMainLines} lines).\n`
        : `# MEMORY\n`;
      fs.writeFileSync(targetPath, header, "utf8");
    }
    fs.appendFileSync(targetPath, formatted, "utf8");
    return {
      ok: true,
      action: "append",
      targetPath,
      routedToSidecar: useSidecar,
      reason: useSidecar ? `Main MEMORY.md has ${mainLineCount} lines (threshold ${maxMainLines}); safely appended to sidecar.` : "Appended to main MEMORY.md."
    };
  }

  throw new Error(`Unsupported action: ${action}`);
}

// =========================================================================
// v2.6.0 Batch Outline, Safe File Management & Project Diagnostics
// =========================================================================

export function batchOutlineSafe(filePaths, resolvePathSafe, { maxItemsPerFile = 60, maxTotalChars = 16000 } = {}) {
  const prepared = [];
  for (const rawPath of filePaths) {
    try {
      const resolved = resolvePathSafe(rawPath);
      const res = codeOutlineSafe(resolved, { maxItems: maxItemsPerFile, maxChars: maxTotalChars });
      prepared.push({ ok: true, res });
    } catch (err) {
      prepared.push({ ok: false, filePath: rawPath, error: err?.message || String(err) });
    }
  }

  // Max-min fair water-filling quota so early large files never starve later files
  const okEntries = prepared.filter((p) => p.ok);
  const totalRaw = okEntries.reduce((sum, p) => sum + (p.res.outline || "").length, 0);
  const allocations = new Map();
  if (totalRaw <= maxTotalChars) {
    for (const p of okEntries) allocations.set(p, (p.res.outline || "").length);
  } else {
    const sorted = [...okEntries].sort((a, b) => (a.res.outline || "").length - (b.res.outline || "").length);
    let remaining = maxTotalChars;
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i];
      const len = (p.res.outline || "").length;
      const quota = Math.max(80, Math.floor(remaining / (sorted.length - i)));
      if (len <= quota) {
        allocations.set(p, len);
        remaining -= len;
      } else {
        allocations.set(p, quota);
        remaining -= quota;
      }
    }
  }

  let usedChars = 0;
  let truncatedCount = 0;
  const results = prepared.map((p) => {
    if (!p.ok) return { filePath: p.filePath, ok: false, error: p.error };
    const quota = allocations.get(p) ?? 0;
    let outline = p.res.outline || "";
    let truncated = Boolean(p.res.truncated);
    if (outline.length > quota) {
      truncated = true;
      let cut = outline.slice(0, quota);
      const lastNl = cut.lastIndexOf("\n");
      if (lastNl > Math.floor(quota * 0.7)) cut = cut.slice(0, lastNl);
      outline = `${cut}\n... [fair-quota outline truncated]`;
    }
    if (truncated) truncatedCount++;
    usedChars += outline.length;
    return { ok: true, ...p.res, truncated, outline };
  });

  return { count: results.length, usedChars, maxTotalChars, truncatedCount, results };
}

export function fsManageSafe({
  action,
  sourcePath,
  destPath,
  overwrite = false,
  backupOnDelete = true,
  trashDir,
  resolvePathSafe
}) {
  if (action === "restore_backup") {
    const backupRoot = path.resolve(EDIT_BACKUP_DIR).toLowerCase() + path.sep;
    const bk = path.resolve(String(sourcePath || ""));
    if (!bk.toLowerCase().startsWith(backupRoot) || !bk.toLowerCase().endsWith(".bak")) {
      throw new Error(`restore_backup only accepts .bak files inside the hub edit backup directory (${EDIT_BACKUP_DIR}).`);
    }
    if (!fs.existsSync(bk)) throw new Error(`Backup not found: ${bk}`);
    let originalPath = "";
    try {
      originalPath = JSON.parse(fs.readFileSync(`${bk}.json`, "utf8")).originalPath || "";
    } catch {}
    const target = resolvePathSafe(destPath || originalPath);
    if (!target) throw new Error("Unable to determine restore target; pass destPath.");
    const preRestore = fs.existsSync(target) ? saveEditBackup(target, fs.readFileSync(target)) : null;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(bk, target);
    return { ok: true, action, restoredFrom: bk, restoredTo: target, ...(preRestore ? { preRestoreBackup: preRestore } : {}) };
  }

  const src = resolvePathSafe(sourcePath);

  if (action === "mkdir") {
    fs.mkdirSync(src, { recursive: true });
    return { ok: true, action, path: src };
  }

  if (!fs.existsSync(src)) {
    throw new Error(`Source not found: ${src}`);
  }

  if (action === "delete") {
    if (backupOnDelete && trashDir) {
      const normSrc = path.resolve(src).toLowerCase();
      const normTrash = path.resolve(trashDir).toLowerCase();
      const normSrcWithSep = normSrc.endsWith(path.sep) ? normSrc : normSrc + path.sep;
      if (normTrash === normSrc || normTrash.startsWith(normSrcWithSep)) {
        throw new Error(`Refusing to backup-delete a directory containing trashDir (${trashDir}).`);
      }
      fs.mkdirSync(trashDir, { recursive: true });
      const baseName = path.basename(src);
      const trashTarget = path.join(trashDir, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${baseName}`);
      try {
        fs.renameSync(src, trashTarget);
      } catch (err) {
        if (err?.code === "EXDEV") {
          fs.cpSync(src, trashTarget, { recursive: true });
          fs.rmSync(src, { recursive: true, force: true });
        } else {
          throw err;
        }
      }
      return { ok: true, action, deleted: src, trashBackup: trashTarget };
    }
    fs.rmSync(src, { recursive: true, force: true });
    return { ok: true, action, deleted: src, permanent: true };
  }

  if (!destPath) {
    throw new Error(`destPath is required for action='${action}'`);
  }
  const dst = resolvePathSafe(destPath);
  const isWin = process.platform === "win32";
  const samePathExact = src === dst;
  const samePathFolded = isWin ? src.toLowerCase() === dst.toLowerCase() : samePathExact;

  if (samePathExact) {
    return { ok: true, action, source: src, destination: dst, noop: true };
  }
  const normSrcForNest = isWin ? path.resolve(src).toLowerCase() : path.resolve(src);
  const normDstForNest = isWin ? path.resolve(dst).toLowerCase() : path.resolve(dst);
  const normSrcPrefix = normSrcForNest.endsWith(path.sep) ? normSrcForNest : normSrcForNest + path.sep;
  if (normDstForNest.startsWith(normSrcPrefix)) {
    throw new Error(`Cannot ${action} a directory into its own subdirectory: ${src} -> ${dst}`);
  }
  if (!samePathFolded && fs.existsSync(dst) && !overwrite) {
    throw new Error(`Destination already exists (set overwrite=true to replace): ${dst}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });

  if (action === "copy") {
    if (samePathFolded) {
      throw new Error(`Cannot copy a file onto itself: ${src}`);
    }
    fs.cpSync(src, dst, { recursive: true, force: overwrite });
    return { ok: true, action, source: src, destination: dst };
  }

  if (action === "move") {
    let backupDst = null;
    if (!samePathFolded && fs.existsSync(dst) && overwrite) {
      backupDst = `${dst}.hub_move_bak_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
      fs.renameSync(dst, backupDst);
    }
    try {
      try {
        fs.renameSync(src, dst);
      } catch (err) {
        if (err?.code === "EXDEV") {
          fs.cpSync(src, dst, { recursive: true, force: true });
          fs.rmSync(src, { recursive: true, force: true });
        } else {
          throw err;
        }
      }
      if (backupDst) {
        try { fs.rmSync(backupDst, { recursive: true, force: true }); } catch {}
      }
    } catch (moveErr) {
      if (backupDst && fs.existsSync(backupDst) && !fs.existsSync(dst)) {
        try { fs.renameSync(backupDst, dst); } catch {}
      }
      throw moveErr;
    }
    return { ok: true, action, source: src, destination: dst };
  }

  throw new Error(`Unsupported fs_manage action: ${action}`);
}

export async function runProjectDiagnostics({ projectDir, kind = "auto", timeoutMs = 45000 }) {
  if (!fs.existsSync(projectDir)) {
    throw new Error(`Project directory not found: ${projectDir}`);
  }

  const hasTsConfig = fs.existsSync(path.join(projectDir, "tsconfig.json"));
  const hasPkgJson = fs.existsSync(path.join(projectDir, "package.json"));
  let resolvedKind = kind;
  if (kind === "auto") {
    if (hasTsConfig) resolvedKind = "tsc";
    else if (hasPkgJson) resolvedKind = "node_syntax";
    else resolvedKind = "node_syntax";
  }

  const isWin = process.platform === "win32";
  const runNpxTool = async (toolName, toolArgs) => {
    const localBin = path.join(projectDir, "node_modules", ".bin", isWin ? `${toolName}.cmd` : toolName);
    if (fs.existsSync(localBin)) {
      return isWin
        ? await execManagedProcess(process.env.ComSpec || "cmd.exe", ["/d", "/c", localBin, ...toolArgs], { cwd: projectDir, timeoutMs })
        : await execManagedProcess(localBin, toolArgs, { cwd: projectDir, timeoutMs });
    }
    return isWin
      ? await execManagedProcess(process.env.ComSpec || "cmd.exe", ["/d", "/c", "npx", "--no-install", toolName, ...toolArgs], { cwd: projectDir, timeoutMs })
      : await execManagedProcess("npx", ["--no-install", toolName, ...toolArgs], { cwd: projectDir, timeoutMs });
  };

  if (resolvedKind === "tsc") {
    try {
      const { stdout, stderr } = await runNpxTool("tsc", ["--noEmit", "--pretty", "false"]);
      return { ok: true, kind: "tsc", projectDir, errorCount: 0, output: (stdout || stderr || "0 errors").trim().slice(0, 6000) };
    } catch (err) {
      const combined = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
      const errLines = combined.split(/\r?\n/).filter((l) => /error TS\d+:/i.test(l));
      return {
        ok: false,
        kind: "tsc",
        projectDir,
        errorCount: errLines.length || 1,
        diagnostics: errLines.slice(0, 60),
        rawTail: combined.slice(-4000)
      };
    }
  }

  if (resolvedKind === "eslint") {
    try {
      const { stdout, stderr } = await runNpxTool("eslint", [".", "--format", "compact"]);
      return { ok: true, kind: "eslint", projectDir, errorCount: 0, output: (stdout || stderr || "0 issues").trim().slice(0, 6000) };
    } catch (err) {
      const combined = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
      const lines = combined.split(/\r?\n/).filter(Boolean);
      return {
        ok: false,
        kind: "eslint",
        projectDir,
        errorCount: lines.filter((l) => /Error -/i.test(l)).length || 1,
        diagnostics: lines.slice(0, 60)
      };
    }
  }

  if (resolvedKind === "node_syntax") {
    const found = findFilesSafe({ rootDir: projectDir, pattern: "*.*js", maxResults: 120 });
    const jsFiles = found.files.filter((f) => /\.(m?js|cjs)$/i.test(f)).slice(0, 80);
    const errors = [];
    const deadline = Date.now() + Math.max(5000, timeoutMs);
    for (const rel of jsFiles) {
      const remaining = deadline - Date.now();
      if (remaining <= 500) {
        errors.push({ file: rel, error: `Diagnostics timeout exceeded (${timeoutMs}ms)` });
        break;
      }
      const abs = path.join(projectDir, rel);
      try {
        await execFileAsync(process.execPath, ["--check", abs], { cwd: projectDir, timeout: Math.min(10000, remaining) });
      } catch (err) {
        errors.push({ file: rel, error: (err.stderr || err.message || "").trim().slice(0, 400) });
      }
    }
    return {
      ok: errors.length === 0,
      kind: "node_syntax",
      projectDir,
      filesChecked: jsFiles.length,
      errorCount: errors.length,
      diagnostics: errors.slice(0, 40)
    };
  }

  throw new Error(`Unsupported diagnostics kind: ${kind}`);
}

// =========================================================================
// v2.7.0 Batch Search, Parallel Checks, Project Bootstrap & Storage Hygiene
// =========================================================================

function trimStructuredSearchResult(kind, data, quota) {
  const fullJson = JSON.stringify({ kind, ok: true, ...data });
  if (fullJson.length <= quota) {
    return { item: { kind, ok: true, ...data }, size: fullJson.length };
  }
  const clone = { ...data, truncated: true };
  if (kind === "grep" && Array.isArray(data.matches)) {
    const kept = [];
    let used = 220;
    for (const m of data.matches) {
      if (used + m.length + 4 > quota && kept.length > 0) break;
      kept.push(m);
      used += m.length + 4;
    }
    clone.matches = kept;
    clone.matchCount = kept.length;
    clone.totalMatchesBeforeQuota = data.matches.length;
  } else if (kind === "find" && Array.isArray(data.files)) {
    const kept = [];
    let used = 220;
    for (const f of data.files) {
      if (used + f.length + 4 > quota && kept.length > 0) break;
      kept.push(f);
      used += f.length + 4;
    }
    clone.files = kept;
    clone.count = kept.length;
    clone.totalFilesBeforeQuota = data.files.length;
  } else if (kind === "git" && typeof data.output === "string") {
    const lim = Math.max(120, quota - 180);
    clone.output = data.output.slice(0, lim) + "\n... [fair-quota truncated]";
  }
  const outItem = { kind, ok: true, ...clone };
  return { item: outItem, size: JSON.stringify(outItem).length };
}

export async function batchSearchSafe(queries, resolvePathSafe, { maxTotalChars = 16000, rgPath = null } = {}) {
  const prepared = [];

  for (const q of queries) {
    try {
      const rootDir = resolvePathSafe(q.rootDir);
      let data;
      if (q.kind === "grep") {
        if (!q.query) throw new Error("query is required for kind='grep'");
        const grepArgs = {
          rootDir,
          query: q.query,
          isRegex: Boolean(q.isRegex),
          caseSensitive: Boolean(q.caseSensitive),
          fileGlob: q.fileGlob || "*",
          maxResults: q.maxResults || 40,
          contextLines: q.contextLines || 0,
          filesOnly: Boolean(q.filesOnly)
        };
        data = (rgPath && !grepArgs.contextLines ? grepSearchRipgrep({ rgPath, ...grepArgs }) : null) || grepSearchSafe(grepArgs);
      } else if (q.kind === "find") {
        data = findFilesSafe({
          rootDir,
          pattern: q.pattern || "*",
          maxResults: q.maxResults || 60
        });
      } else if (q.kind === "git") {
        const mode = q.mode || "status";
        let args = ["-C", rootDir];
        if (mode === "status") args.push("status", "--short", "-b");
        else if (mode === "diff_stat") args.push("diff", "--stat");
        else if (mode === "log") args.push("log", `-n${Math.min(20, q.maxResults || 10)}`, "--oneline");
        else throw new Error(`Unsupported git mode in batch_search: ${mode}`);
        const { stdout } = await execFileAsync("git", args, { cwd: rootDir, timeout: 10000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
        data = { rootDir, mode, output: (stdout || "").trim() };
      } else {
        throw new Error(`Unsupported batch_search kind: ${q.kind}`);
      }
      const rawSize = JSON.stringify({ kind: q.kind, ok: true, ...data }).length;
      prepared.push({ ok: true, kind: q.kind, data, rawSize });
    } catch (err) {
      const errObj = { kind: q.kind, ok: false, error: err?.message || String(err) };
      prepared.push({ ok: false, kind: q.kind, errObj, rawSize: JSON.stringify(errObj).length });
    }
  }

  // Water-filling fair budget across all ok queries (never starves later queries or cuts invalid JSON)
  const okEntries = prepared.filter((p) => p.ok);
  const totalOkSize = okEntries.reduce((s, p) => s + p.rawSize, 0);
  const quotas = new Map();
  if (totalOkSize <= maxTotalChars) {
    for (const p of okEntries) quotas.set(p, p.rawSize);
  } else {
    const sorted = [...okEntries].sort((a, b) => a.rawSize - b.rawSize);
    let remaining = maxTotalChars;
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i];
      const quota = Math.max(300, Math.floor(remaining / (sorted.length - i)));
      if (p.rawSize <= quota) {
        quotas.set(p, p.rawSize);
        remaining -= p.rawSize;
      } else {
        quotas.set(p, quota);
        remaining -= quota;
      }
    }
  }

  let usedChars = 0;
  const results = prepared.map((p) => {
    if (!p.ok) {
      usedChars += p.rawSize;
      return p.errObj;
    }
    const { item, size } = trimStructuredSearchResult(p.kind, p.data, quotas.get(p) ?? maxTotalChars);
    usedChars += size;
    return item;
  });

  return { count: results.length, usedChars, maxTotalChars, results };
}

export function buildPowershellInvocation(command, { tmpDir, prefix = "hub_ps" } = {}) {
  const utf8Prefix = "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)\r\n$ProgressPreference = 'SilentlyContinue'\r\n";
  const wrapped = utf8Prefix + String(command || "");
  const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
  if (encoded.length <= 28000) {
    return {
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      tmpFile: null,
      mode: "encoded",
      cleanup: () => {}
    };
  }
  const dir = tmpDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = path.join(dir, `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.ps1`);
  // Write UTF-8 with BOM so Windows PowerShell 5.1 decodes non-ASCII script characters reliably
  const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(wrapped, "utf8")]);
  fs.writeFileSync(tmpFile, bomBuf);
  return {
    args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", tmpFile],
    tmpFile,
    mode: "file",
    cleanup: () => {
      try { fs.rmSync(tmpFile, { force: true }); } catch {}
    }
  };
}

export function buildShellInvocation(command, { tmpDir, prefix = "hub_sh" } = {}) {
  if (process.platform === "win32") {
    const ps = buildPowershellInvocation(command, { tmpDir, prefix });
    return { exe: "powershell.exe", ...ps };
  }
  const shellExe = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  const cmdStr = String(command || "");
  if (cmdStr.length <= 24000) {
    return {
      exe: shellExe,
      args: ["-c", cmdStr],
      tmpFile: null,
      mode: "posix-inline",
      cleanup: () => {}
    };
  }
  const dir = tmpDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = path.join(dir, `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.sh`);
  fs.writeFileSync(tmpFile, cmdStr, "utf8");
  return {
    exe: shellExe,
    args: [tmpFile],
    tmpFile,
    mode: "posix-file",
    cleanup: () => {
      try { fs.rmSync(tmpFile, { force: true }); } catch {}
    }
  };
}

export function prepareTempScriptFile({ runtime, code, esm = false, tmpDir }) {
  const dir = tmpDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const ext = runtime === "python" ? ".py" : (esm ? ".mjs" : ".cjs");
  const filePath = path.join(dir, `hub_script_${Date.now()}_${crypto.randomBytes(4).toString("hex")}${ext}`);
  fs.writeFileSync(filePath, String(code || ""), "utf8");
  return {
    filePath,
    cleanup: () => {
      try { fs.rmSync(filePath, { force: true }); } catch {}
    }
  };
}

export async function runChecksSafe(checks, resolvePathSafe, { timeoutSec = 45, defaultCwd } = {}) {
  const settled = await Promise.all(
    checks.map(async (chk, idx) => {
      const name = chk.name || `check_${idx + 1}`;
      const cwd = resolvePathSafe(chk.cwd || defaultCwd || process.cwd());
      const t0 = Date.now();
      const inv = buildShellInvocation(chk.command, { prefix: `hub_chk_${idx}` });
      try {
        const { stdout, stderr } = await execManagedProcess(
          inv.exe,
          inv.args,
          { cwd, timeoutMs: (chk.timeoutSec || timeoutSec) * 1000, maxOutputBytes: 2 * 1024 * 1024 }
        );
        const combined = `${stdout || ""}\n${stderr || ""}`.trim();
        const compact = compactLogSafe(combined, { maxChars: 2000, headLines: 12, tailLines: 20 });
        return { name, ok: true, exitCode: 0, durationMs: Date.now() - t0, output: compact.text };
      } catch (err) {
        const combined = `${err.stdout || ""}\n${err.stderr || ""}\n${err.message || ""}`.trim();
        const compact = compactLogSafe(combined, { maxChars: 2500, headLines: 12, tailLines: 25 });
        return { name, ok: false, exitCode: err.code ?? 1, timedOut: Boolean(err.timedOut), durationMs: Date.now() - t0, output: compact.text };
      } finally {
        inv.cleanup();
      }
    })
  );
  const passedCount = settled.filter((r) => r.ok).length;
  return {
    allPassed: passedCount === settled.length,
    passedCount,
    failedCount: settled.length - passedCount,
    results: settled
  };
}

export async function projectBootstrapSafe(projectDir, { memoryPath, sidecarPath, maxChars = 14000 } = {}) {
  if (!fs.existsSync(projectDir)) {
    throw new Error(`Project directory not found: ${projectDir}`);
  }
  const projectName = path.basename(projectDir);
  const entries = fs.readdirSync(projectDir, { withFileTypes: true })
    .slice(0, 50)
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));

  let git = null;
  if (fs.existsSync(path.join(projectDir, ".git"))) {
    try {
      const [st, lg] = await Promise.all([
        execFileAsync("git", ["-C", projectDir, "status", "--short", "-b"], { timeout: 5000 }),
        execFileAsync("git", ["-C", projectDir, "log", "-n5", "--oneline"], { timeout: 5000 })
      ]);
      git = {
        status: (st.stdout || "").trim().split(/\r?\n/).slice(0, 25),
        recentCommits: (lg.stdout || "").trim().split(/\r?\n/).filter(Boolean)
      };
    } catch {}
  }

  let pkg = null;
  const pkgPath = path.join(projectDir, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const j = JSON.parse(fs.readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, ""));
      pkg = { name: j.name, version: j.version, type: j.type, scripts: j.scripts || {} };
    } catch {}
  }

  const readExcerpt = (filename, maxLines = 50) => {
    const p = path.join(projectDir, filename);
    if (!fs.existsSync(p)) return null;
    try {
      const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
      return lines.slice(0, maxLines).join("\n").slice(0, 2500);
    } catch {
      return null;
    }
  };

  const docs = {};
  for (const docName of ["AGENTS.md", "README.md", "CLAUDE.md"]) {
    const ex = readExcerpt(docName, 45);
    if (ex) docs[docName] = ex;
  }

  let memoryHits = [];
  try {
    const mem = localMemorySafe({ action: "search", query: projectName, memoryPath, sidecarPath });
    memoryHits = (mem.matches || []).slice(0, 15);
  } catch {}

  const out = { projectDir, projectName, topLevel: entries, git, packageJson: pkg, docs, memoryHits };
  const raw = JSON.stringify(out);
  if (raw.length > maxChars) {
    out.docs = Object.fromEntries(Object.entries(docs).map(([k, v]) => [k, v.slice(0, 800)]));
  }
  return out;
}

function trimFileTailInPlace(filePath, maxBytes, keepRatio = 0.4) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (st.size <= maxBytes) return false;
    const keepBytes = Math.max(4096, Math.floor(maxBytes * keepRatio));
    const buf = fs.readFileSync(filePath);
    let slice = buf.subarray(Math.max(0, buf.length - keepBytes));
    const nlIdx = slice.indexOf(0x0a);
    if (nlIdx >= 0 && nlIdx + 1 < slice.length) {
      slice = slice.subarray(nlIdx + 1);
    }
    fs.writeFileSync(filePath, slice);
    return true;
  } catch {
    return false;
  }
}

export function pruneHubStorage({
  auditLog,
  daemonLog,
  receiptsLog,
  tasksDir,
  trashDir,
  spillDir,
  tmpCapturesDir,
  maxAuditBytes = 5 * 1024 * 1024,
  maxDaemonLogBytes = 2 * 1024 * 1024,
  maxReceiptsBytes = 5 * 1024 * 1024,
  maxTasks = 100,
  maxTrashAgeDays = 14,
  maxEditBackups = 40,
  maxEditBackupAgeDays = 7,
  maxTmpCaptureAgeHours = 24
} = {}) {
  const report = {
    auditTrimmed: false,
    daemonLogTrimmed: false,
    receiptsTrimmed: false,
    tasksRemoved: 0,
    trashRemoved: 0,
    editBackupsRemoved: 0,
    tmpCapturesRemoved: 0,
    spillsRemoved: 0
  };

  report.auditTrimmed = trimFileTailInPlace(auditLog, maxAuditBytes);
  report.daemonLogTrimmed = trimFileTailInPlace(daemonLog, maxDaemonLogBytes);
  report.receiptsTrimmed = trimFileTailInPlace(receiptsLog, maxReceiptsBytes);

  try {
    if (tasksDir && fs.existsSync(tasksDir)) {
      const files = fs.readdirSync(tasksDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => {
          const full = path.join(tasksDir, f);
          try {
            return { name: f, full, mtime: fs.statSync(full).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
      for (const f of files.slice(maxTasks)) {
        try {
          const t = JSON.parse(fs.readFileSync(f.full, "utf8"));
          if (t.status === "running") continue;
          fs.rmSync(f.full, { force: true });
          report.tasksRemoved++;
        } catch {}
      }
    }
  } catch {}

  try {
    if (trashDir && fs.existsSync(trashDir)) {
      const cutoff = Date.now() - maxTrashAgeDays * 86400 * 1000;
      for (const name of fs.readdirSync(trashDir)) {
        const full = path.join(trashDir, name);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) {
            fs.rmSync(full, { recursive: true, force: true });
            report.trashRemoved++;
          }
        } catch {}
      }
    }
  } catch {}

  // Prune edit_backups by BOTH age (maxEditBackupAgeDays) AND count cap (maxEditBackups pairs)
  try {
    if (EDIT_BACKUP_DIR && fs.existsSync(EDIT_BACKUP_DIR)) {
      const cutoff = Date.now() - maxEditBackupAgeDays * 86400 * 1000;
      const allNames = fs.readdirSync(EDIT_BACKUP_DIR);
      const bakEntries = [];
      const seenBak = new Set();
      for (const name of allNames) {
        if (!name.endsWith(".bak")) continue;
        const full = path.join(EDIT_BACKUP_DIR, name);
        try {
          const st = fs.statSync(full);
          bakEntries.push({ name, full, metaFull: `${full}.json`, mtime: st.mtimeMs });
          seenBak.add(name);
        } catch {}
      }
      bakEntries.sort((a, b) => b.mtime - a.mtime);
      const keepLimit = Math.max(5, Number(maxEditBackups) || 40);
      for (let i = 0; i < bakEntries.length; i++) {
        const item = bakEntries[i];
        if (i >= keepLimit || item.mtime < cutoff) {
          try { fs.rmSync(item.full, { force: true }); report.editBackupsRemoved++; } catch {}
          if (fs.existsSync(item.metaFull)) {
            try { fs.rmSync(item.metaFull, { force: true }); report.editBackupsRemoved++; } catch {}
          }
          seenBak.delete(item.name);
        }
      }
      // Clean orphan .bak.json metadata whose .bak file no longer exists
      for (const name of allNames) {
        if (name.endsWith(".bak.json")) {
          const baseBak = name.slice(0, -5);
          if (!seenBak.has(baseBak)) {
            try { fs.rmSync(path.join(EDIT_BACKUP_DIR, name), { force: true }); report.editBackupsRemoved++; } catch {}
          }
        }
      }
    }
  } catch {}

  // Prune spill logs older than 2 days
  try {
    if (spillDir && fs.existsSync(spillDir)) {
      const cutoff = Date.now() - 2 * 86400 * 1000;
      for (const name of fs.readdirSync(spillDir)) {
        const full = path.join(spillDir, name);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) {
            fs.rmSync(full, { recursive: true, force: true });
            report.spillsRemoved++;
          }
        } catch {}
      }
    }
  } catch {}

  // Prune stray temporary capture/script files directly inside tmp_captures (never touching spills/ or active <1h files)
  try {
    if (tmpCapturesDir && fs.existsSync(tmpCapturesDir)) {
      const ageMs = Math.max(1, Number(maxTmpCaptureAgeHours) || 24) * 3600 * 1000;
      const cutoff = Date.now() - ageMs;
      const spillResolved = spillDir ? path.resolve(spillDir).toLowerCase() : "";
      for (const name of fs.readdirSync(tmpCapturesDir)) {
        const full = path.join(tmpCapturesDir, name);
        if (spillResolved && path.resolve(full).toLowerCase() === spillResolved) continue;
        try {
          const st = fs.statSync(full);
          if (st.isFile() && st.mtimeMs < cutoff) {
            fs.rmSync(full, { force: true });
            report.tmpCapturesRemoved++;
          }
        } catch {}
      }
    }
  } catch {}

  return report;
}

// ---- Optional ripgrep fast path for grep_search (falls back to pure Node when unavailable) ----
let RG_PATH_CACHE;
export function resolveRipgrepPath(configured = "") {
  if (configured && fs.existsSync(configured)) return configured;
  if (RG_PATH_CACHE !== undefined) return RG_PATH_CACHE;
  RG_PATH_CACHE = null;
  try {
    const locator = process.platform === "win32" ? "where.exe" : "which";
    const r = spawnSync(locator, ["rg"], { encoding: "utf8", windowsHide: true, timeout: 3000 });
    if (r.status === 0) {
      const hit = r.stdout.split(/\r?\n/).map((s) => s.trim()).find((p) => p && fs.existsSync(p));
      if (hit) RG_PATH_CACHE = hit;
    }
  } catch {}
  if (!RG_PATH_CACHE && process.platform !== "win32") {
    for (const p of ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"]) {
      if (fs.existsSync(p)) { RG_PATH_CACHE = p; break; }
    }
  }
  return RG_PATH_CACHE;
}

export function grepSearchRipgrep({ rgPath, rootDir, query, isRegex = false, caseSensitive = false, fileGlob = "*", maxResults = 80, excludeDirs = [], filesOnly = false, maxScanMs = 15000 }) {
  if (!rgPath || !fs.existsSync(rootDir)) return null;
  const args = ["--no-heading", "--color", "never", "--no-ignore", "--max-filesize", "2M", "--max-columns", "400", "--max-columns-preview"];
  if (!caseSensitive) args.push("-i");
  if (!isRegex) args.push("-F");
  if (filesOnly) args.push("-l");
  else args.push("-n", "-m", String(Math.max(1, maxResults + 1)));
  for (const d of [...DEFAULT_EXCLUDES, ...excludeDirs]) args.push("-g", `!**/${d}/**`);
  if (fileGlob && fileGlob !== "*") args.push("-g", fileGlob);
  args.push("-e", query, ".");
  const r = spawnSync(rgPath, args, { cwd: rootDir, encoding: "utf8", windowsHide: true, timeout: maxScanMs, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || (r.status !== 0 && r.status !== 1)) return null;
  const lines = (r.stdout || "").split(/\r?\n/).filter(Boolean);
  const normRel = (p) => p.replace(/^\.[\\/]/, "").replace(/\\/g, "/");
  const matches = [];
  for (const line of lines) {
    if (matches.length >= maxResults) break;
    if (filesOnly) {
      matches.push(normRel(line));
      continue;
    }
    const m = line.match(/^(.*?):(\d+):(.*)$/);
    if (!m) continue;
    matches.push(`${normRel(m[1])}:${m[2]}: ${m[3].trim().slice(0, 220)}`);
  }
  const truncated = lines.length > matches.length;
  return { rootDir, query, matchCount: matches.length, engine: "ripgrep", truncated, ...(truncated ? { limitReason: "maxResults" } : {}), matches };
}


