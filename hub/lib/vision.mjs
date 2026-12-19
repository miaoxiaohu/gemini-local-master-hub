import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { execFileAsync, execPowershellAsync, buildPowershellInvocation } from "./exec-utils.mjs";

function sanitizeVisionError(msg) {
  return String(msg || "")
    .replace(/([?&]key=)[^&\s"']+/gi, "$1***")
    .replace(/((?:https?|socks[45]h?):\/\/)[^@\s/]+@/gi, "$1[REDACTED]@");
}

function runCurlWithStdinConfig(curlBin, args, stdinText, timeoutMs = 50000) {
  return new Promise((resolve, reject) => {
    const child = spawn(curlBin, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error(`curl timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const err = new Error(sanitizeVisionError(stderr.trim() || `curl exited with code ${code}`));
        err.code = code;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(String(stdinText || ""), "utf8");
    }
  });
}

let PROXY_CACHE = { at: 0, value: "" };

// Helper: detect system proxy if HTTPS_PROXY isn't explicitly set (fast reg.exe + 60s cache on win32; env on macOS/Linux)
export async function detectProxyUrl() {
  if (process.env.HTTPS_PROXY) return process.env.HTTPS_PROXY;
  if (process.env.HTTP_PROXY) return process.env.HTTP_PROXY;
  if (process.env.https_proxy) return process.env.https_proxy;
  if (process.env.http_proxy) return process.env.http_proxy;
  if (process.platform !== "win32") return "";
  if (Date.now() - PROXY_CACHE.at < 60000) return PROXY_CACHE.value;
  try {
    const regKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    const { stdout } = await execFileAsync("reg.exe", ["query", regKey], { timeout: 3000 });
    const enableMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
    if (!enableMatch || parseInt(enableMatch[1], 16) !== 1) {
      PROXY_CACHE = { at: Date.now(), value: "" };
      return "";
    }
    const srvMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    const val = srvMatch ? srvMatch[1].trim() : "";
    let resolved = "";
    if (val) {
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
        if (entries.https) resolved = /^https?:\/\//i.test(entries.https) ? entries.https : `http://${entries.https}`;
        else if (entries.http) resolved = /^https?:\/\//i.test(entries.http) ? entries.http : `http://${entries.http}`;
        else if (entries.socks) resolved = /^socks[45]h?:\/\//i.test(entries.socks) ? entries.socks : `socks5h://${entries.socks}`;
      } else if (/^(https?|socks[45]h?):\/\//i.test(val)) {
        resolved = val;
      } else {
        resolved = `http://${val}`;
      }
    }
    PROXY_CACHE = { at: Date.now(), value: resolved };
    return resolved;
  } catch {
    return "";
  }
}

// Pure-Node PNG/JPEG/WebP header parser so non-Windows hosts report accurate dimensions and MIME type
function detectImageMeta(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { mimeType: "image/png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (n >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 2 <= n) {
        if (buf[i] !== 0xff) { i++; continue; }
        while (i < n && buf[i] === 0xff) i++;
        if (i >= n) break;
        const marker = buf[i];
        i++;
        if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue;
        if (i + 2 > n) break;
        const segLen = buf.readUInt16BE(i);
        if (segLen < 2) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          if (i + 7 <= n) {
            return { mimeType: "image/jpeg", height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5) };
          }
          break;
        }
        i += segLen;
      }
      return { mimeType: "image/jpeg", width: 0, height: 0 };
    }
    if (n >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
      const chunkType = buf.toString("ascii", 12, 16);
      if (chunkType === "VP8X" && n >= 30) {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { mimeType: "image/webp", width: w, height: h };
      }
      if (chunkType === "VP8 " && n >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const w = buf.readUInt16LE(26) & 0x3fff;
        const h = buf.readUInt16LE(28) & 0x3fff;
        return { mimeType: "image/webp", width: w, height: h };
      }
      if (chunkType === "VP8L" && n >= 25 && buf[20] === 0x2f) {
        const bits = buf.readUInt32LE(21);
        const w = (bits & 0x3fff) + 1;
        const h = ((bits >> 14) & 0x3fff) + 1;
        return { mimeType: "image/webp", width: w, height: h };
      }
      return { mimeType: "image/webp", width: 0, height: 0 };
    }
  } catch {} finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return { mimeType: "image/jpeg", width: 0, height: 0 };
}

// Helper: get image dimensions, optionally crop region, and downscale to maxDim (Windows .NET, Python Pillow, macOS sips, or raw fallback)
async function prepareImageForVision(inputPath, tmpDir, maxDim = 1280, crop = null) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const outPath = path.join(tmpDir, `vis_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.jpg`);
  const safeMaxDim = Number.isFinite(Number(maxDim)) ? Math.max(256, Math.round(Number(maxDim))) : 1280;
  const hasCrop = Boolean(crop && Number.isFinite(Number(crop.width)) && Number.isFinite(Number(crop.height)) && Number(crop.width) > 0 && Number(crop.height) > 0);
  const cx = hasCrop && Number.isFinite(Number(crop.x)) ? Math.max(0, Math.round(Number(crop.x))) : 0;
  const cy = hasCrop && Number.isFinite(Number(crop.y)) ? Math.max(0, Math.round(Number(crop.y))) : 0;
  const cw = hasCrop ? Math.max(1, Math.round(Number(crop.width))) : 0;
  const ch = hasCrop ? Math.max(1, Math.round(Number(crop.height))) : 0;
  if (process.platform !== "win32") {
    const origMeta = detectImageMeta(inputPath);

    // Try Python3 + Pillow first when crop is requested or on Linux for accurate crop + downscale
    if (hasCrop || process.platform !== "darwin") {
      try {
        const pyCode = [
          "import json, os, sys",
          "from PIL import Image",
          "im = Image.open(os.environ['HUB_VIS_IN'])",
          "fw, fh = im.size",
          "has_crop = os.environ.get('HUB_VIS_CROP') == '1'",
          "cx, cy, cw, ch = int(os.environ['HUB_VIS_CX']), int(os.environ['HUB_VIS_CY']), int(os.environ['HUB_VIS_CW']), int(os.environ['HUB_VIS_CH'])",
          "rx, ry, rw, rh = 0, 0, fw, fh",
          "if has_crop and cw > 0 and ch > 0:",
          "    rx = min(max(0, cx), max(0, fw - 1))",
          "    ry = min(max(0, cy), max(0, fh - 1))",
          "    rw = max(1, min(cw, fw - rx))",
          "    rh = max(1, min(ch, fh - ry))",
          "    im = im.crop((rx, ry, rx + rw, ry + rh))",
          "max_d = max(256, int(os.environ['HUB_VIS_MAX']))",
          "sw, sh = im.size",
          "if max_d > 0 and (sw > max_d or sh > max_d):",
          "    scale = min(max_d / float(sw), max_d / float(sh))",
          "    sw, sh = max(1, round(sw * scale)), max(1, round(sh * scale))",
          "    im = im.resize((sw, sh))",
          "if im.mode not in ('RGB', 'L'): im = im.convert('RGB')",
          "im.save(os.environ['HUB_VIS_OUT'], format='JPEG', quality=84)",
          "print(json.dumps({'origW': rw, 'origH': rh, 'sentW': sw, 'sentH': sh, 'crop': {'x': rx, 'y': ry, 'width': rw, 'height': rh, 'fullWidth': fw, 'fullHeight': fh} if has_crop else None}))"
        ].join("\n");
        const { stdout } = await execFileAsync("python3", ["-c", pyCode], {
          timeout: 15000,
          env: {
            ...process.env,
            HUB_VIS_IN: inputPath,
            HUB_VIS_OUT: outPath,
            HUB_VIS_MAX: String(safeMaxDim),
            HUB_VIS_CROP: hasCrop ? "1" : "0",
            HUB_VIS_CX: String(cx),
            HUB_VIS_CY: String(cy),
            HUB_VIS_CW: String(cw),
            HUB_VIS_CH: String(ch)
          }
        });
        const meta = JSON.parse(stdout.trim());
        return {
          jpegPath: outPath,
          mimeType: "image/jpeg",
          origW: meta.origW,
          origH: meta.origH,
          sentW: meta.sentW,
          sentH: meta.sentH,
          cropApplied: meta.crop || null
        };
      } catch {}
    }

    if (process.platform === "darwin") {
      try {
        let sipsInput = inputPath;
        let appliedCrop = null;
        if (hasCrop && origMeta.width > 0 && origMeta.height > 0) {
          const rx = Math.min(Math.max(0, cx), Math.max(0, origMeta.width - 1));
          const ry = Math.min(Math.max(0, cy), Math.max(0, origMeta.height - 1));
          const rw = Math.max(1, Math.min(cw, origMeta.width - rx));
          const rh = Math.max(1, Math.min(ch, origMeta.height - ry));
          await execFileAsync("sips", ["-c", String(rh), String(rw), "--cropOffset", String(ry), String(rx), inputPath, "--out", outPath], { timeout: 15000 });
          sipsInput = outPath;
          appliedCrop = { x: rx, y: ry, width: rw, height: rh, fullWidth: origMeta.width, fullHeight: origMeta.height };
        }
        await execFileAsync("sips", ["-s", "format", "jpeg", "-Z", String(safeMaxDim), sipsInput, "--out", outPath], { timeout: 15000 });
        const sentMeta = detectImageMeta(outPath);
        return {
          jpegPath: outPath,
          mimeType: sentMeta.mimeType || "image/jpeg",
          origW: appliedCrop ? appliedCrop.width : origMeta.width,
          origH: appliedCrop ? appliedCrop.height : origMeta.height,
          sentW: sentMeta.width || (appliedCrop ? appliedCrop.width : origMeta.width),
          sentH: sentMeta.height || (appliedCrop ? appliedCrop.height : origMeta.height),
          cropApplied: appliedCrop
        };
      } catch {}
    }
    fs.copyFileSync(inputPath, outPath);
    return {
      jpegPath: outPath,
      mimeType: origMeta.mimeType || "image/jpeg",
      origW: origMeta.width,
      origH: origMeta.height,
      sentW: origMeta.width,
      sentH: origMeta.height,
      cropApplied: null,
      ...(hasCrop ? { cropSkippedReason: "Image processing backend (Pillow/sips) unavailable on host" } : {})
    };
  }

  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Drawing",
    "$raw = $null; $src = $null; $dst = $null",
    "try {",
    "  $raw = [System.Drawing.Bitmap]::new($env:HUB_VIS_IN)",
    "  $fw = $raw.Width; $fh = $raw.Height",
    hasCrop
      ? `  $rx = [Math]::Min($fw - 1, ${cx}); $ry = [Math]::Min($fh - 1, ${cy}); $rw = [Math]::Max(1, [Math]::Min(${cw}, $fw - $rx)); $rh = [Math]::Max(1, [Math]::Min(${ch}, $fh - $ry)); $src = $raw.Clone([System.Drawing.Rectangle]::new($rx, $ry, $rw, $rh), $raw.PixelFormat)`
      : "  $rx = 0; $ry = 0; $rw = $fw; $rh = $fh; $src = $raw",
    "  $ow = $src.Width; $oh = $src.Height",
    `  $maxD = ${safeMaxDim}`,
    "  $scale = 1.0",
    "  if ($ow -gt $maxD -or $oh -gt $maxD) { $scale = [Math]::Min($maxD / $ow, $maxD / $oh) }",
    "  $nw = [Math]::Max(1, [int][Math]::Round($ow * $scale))",
    "  $nh = [Math]::Max(1, [int][Math]::Round($oh * $scale))",
    "  $dst = [System.Drawing.Bitmap]::new($src, [System.Drawing.Size]::new($nw, $nh))",
    "  $dst.Save($env:HUB_VIS_OUT, [System.Drawing.Imaging.ImageFormat]::Jpeg)",
    '  Write-Output "$ow,$oh,$nw,$nh,$rx,$ry,$fw,$fh"',
    "} finally {",
    "  if ($dst) { $dst.Dispose() }",
    "  if ($src -and -not [object]::ReferenceEquals($src, $raw)) { $src.Dispose() }",
    "  if ($raw) { $raw.Dispose() }",
    "}"
  ].join("\r\n");

  const inv = buildPowershellInvocation(ps, { tmpDir, prefix: "vis_prep" });
  try {
    const { stdout } = await execPowershellAsync(inv.args, {
      timeout: 15000,
      env: { ...process.env, HUB_VIS_IN: inputPath, HUB_VIS_OUT: outPath }
    });
    const lastLine = stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || "";
    const [origW, origH, sentW, sentH, cropX, cropY, fullW, fullH] = lastLine.split(",").map(Number);
    if (!Number.isFinite(origW) || !Number.isFinite(origH) || origW <= 0 || origH <= 0) {
      throw new Error(`Invalid image preparation dimensions returned: "${lastLine}"`);
    }
    return {
      jpegPath: outPath,
      origW,
      origH,
      sentW,
      sentH,
      cropApplied: hasCrop ? { x: cropX, y: cropY, width: origW, height: origH, fullWidth: fullW, fullHeight: fullH } : null
    };
  } catch (err) {
    try { fs.rmSync(outPath, { force: true }); } catch {}
    throw err;
  } finally {
    inv.cleanup();
  }
}

// 4. Local Vision Inspect via free-tier Gemini Flash API (bypasses client image stripping)
export async function visionInspectGemini({
  imagePath,
  prompt,
  tmpDir,
  model = "gemini-3.5-flash-lite",
  maxDimension = 1280,
  crop = null,
  apiKey,
  proxyUrl = "",
  fallbackUrl = "",
  fallbackModels
}) {
  const key = apiKey || process.env.GEMINI_API_KEY || "";

  let prepared = null;
  let bodyFile = null;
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
            { inline_data: { mime_type: prepared.mimeType || "image/jpeg", data: b64 } }
          ]
        }
      ],
      generationConfig: { temperature: 0.1 }
    };

    const proxy = (proxyUrl || process.env.VISION_PROXY_URL || "").trim() || (await detectProxyUrl());
    let answerText = "";
    let usedModel = model;
    let fallbackUsed = false;
    let primaryErr = null;

    if (key) {
      try {
        fs.mkdirSync(tmpDir, { recursive: true });
        bodyFile = path.join(tmpDir, `vis_req_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.json`);
        fs.writeFileSync(bodyFile, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
        // Pass API key strictly via curl stdin (-K -) so it never touches disk or process argv
        const safeKeyHeader = String(key).replace(/[\r\n"\\]/g, "");
        const curlStdinCfg = `header = "x-goog-api-key: ${safeKeyHeader}"\n`;
        const curlArgs = [
          "-sS",
          "-X", "POST",
          "-H", "Content-Type: application/json",
          "-K", "-",
          "--data-binary", `@${bodyFile}`,
          "--max-time", "45"
        ];
        if (proxy) {
          curlArgs.push("--proxy", proxy);
        }
        curlArgs.push("--", url);

        const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
        const { stdout } = await runCurlWithStdinConfig(curlBin, curlArgs, curlStdinCfg, 50000);
        const resp = JSON.parse(stdout);
        if (resp.error) {
          throw new Error(`Gemini API error ${resp.error.code || ""}: ${resp.error.message || JSON.stringify(resp.error)}`);
        }
        answerText = (resp.candidates?.[0]?.content?.parts || [])
          .map((p) => p.text || "")
          .filter(Boolean)
          .join("\n")
          .trim();
        if (!answerText) {
          const blockReason = resp.promptFeedback?.blockReason;
          const finishReason = resp.candidates?.[0]?.finishReason;
          primaryErr = new Error(
            `Empty primary vision response${blockReason ? ` (blockReason=${blockReason})` : ""}${finishReason ? ` (finishReason=${finishReason})` : ""}`
          );
        }
      } catch (err) {
        primaryErr = new Error(sanitizeVisionError(err?.message || err));
      }
    } else {
      primaryErr = new Error("GEMINI_API_KEY not set");
    }

    // Optional fallback OpenAI-compatible vision endpoint (configured via config.json or VISION_FALLBACK_URL)
    const resolvedFallbackUrl = (fallbackUrl || process.env.VISION_FALLBACK_URL || "").trim();
    if (!answerText && resolvedFallbackUrl) {
      const fbModels = Array.isArray(fallbackModels) && fallbackModels.length
        ? fallbackModels
        : (process.env.VISION_FALLBACK_MODELS ? process.env.VISION_FALLBACK_MODELS.split(",").map((s) => s.trim()).filter(Boolean) : ["Kimi-K2.5", "DeepSeek-V4-Flash"]);
      let lastFbErr = null;
      const isLocalFb = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(resolvedFallbackUrl);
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
                  { type: "image_url", image_url: { url: `data:${prepared.mimeType || "image/jpeg"};base64,${b64}` } }
                ]
              }
            ]
          });
          let fbJson;
          let parsedFbUrl;
          try {
            parsedFbUrl = new URL(String(resolvedFallbackUrl || "").trim());
          } catch {
            throw new Error("Invalid vision fallbackUrl");
          }
          if (parsedFbUrl.protocol !== "http:" && parsedFbUrl.protocol !== "https:") {
            throw new Error(`Unsupported vision fallbackUrl protocol: ${parsedFbUrl.protocol}`);
          }
          const safeFallbackUrl = parsedFbUrl.toString();
          if (!isLocalFb && proxy) {
            fbBodyFile = path.join(tmpDir, `vis_fb_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.json`);
            fs.writeFileSync(fbBodyFile, fbPayload, { encoding: "utf8", mode: 0o600 });
            const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
            const { stdout: fbStdout } = await execFileAsync(curlBin, [
              "-sS",
              "-X", "POST",
              "-H", "Content-Type: application/json",
              "--data-binary", `@${fbBodyFile}`,
              "--max-time", "35",
              "--proxy", proxy,
              "--",
              safeFallbackUrl
            ], { timeout: 40000 });
            try {
              fbJson = JSON.parse(fbStdout);
            } catch {
              throw new Error(`Invalid fallback JSON: ${String(fbStdout || "").replace(/\s+/g, " ").trim().slice(0, 200)}`);
            }
          } else {
            const fbRes = await fetch(safeFallbackUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: fbPayload,
              redirect: "error",
              signal: AbortSignal.timeout(35000)
            });
            if (!fbRes.ok) {
              const errBody = (await fbRes.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
              throw new Error(`HTTP ${fbRes.status}${errBody ? `: ${errBody}` : ""}`);
            }
            fbJson = await fbRes.json();
          }
          if (fbJson?.error) {
            throw new Error(`Fallback API error: ${fbJson.error.message || JSON.stringify(fbJson.error).slice(0, 200)}`);
          }
          const rawContent = fbJson?.choices?.[0]?.message?.content;
          const txt = (Array.isArray(rawContent)
            ? rawContent.map((part) => (typeof part === "string" ? part : (typeof part?.text === "string" ? part.text : ""))).filter(Boolean).join("\n")
            : (typeof rawContent === "string" ? rawContent : "")).trim();
          if (txt) {
            answerText = txt;
            usedModel = fbModel;
            fallbackUsed = true;
            break;
          }
        } catch (fbErr) {
          lastFbErr = new Error(sanitizeVisionError(fbErr?.message || fbErr));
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
    if (prepared?.jpegPath) { try { fs.rmSync(prepared.jpegPath, { force: true }); } catch {} }
    if (bodyFile) { try { fs.rmSync(bodyFile, { force: true }); } catch {} }
  }
}
