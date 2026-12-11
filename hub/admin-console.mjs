import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Clean-room local-only Admin Console (loopback-isolated separate port, proxy-header rejection, CSRF token)

const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "cf-connecting-ip", "x-real-ip", "forwarded", "via"];

function isLoopbackAddress(addr) {
  const s = String(addr || "");
  return s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1";
}

function isLoopbackHost(hostHeader, port) {
  const h = String(hostHeader || "").trim().toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
}

function safeEq(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

async function readJsonBody(req, maxBytes = 128 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw new Error("Body too large");
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function writeJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(obj));
}

function pickNativeFolder() {
  return new Promise((resolve) => {
    const plat = process.platform;
    if (plat === "win32") {
      const ps = [
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$d = New-Object System.Windows.Forms.FolderBrowserDialog;",
        "$d.Description = 'Select workspace folder for Gemini Local Master Hub';",
        "$d.ShowNewFolderButton = $true;",
        "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Write-Output $d.SelectedPath }"
      ].join(" ");
      execFile("powershell.exe", ["-NoProfile", "-STA", "-Command", ps], { windowsHide: false, timeout: 120000 }, (err, stdout) => {
        if (err) {
          console.error("[admin-console] Native folder picker failed:", err?.message || err);
          return resolve({ cancelled: true, error: "Native folder picker failed" });
        }
        const picked = String(stdout || "").trim();
        resolve(picked ? { cancelled: false, path: picked } : { cancelled: true });
      });
      return;
    }
    if (plat === "darwin") {
      execFile("osascript", ["-e", 'POSIX path of (choose folder with prompt "Select workspace folder for Gemini Local Master Hub")'], { timeout: 120000 }, (err, stdout) => {
        if (err) return resolve({ cancelled: true });
        const picked = String(stdout || "").trim().replace(/\/$/, "");
        resolve(picked ? { cancelled: false, path: picked } : { cancelled: true });
      });
      return;
    }
    // Linux: try zenity then kdialog
    execFile("zenity", ["--file-selection", "--directory", "--title=Select workspace folder"], { timeout: 120000 }, (err, stdout) => {
      if (!err && String(stdout || "").trim()) {
        return resolve({ cancelled: false, path: String(stdout).trim() });
      }
      execFile("kdialog", ["--getexistingdirectory", os.homedir()], { timeout: 120000 }, (err2, stdout2) => {
        if (!err2 && String(stdout2 || "").trim()) {
          return resolve({ cancelled: false, path: String(stdout2).trim() });
        }
        resolve({ cancelled: true, error: "No native GUI folder picker (zenity/kdialog) available" });
      });
    });
  });
}

function renderConsoleHtml(csrfToken) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/png" href="/icon.png">
<title>Gemini Local Master Hub · LuCI Argon Console</title>
<style>
  :root {
    --primary: #5e72e4;
    --primary-hover: #4d61d8;
    --dark-primary: #483d8b;
    --bg: #f4f5f7;
    --sidebar-bg: #ffffff;
    --card-bg: #ffffff;
    --panel-2: #f7fafc;
    --border: #e9ecef;
    --input-border: #cad1d7;
    --text: #32325d;
    --text-body: #525f7f;
    --muted: #8898aa;
    --ok: #2dce89;
    --warn: #fb6340;
    --danger: #f5365c;
    --info: #11cdef;
    --shadow: 0 0 2rem 0 rgba(136, 152, 170, 0.14);
    --sidebar-w: 228px;
  }
  body.dark {
    --primary: #5e72e4;
    --primary-hover: #7082ec;
    --bg: #141720;
    --sidebar-bg: #1c2030;
    --card-bg: #1c2030;
    --panel-2: #161a27;
    --border: #2b3147;
    --input-border: #3a425e;
    --text: #f1f5f9;
    --text-body: #cbd5e1;
    --muted: #94a3b8;
    --shadow: 0 6px 24px rgba(0, 0, 0, 0.36);
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text-body); min-height: 100vh; }
  .layout { display: flex; min-height: 100vh; }
  /* Sidebar (Argon style) */
  .sidebar { position: fixed; top: 0; left: 0; bottom: 0; width: var(--sidebar-w); background: var(--sidebar-bg); border-right: 1px solid var(--border); box-shadow: var(--shadow); z-index: 40; display: flex; flex-direction: column; transition: transform .22s ease; }
  .brand-box { padding: 18px 18px 14px; border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 11px; }
  .logo { width: 38px; height: 38px; border-radius: 10px; background: linear-gradient(135deg, var(--primary), var(--dark-primary)); display: grid; place-items: center; font-weight: 800; color: #fff; font-size: 15px; box-shadow: 0 4px 10px rgba(94,114,228,.32); flex-shrink: 0; }
  .brand-title { font-size: 15px; font-weight: 700; color: var(--text); line-height: 1.2; }
  .brand-sub { font-size: 11px; color: var(--muted); margin-top: 2px; }
  .nav-list { padding: 12px 10px; display: flex; flex-direction: column; gap: 3px; flex: 1; overflow-y: auto; }
  .nav-group { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .7px; color: var(--muted); padding: 10px 12px 4px; }
  .nav-item { position: relative; display: flex; align-items: center; gap: 10px; padding: 9px 12px; border-radius: 8px; border: none; background: transparent; color: var(--text-body); font-size: 13px; font-weight: 600; cursor: pointer; text-align: left; width: 100%; transition: background .15s, color .15s; }
  .nav-item:hover { background: rgba(94,114,228,.08); color: var(--primary); }
  .nav-item.active { background: rgba(94,114,228,.12); color: var(--primary); font-weight: 700; }
  .nav-item.active::before { content: ""; position: absolute; left: 0; top: 7px; bottom: 7px; width: 3px; border-radius: 0 3px 3px 0; background: var(--primary); }
  .nav-item svg { width: 16px; height: 16px; flex-shrink: 0; }
  .sidebar-foot { padding: 12px 16px; border-top: 1px solid var(--border); font-size: 11px; color: var(--muted); line-height: 1.5; word-break: break-all; }
  /* Main Area */
  .main { flex: 1; margin-left: var(--sidebar-w); min-width: 0; display: flex; flex-direction: column; }
  .topbar { position: sticky; top: 0; z-index: 30; background: var(--card-bg); border-bottom: 1px solid var(--border); padding: 11px 24px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; box-shadow: 0 2px 10px rgba(136,152,170,.08); }
  .topbar-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .menu-btn { display: none; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--panel-2); color: var(--text); font-size: 16px; cursor: pointer; }
  .crumb { font-size: 14px; font-weight: 700; color: var(--text); }
  .crumb span { color: var(--muted); font-weight: 500; }
  .topbar-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .pill { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; padding: 5px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel-2); color: var(--text); }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 3px rgba(45,206,137,.2); }
  .content { padding: 20px 24px 44px; max-width: 1320px; width: 100%; margin: 0 auto; }
  /* Argon Hero + KPI Row */
  .argon-hero { background: linear-gradient(87deg, #5e72e4 0%, #825ee4 100%); border-radius: 12px; padding: 20px 24px 56px; color: #fff; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; box-shadow: 0 8px 24px rgba(94,114,228,.24); }
  .hero-title { font-size: 18px; font-weight: 700; letter-spacing: -.2px; }
  .hero-sub { font-size: 12px; opacity: .88; margin-top: 4px; }
  .hero-badge { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 600; padding: 6px 12px; border-radius: 999px; background: rgba(255,255,255,.16); border: 1px solid rgba(255,255,255,.28); backdrop-filter: blur(6px); }
  .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 18px; margin: -34px 0 18px; padding: 0; position: relative; z-index: 2; }
  .kpi-card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 10px; padding: 15px 18px; box-shadow: var(--shadow); display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; }
  .kpi-card > div:first-child { min-width: 0; flex: 1; }
  .kpi-card .row-desc { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .kpi-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .5px; color: var(--muted); }
  .kpi-val { font-size: 18px; font-weight: 700; color: var(--text); margin-top: 4px; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .kpi-icon { width: 42px; height: 42px; border-radius: 50%; display: grid; place-items: center; color: #fff; font-weight: 700; flex-shrink: 0; box-shadow: 0 4px 10px rgba(0,0,0,.12); }
  .kpi-icon.c1 { background: linear-gradient(135deg, #2dce89, #2dcecc); }
  .kpi-icon.c2 { background: linear-gradient(135deg, #5e72e4, #825ee4); }
  .kpi-icon.c3 { background: linear-gradient(135deg, #11cdef, #1171ef); }
  .kpi-icon.c4 { background: linear-gradient(135deg, #fb6340, #fbb140); }
  /* Overview & Config Grids (unified 50/50 split matching 4-col KPI gutter) */
  .ov-row-top, .ov-row-bottom { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; align-items: stretch; }
  .ov-row-top { margin-bottom: 18px; }
  .ov-row-top > .card, .ov-row-bottom > .card { display: flex; flex-direction: column; min-width: 0; }
  .cfg-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; align-items: start; }
  .card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 10px; padding: 18px 20px; box-shadow: var(--shadow); min-width: 0; }
  .card.wide { grid-column: 1 / -1; }
  .card h2 { min-height: 34px; margin: 0 0 14px; font-size: 15px; font-weight: 700; color: var(--text); display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
  .card h2 > .tag, .card h2 > .sec-link, .card h2 > .sub { flex-shrink: 0; }
  .sub { font-size: 12px; color: var(--muted); font-weight: 500; }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-variant-numeric: tabular-nums; }
  .pin-box { background: var(--panel-2); border: 1px dashed var(--primary); border-radius: 10px; padding: 14px 16px; display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
  .pin-val { font-size: 22px; font-weight: 700; letter-spacing: 3px; color: var(--primary); }
  .note-bar { display: flex; gap: 8px; margin-bottom: 12px; align-items: center; }
  .note-bar input[type=text], .note-bar button, #newRootInput, #pickFolderBtn, #addRootBtn { height: 36px; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--border); }
  .row.stack { flex-direction: column; align-items: stretch; gap: 8px; }
  .row.stack select { width: 100%; }
  .row:last-child { border-bottom: none; }
  .row-label { font-size: 13px; font-weight: 600; color: var(--text); }
  .row-desc { font-size: 12px; color: var(--muted); margin-top: 2px; line-height: 1.45; }
  button { background: var(--panel-2); color: var(--text); border: 1px solid var(--input-border); border-radius: 7px; padding: 7px 12px; font-size: 12px; font-weight: 600; cursor: pointer; transition: all .14s; }
  button:hover { border-color: var(--primary); color: var(--primary); }
  button.primary { background: var(--primary); border-color: var(--primary); color: #fff; box-shadow: 0 4px 6px rgba(50,50,93,.1), 0 1px 3px rgba(0,0,0,.08); }
  button.primary:hover { background: var(--primary-hover); border-color: var(--primary-hover); color: #fff; }
  button.danger { background: rgba(245,54,92,.1); border-color: rgba(245,54,92,.35); color: var(--danger); }
  button.danger:hover { background: var(--danger); color: #fff; border-color: var(--danger); }
  button.sm { padding: 4px 9px; font-size: 11px; }
  input[type=text], select { background: var(--card-bg); color: var(--text); border: 1px solid var(--input-border); border-radius: 7px; padding: 7px 10px; font-size: 13px; outline: none; transition: border-color .15s, box-shadow .15s; }
  input[type=text]:focus, select:focus { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(94,114,228,.16); }
  .switch { position: relative; width: 42px; height: 24px; flex: 0 0 auto; }
  .switch input { opacity: 0; width: 0; height: 0; }
  .slider { position: absolute; inset: 0; background: #cbd5e1; border-radius: 999px; transition: .18s; cursor: pointer; }
  body.dark .slider { background: #475569; }
  .slider:before { content: ""; position: absolute; width: 18px; height: 18px; left: 3px; top: 3px; background: #fff; border-radius: 50%; transition: .18s; box-shadow: 0 1px 3px rgba(0,0,0,.25); }
  .switch input:checked + .slider { background: var(--primary); }
  .switch input:checked + .slider:before { transform: translateX(18px); }
  .switch.warn input:checked + .slider { background: var(--warn); }
  .url-line { background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; font-size: 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; word-break: break-all; }
  .url-line > span.mono { min-width: 0; flex: 1; }
  .tag { display: inline-flex; align-items: center; font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 600; }
  .tag.ok { background: rgba(45,206,137,.15); color: #1aae6f; }
  body.dark .tag.ok { color: #6ee7b7; }
  .tag.off { background: rgba(136,152,170,.16); color: var(--muted); }
  .tag.err { background: rgba(245,54,92,.15); color: var(--danger); }
  .tag.warn { background: rgba(251,99,64,.15); color: var(--warn); }
  .tag.note { background: rgba(94,114,228,.14); color: var(--primary); }
  .token-item { background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; margin-bottom: 8px; }
  .token-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .token-edit { display: none; gap: 6px; margin-top: 8px; align-items: center; }
  .token-edit.open { display: flex; }
  .agents-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; align-items: stretch; }
  .agent-item { background: var(--panel-2); border: 1px solid var(--border); border-radius: 9px; padding: 12px; display: flex; flex-direction: column; justify-content: space-between; gap: 6px; height: 100%; }
  .agent-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--text); }
  .audit-table { width: 100%; border-collapse: collapse; font-size: 12px; }
  .audit-table th, .audit-table td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  .audit-table tbody tr:hover { background: rgba(94,114,228,.04); }
  .audit-table th { color: var(--muted); font-weight: 700; text-transform: uppercase; font-size: 11px; letter-spacing: .4px; background: var(--panel-2); position: sticky; top: 0; z-index: 1; }
  .detail-cell { max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
  .audit-scroll { max-height: 360px; overflow: auto; border: 1px solid var(--border); border-radius: 8px; }
  .toast { position: fixed; right: 20px; bottom: 20px; background: var(--text); color: #fff; padding: 10px 16px; border-radius: 8px; font-size: 13px; font-weight: 600; display: none; z-index: 99; box-shadow: 0 10px 30px rgba(0,0,0,.22); }
  body.dark .toast { background: var(--primary); }
  .backdrop { display: none; position: fixed; inset: 0; background: rgba(15,23,42,.45); z-index: 35; }
  .hidden-sec { display: none !important; }
  .kv-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .kv-table td { padding: 9px 4px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  .kv-table tr:last-child td { border-bottom: none; }
  .kv-k { color: var(--muted); width: 112px; white-space: nowrap; font-weight: 600; font-size: 12px; }
  .kv-v { color: var(--text); font-weight: 600; word-break: break-all; }
  .kv-badges { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .bar-row { display: grid; grid-template-columns: 140px 1fr 124px; gap: 10px; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--border); font-size: 12px; font-variant-numeric: tabular-nums; }
  .bar-row:last-child { border-bottom: none; }
  .bar-track { height: 8px; background: var(--panel-2); border: 1px solid var(--border); border-radius: 999px; overflow: hidden; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, var(--primary), #11cdef); border-radius: 999px; transition: width .25s ease; }
  .conn-item { background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .conn-item:last-child { margin-bottom: 0; }
  .sub-head { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .4px; color: var(--muted); margin: 4px 0 8px; }
  .sec-link { background: transparent; border: none; color: var(--primary); font-size: 12px; font-weight: 600; padding: 2px 6px; cursor: pointer; }
  .sec-link:hover { text-decoration: underline; border-color: transparent; }
  .modal-mask { display: none; position: fixed; inset: 0; background: rgba(15,23,42,.52); z-index: 80; align-items: center; justify-content: center; padding: 16px; }
  .modal-mask.open { display: flex; }
  .modal-box { width: 100%; max-width: 540px; background: var(--card-bg); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 20px 50px rgba(0,0,0,.28); overflow: hidden; display: flex; flex-direction: column; }
  .modal-head { padding: 14px 18px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 15px; font-weight: 700; color: var(--text); }
  .modal-path { padding: 10px 18px; background: var(--panel-2); border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 8px; }
  .modal-path-val { flex: 1; min-width: 0; font-size: 12px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .dir-list { max-height: 300px; overflow: auto; padding: 8px 12px; }
  .dir-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 7px; cursor: pointer; font-size: 13px; color: var(--text); }
  .dir-row:hover { background: rgba(94,114,228,.09); }
  .dir-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: flex; align-items: center; gap: 8px; }
  .modal-foot { padding: 12px 18px; border-top: 1px solid var(--border); display: flex; align-items: center; justify-content: flex-end; gap: 8px; background: var(--panel-2); }
  @media (max-width: 1100px) {
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .ov-row-top, .ov-row-bottom { grid-template-columns: 1fr; }
  }
  @media (max-width: 960px) {
    .cfg-grid { grid-template-columns: 1fr; }
  }
  @media (max-width: 900px) {
    .sidebar { transform: translateX(-100%); }
    .sidebar.open { transform: translateX(0); }
    .backdrop.open { display: block; }
    .main { margin-left: 0; }
    .menu-btn { display: inline-flex; align-items: center; }
    .kpi-grid { padding: 0; }
  }
</style>
</head>
<body>
<div class="backdrop" id="backdrop"></div>
<div class="layout">
  <aside class="sidebar" id="sidebar">
    <div class="brand-box">
      <div class="logo">GH</div>
      <div>
        <div class="brand-title">Gemini Hub</div>
        <div class="brand-sub">LuCI Argon Console</div>
      </div>
    </div>
    <nav class="nav-list" id="sideNav">
      <div class="nav-group" data-i18n="navGroupMonitor">监控</div>
      <button type="button" class="nav-item active" data-sec="overview">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>
        <span data-i18n="navOverview">总览</span>
      </button>
      <div class="nav-group" data-i18n="navGroupConfig">配置与运维</div>
      <button type="button" class="nav-item" data-sec="access">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        <span data-i18n="navAccess">接入与门禁</span>
      </button>
      <button type="button" class="nav-item" data-sec="security">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        <span data-i18n="navSecurity">安全与工作区</span>
      </button>
      <button type="button" class="nav-item" data-sec="agents">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>
        <span data-i18n="navAgents">多智能体</span>
      </button>
      <button type="button" class="nav-item" data-sec="audit">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
        <span data-i18n="navAudit">审计日志</span>
      </button>
    </nav>
    <div class="sidebar-foot" id="subtitle">Loading local hub state...</div>
  </aside>

  <div class="main">
    <header class="topbar">
      <div class="topbar-left">
        <button type="button" class="menu-btn" id="menuBtn">☰</button>
        <div class="crumb"><span data-i18n="crumbPrefix">系统 /</span> <span id="crumbCurrent" style="color:var(--text);font-weight:700;">总览</span></div>
      </div>
      <div class="topbar-right">
        <span class="pill"><span class="dot"></span><span id="osBadge">-</span></span>
        <span class="pill mono" id="verBadge">v-</span>
        <button type="button" id="themeBtn">☀ / 🌙</button>
        <button type="button" id="langBtn">EN / 中文</button>
        <button type="button" class="primary" id="refreshBtn" data-i18n="refresh">刷新</button>
      </div>
    </header>

    <main class="content">
      <!-- OVERVIEW TAB -->
      <div class="argon-hero" data-group="overview">
        <div>
          <div class="hero-title">Gemini Local Master Hub</div>
          <div class="hero-sub" data-i18n="heroSub">本机 MCP 中控实时监控 · 自动每 3 秒同步连接、调用与安全状态</div>
        </div>
        <div class="hero-badge"><span class="dot"></span><span id="heroBadge">-</span></div>
      </div>

      <div class="kpi-grid" data-group="overview">
        <div class="kpi-card">
          <div><div class="kpi-label" data-i18n="kpiUptime">服务运行</div><div class="kpi-val" id="kpiUptimeVal">-</div><div class="row-desc" id="kpiMemSub">-</div></div>
          <div class="kpi-icon c1">✓</div>
        </div>
        <div class="kpi-card">
          <div><div class="kpi-label" data-i18n="kpiConn">实时连接 / 设备</div><div class="kpi-val" id="kpiConnVal">0</div><div class="row-desc" id="kpiConnSub">-</div></div>
          <div class="kpi-icon c3">🔌</div>
        </div>
        <div class="kpi-card">
          <div><div class="kpi-label" data-i18n="kpiCalls">近期调用统计</div><div class="kpi-val" id="kpiCallsVal">0</div><div class="row-desc" id="kpiCallsSub">-</div></div>
          <div class="kpi-icon c4">⚡</div>
        </div>
        <div class="kpi-card">
          <div><div class="kpi-label" data-i18n="kpiResp">平均响应 / 鉴权</div><div class="kpi-val" id="kpiRespVal">-</div><div class="row-desc" id="kpiRespSub">-</div></div>
          <div class="kpi-icon c2">🔐</div>
        </div>
      </div>

      <div class="ov-row-top" data-group="overview">
        <!-- Overview Card 1: System & Policy Status -->
        <div class="card">
          <h2>
            <span data-i18n="ovSysTitle">系统与安全状态</span>
            <button type="button" class="sec-link" data-jump="security" data-i18n="goSecurity">前往安全策略 →</button>
          </h2>
          <table class="kv-table">
            <tbody id="ovSysBody"></tbody>
          </table>
        </div>

        <!-- Overview Card 2: Live Connections & Active Clients -->
        <div class="card">
          <h2>
            <span data-i18n="ovConnTitle">实时连接与活跃客户端</span>
            <button type="button" class="sec-link" data-jump="access" data-i18n="goAccess">管理门禁 →</button>
          </h2>
          <div class="sub-head" data-i18n="ovInflight">进行中的 MCP 请求</div>
          <div id="ovInflightList" style="margin-bottom:12px;"></div>
          <div class="sub-head" data-i18n="ovRecentClients">最近活跃客户端 / 已授权设备</div>
          <div id="ovClientsList" style="max-height:200px;overflow:auto;"></div>
        </div>
      </div>

      <div class="ov-row-bottom" data-group="overview">
        <!-- Overview Card 3: Top Tools -->
        <div class="card">
          <h2>
            <span data-i18n="ovTopToolsTitle">热门工具排行 (Top 6)</span>
            <span class="sub" id="ovTopToolsSummary">-</span>
          </h2>
          <div id="ovTopToolsList"></div>
        </div>

        <!-- Overview Card 4: Latest 10 Calls -->
        <div class="card">
          <h2>
            <span data-i18n="ovRecentCallsTitle">最新实时调用流（最新 10 条）</span>
            <button type="button" class="sec-link" data-jump="audit" data-i18n="goAudit">查看完整日志 →</button>
          </h2>
          <div class="audit-scroll" style="max-height:260px;">
            <table class="audit-table">
              <thead><tr><th>Time</th><th>Tool</th><th>Status</th><th>Duration</th><th>Detail</th></tr></thead>
              <tbody id="ovRecentCallsBody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="cfg-grid">
        <!-- Card 1: Endpoints & Tunnel -->
        <div class="card" data-group="access">
          <h2><span data-i18n="endpointsTitle">MCP 接入端点与穿透</span><span class="tag ok" id="tunnelTag">-</span></h2>
          <div id="secretPathSection">
            <div class="row-desc" style="margin-bottom:8px;" data-i18n="secretUrlHint">快速直连链接（SecretPath · 推荐 Gemini 网页/桌面端一步直连）：</div>
            <div class="url-line">
              <span class="mono" id="legacyUrl">-</span>
              <div style="display:flex;gap:6px;flex-shrink:0;">
                <button onclick="copyLegacy()" data-i18n="copyFullUrl">复制完整链接</button>
                <button class="danger" id="rotateSecretBtn" data-i18n="rotateSecret">一键换锁</button>
              </div>
            </div>
          </div>
          <div id="oauthUrlSection" style="display:none;">
            <div class="row-desc" style="margin-bottom:8px;" data-i18n="oauthUrlHint">OAuth 2.1 标准端点（Client ID/Secret 留空，弹窗输下方一次性 PIN 批准）：</div>
            <div class="url-line"><span class="mono" id="oauthUrl">-</span><button onclick="copyText(document.getElementById('oauthUrl').textContent)">Copy</button></div>
          </div>
          <div class="row-desc" id="inactiveEndpointNote" style="margin-top:4px;font-size:11px;"></div>
          <div class="row stack" style="margin-top:8px;">
            <div>
              <div class="row-label" data-i18n="tunnelModeLabel">穿透模式 (重启守护进程生效)</div>
              <div class="row-desc" data-i18n="tunnelModeDesc">Tailscale Funnel 无需买域名即可获得永久固定 HTTPS</div>
            </div>
            <select id="tunnelModeSel">
              <option value="tailscale-funnel">Tailscale Funnel (固定免域名)</option>
              <option value="cloudflare-quick">Cloudflare Quick Tunnel</option>
              <option value="cloudflare-named">Cloudflare Named Tunnel</option>
              <option value="ngrok">ngrok Tunnel</option>
              <option value="none">Local Only / Custom Proxy</option>
            </select>
          </div>
        </div>

        <!-- Card 2: OAuth 2.1 One-Time PIN & Tokens -->
        <div class="card" id="oauthCard" data-group="access">
          <h2><span data-i18n="oauthTitle">OAuth 2.1 一次性本地门禁</span><span class="tag ok" id="tokenCountTag">0 tokens</span></h2>
          <div id="oauthInactiveBanner" style="display:none;background:var(--panel-2);border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:10px;">
            <div class="row-desc" data-i18n="oauthOffHint" style="margin-bottom:8px;">当前为「快速直连链接 (SecretPath)」模式，OAuth 2.1 端点与 .well-known 探测已彻底关闭（零冲突、免弹窗）。如需接入 Claude / ChatGPT 远端 MCP 或启用一次性 PIN 门禁，可一键切换：</div>
            <button class="primary" id="switchToOauthBtn" data-i18n="switchToOauth">切换为 OAuth 2.1 模式</button>
          </div>
          <div id="oauthActiveBody">
            <div class="pin-box">
              <div>
                <div class="row-desc" data-i18n="pinLabel">当前一次性授权 PIN（批准后自动轮换）</div>
                <div class="pin-val mono" id="pinVal">----</div>
              </div>
              <div style="display:flex;gap:6px;">
                <button onclick="copyText(document.getElementById('pinVal').textContent)">Copy</button>
                <button id="rotatePinBtn" data-i18n="rotatePin">换新 PIN</button>
              </div>
            </div>
            <div class="note-bar">
              <input type="text" id="pinNoteInput" maxlength="80" style="flex:1;" placeholder="备注本次授权用户/设备（如：手机 Gemini / 办公室电脑）">
              <button class="primary" id="savePinNoteBtn" data-i18n="savePinNote">保存备注</button>
            </div>
            <div id="tokenList" style="max-height:200px;overflow:auto;margin-bottom:10px;"></div>
            <button class="danger" style="width:100%;" id="revokeAllBtn" data-i18n="revokeAll">紧急吊销全部 OAuth Token（立即断开所有远端会话）</button>
          </div>
        </div>

        <!-- Card 2b: Multi-Client & Resource Locks -->
        <div class="card wide" data-group="access">
          <h2><span data-i18n="clientsLocksTitle">多端路由与实时资源锁</span><button type="button" id="releaseAllLocksBtn" class="danger sm">Release All</button></h2>
          <div id="clientsLocksList" style="max-height:220px;overflow:auto;"></div>
        </div>

        <!-- Card 3: Security Switches -->
        <div class="card" data-group="security">
          <h2><span data-i18n="secTitle">实时安全策略（立即生效）</span></h2>
          <div class="row">
            <div><div class="row-label" data-i18n="secProfile">安全权限档位 (securityProfile)</div><div class="row-desc" data-i18n="secProfileDesc">power 全权 / standard 允许改码与 checks 禁用 shell / readonly 只读</div></div>
            <select id="secProfileSel">
              <option value="power">power (全权)</option>
              <option value="standard">standard (改码+checks)</option>
              <option value="readonly">readonly (纯只读)</option>
            </select>
          </div>
          <div class="row">
            <div><div class="row-label" data-i18n="pauseWrites">紧急暂停所有写入与执行 (423 Locked)</div><div class="row-desc" data-i18n="pauseWritesDesc">一键熔断远程改码、文件写入、命令与外部 MCP 调用</div></div>
            <label class="switch warn"><input type="checkbox" id="swPauseWrites"><span class="slider"></span></label>
          </div>
          <div class="row">
            <div><div class="row-label" data-i18n="readOnly">只读模式 (Read-Only)</div><div class="row-desc" data-i18n="readOnlyDesc">禁止写文件、改码、执行脚本、点击桌面或操作浏览器</div></div>
            <label class="switch warn"><input type="checkbox" id="swReadOnly"><span class="slider"></span></label>
          </div>
          <div class="row">
            <div><div class="row-label" data-i18n="disableShell">禁用 Shell / 派活执行</div><div class="row-desc" data-i18n="disableShellDesc">阻止 run_shell / run_script / run_checks / dispatch_agent</div></div>
            <label class="switch warn"><input type="checkbox" id="swDisableShell"><span class="slider"></span></label>
          </div>
          <div class="row">
            <div><div class="row-label" data-i18n="secretShield">Secret Shield 自动脱敏</div><div class="row-desc" data-i18n="secretShieldDesc">返回云端前自动遮蔽 API Key / Token / JWT / PEM 私钥</div></div>
            <label class="switch"><input type="checkbox" id="swSecretShield"><span class="slider"></span></label>
          </div>
          <div class="row">
            <div><div class="row-label" data-i18n="sensitiveGuard">敏感目录红线黑名单</div><div class="row-desc" data-i18n="sensitiveGuardDesc">拦截 .ssh / .aws / .npmrc / Keychain / 浏览器密码库与悬空软链</div></div>
            <label class="switch"><input type="checkbox" id="swSensitiveGuard"><span class="slider"></span></label>
          </div>
          <div class="row stack">
            <div><div class="row-label" data-i18n="authMode">HTTP 鉴权模式（二选一）</div><div class="row-desc" data-i18n="authModeDesc">非黑即白切换，彻底杜绝 .well-known 探测冲突</div></div>
            <select id="authModeSel">
              <option value="legacy" data-i18n="optSecretPath">快速直连链接 (SecretPath · 推荐 Gemini)</option>
              <option value="oauth2" data-i18n="optOAuth2">OAuth 2.1 标准门禁 (PIN · Claude/ChatGPT)</option>
            </select>
          </div>
        </div>

        <!-- Card 4: Allowed Roots -->
        <div class="card" data-group="security">
          <h2><span data-i18n="rootsTitle">授权工作区白名单</span></h2>
          <div class="row">
            <div><div class="row-label" data-i18n="allowAll">允许访问本机任意路径 (allowAllPaths)</div><div class="row-desc" data-i18n="allowAllDesc">开启时仍受上方敏感目录红线保护</div></div>
            <label class="switch warn"><input type="checkbox" id="swAllowAll"><span class="slider"></span></label>
          </div>
          <div id="rootsList" style="margin:10px 0;max-height:160px;overflow:auto;"></div>
          <div style="display:flex;gap:6px;">
            <input type="text" id="newRootInput" style="flex:1;" placeholder="C:\\projects or /Users/me/code">
            <button id="pickFolderBtn" data-i18n="pickFolder">选目录...</button>
            <button class="primary" id="addRootBtn" data-i18n="add">添加</button>
          </div>
        </div>

        <!-- Card 4b: Checkpoints -->
        <div class="card" data-group="security">
          <h2><span data-i18n="cpTitle">整批改码 Checkpoints（一键回滚）</span><button type="button" class="sm" id="refreshCpBtn">Refresh</button></h2>
          <div id="cpList" style="max-height:210px;overflow:auto;"></div>
        </div>

        <!-- Card 4c: Tool Groups Profile -->
        <div class="card" data-group="security">
          <h2><span data-i18n="toolGroupsTitle">按需工具组裁剪（节省上下文 Token）</span><button type="button" class="sm" id="resetToolGroupsBtn">All</button></h2>
          <div id="toolGroupsList" style="display:flex;flex-wrap:wrap;gap:8px;padding:6px 0;"></div>
        </div>

        <!-- Card 5: Pluggable Agents -->
        <div class="card wide" data-group="agents">
          <h2><span data-i18n="agentsTitle">本机可插拔多智能体（dispatch_agent）</span><span class="sub" data-i18n="agentsHint">仅你明确开启的 CLI 会开放给云端派活</span></h2>
          <div class="agents-grid" id="agentsGrid"></div>
        </div>

        <!-- Card 5b: External MCP Hub -->
        <div class="card wide" data-group="agents">
          <h2><span data-i18n="mcpHubTitle">外部 stdio MCP 聚合（mcp_hub）</span><button type="button" class="primary sm" id="scanMcpBtn" data-i18n="scanMcp">扫描本机 IDE</button></h2>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;">
            <button type="button" class="sm" data-action="mcp-preset" data-val="ast-grep">+ ast-grep</button>
            <button type="button" class="sm" data-action="mcp-preset" data-val="serena">+ serena</button>
            <button type="button" class="sm" data-action="mcp-preset" data-val="context7">+ context7</button>
          </div>
          <div id="mcpHubList" style="max-height:240px;overflow:auto;"></div>
        </div>

        <!-- Card 6a: Tool Metrics (P95 / Error Rate) -->
        <div class="card wide" data-group="audit">
          <h2><span data-i18n="metricsTitle">单工具调用统计与耗时看板（P95 / 错误率）</span><button type="button" class="sm" id="refreshMetricsBtn">Refresh</button></h2>
          <div class="audit-scroll" style="max-height:230px;">
            <table class="audit-table">
              <thead><tr><th>Tool</th><th>Calls</th><th>OK</th><th>Err/Blk</th><th>Error %</th><th>Avg</th><th>P95</th><th>Max</th></tr></thead>
              <tbody id="metricsBody"></tbody>
            </table>
          </div>
        </div>

        <!-- Card 6: Live Audit Log -->
        <div class="card wide" data-group="audit">
          <h2>
            <span data-i18n="auditTitle">实时工具调用审计日志（JSONL · 已脱敏）</span>
            <div style="display:flex;gap:8px;align-items:center;">
              <input type="text" id="auditFilter" placeholder="Filter tool..." style="width:160px;">
              <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:4px;"><input type="checkbox" id="auditOnlyErr"> Errors only</label>
            </div>
          </h2>
          <div class="audit-scroll">
            <table class="audit-table">
              <thead><tr><th>Time</th><th>Tool</th><th>Status</th><th>Duration</th><th>Detail</th></tr></thead>
              <tbody id="auditBody"></tbody>
            </table>
          </div>
        </div>
      </div>
    </main>
  </div>
</div>
<div class="modal-mask" id="folderModal">
  <div class="modal-box">
    <div class="modal-head">
      <span id="folderModalTitle">选择工作区目录</span>
      <button type="button" class="sm" id="folderCloseBtn">×</button>
    </div>
    <div class="modal-path">
      <button type="button" class="sm" id="folderUpBtn">↑ 上级</button>
      <span class="mono modal-path-val" id="folderCurPath">-</span>
    </div>
    <div class="dir-list" id="folderDirList"></div>
    <div class="modal-foot">
      <button type="button" id="folderCancelBtn">取消</button>
      <button type="button" class="primary" id="folderSelectBtn">选择当前目录</button>
    </div>
  </div>
</div>
<div class="toast" id="toast"></div>
<script>
const CSRF = ${JSON.stringify(csrfToken)};
let STATE = null;
let LANG = "zh";
let ACTIVE_SEC = "overview";
const I18N = {
  zh: {
    navGroupMonitor: "监控",
    navGroupConfig: "配置与运维",
    heroSub: "本机 MCP 中控实时监控 · 自动每 3 秒同步连接、调用与安全状态",
    navOverview: "总览",
    navAccess: "接入与门禁",
    navSecurity: "安全与工作区",
    navAgents: "多智能体",
    navAudit: "审计日志",
    crumbPrefix: "系统 /",
    refresh: "刷新",
    kpiUptime: "服务运行",
    kpiConn: "实时连接 / 设备",
    kpiCalls: "近期调用统计",
    kpiResp: "平均响应 / 鉴权",
    ovSysTitle: "系统与安全状态",
    goSecurity: "前往安全策略 →",
    ovConnTitle: "实时连接与活跃客户端",
    goAccess: "管理门禁 →",
    ovInflight: "进行中的 MCP 请求",
    ovRecentClients: "最近活跃客户端 / 已授权设备",
    ovTopToolsTitle: "热门工具调用排行（最近 200 次）",
    ovRecentCallsTitle: "最新实时调用流（最新 10 条）",
    goAudit: "查看完整日志 →",
    endpointsTitle: "MCP 接入端点与穿透",
    secretUrlHint: "快速直连链接（SecretPath · 推荐 Gemini 网页/桌面端一步直连）：",
    copyFullUrl: "复制完整链接",
    rotateSecret: "一键换锁",
    oauthUrlHint: "OAuth 2.1 标准端点（Client ID/Secret 留空，弹窗输下方一次性 PIN 批准）：",
    oauthOffHint: "当前为「快速直连链接 (SecretPath)」模式，OAuth 2.1 与 .well-known 探测已彻底关闭（零冲突、免弹窗）。如需接入 Claude / ChatGPT 远端 MCP 或启用一次性 PIN 门禁，可一键切换：",
    switchToOauth: "切换为 OAuth 2.1 模式",
    tunnelModeLabel: "穿透模式（重启守护进程生效）",
    tunnelModeDesc: "Tailscale Funnel 无需买域名即可获得永久固定 HTTPS",
    oauthTitle: "OAuth 2.1 一次性本地门禁",
    pinLabel: "当前一次性授权 PIN（批准后自动轮换）",
    rotatePin: "换新 PIN",
    savePinNote: "保存备注",
    revokeAll: "紧急吊销全部 OAuth Token（立即断开所有远端会话）",
    secTitle: "实时安全策略（立即生效）",
    secProfile: "安全权限档位 (securityProfile)",
    secProfileDesc: "power 全权 / standard 允许改码与 checks 禁用 shell / readonly 只读",
    pauseWrites: "紧急暂停所有写入与执行 (423 Locked)",
    pauseWritesDesc: "一键熔断远程改码、文件写入、命令与外部 MCP 调用",
    readOnly: "只读模式 (Read-Only)",
    readOnlyDesc: "禁止写文件、改码、执行脚本、点击桌面或操作浏览器",
    disableShell: "禁用 Shell / 派活执行",
    disableShellDesc: "阻止 run_shell / run_script / run_checks / dispatch_agent",
    secretShield: "Secret Shield 自动脱敏",
    secretShieldDesc: "返回云端前自动遮蔽 API Key / Token / JWT / PEM 私钥",
    sensitiveGuard: "敏感目录红线黑名单",
    sensitiveGuardDesc: "拦截 .ssh / .aws / .npmrc / Keychain / 浏览器密码库与悬空软链",
    authMode: "HTTP 鉴权模式（二选一）",
    authModeDesc: "非黑即白切换，彻底杜绝 .well-known 探测冲突",
    optSecretPath: "快速直连链接 (SecretPath · 推荐 Gemini)",
    optOAuth2: "OAuth 2.1 标准门禁 (PIN · Claude/ChatGPT)",
    rootsTitle: "授权工作区白名单",
    allowAll: "允许访问本机任意路径 (allowAllPaths)",
    allowAllDesc: "开启时仍受上方敏感目录红线保护",
    pickFolder: "选目录...",
    add: "添加",
    agentsTitle: "本机可插拔多智能体（dispatch_agent）",
    agentsHint: "仅你明确开启的 CLI 会开放给云端派活",
    cpTitle: "整批改码 Checkpoints（一键回滚）",
    mcpHubTitle: "外部 stdio MCP 聚合（mcp_hub）",
    scanMcp: "扫描本机 IDE",
    toolGroupsTitle: "按需工具组裁剪（节省上下文 Token）",
    clientsLocksTitle: "多端路由与实时资源锁",
    metricsTitle: "单工具调用统计与耗时看板（P95 / 错误率）",
    auditTitle: "实时工具调用审计日志（JSONL · 已脱敏）"
  },
  en: {
    navGroupMonitor: "Monitor",
    navGroupConfig: "Manage",
    heroSub: "Local MCP Control Hub · Live connections, call telemetry & policy sync every 3s",
    navOverview: "Overview",
    navAccess: "Access & Gate",
    navSecurity: "Security & Roots",
    navAgents: "Local Agents",
    navAudit: "Audit Log",
    crumbPrefix: "System /",
    refresh: "Refresh",
    kpiUptime: "Uptime",
    kpiConn: "Live Conn / Devices",
    kpiCalls: "Recent Calls",
    kpiResp: "Avg Latency / Auth",
    ovSysTitle: "System & Security Status",
    goSecurity: "Security Policy →",
    ovConnTitle: "Live Connections & Active Clients",
    goAccess: "Manage Access →",
    ovInflight: "In-Flight MCP Requests",
    ovRecentClients: "Recent Active Clients / Authorized Devices",
    ovTopToolsTitle: "Top Tools (Last 200 Calls)",
    ovRecentCallsTitle: "Latest Live Calls (Last 10)",
    goAudit: "Full Audit Log →",
    endpointsTitle: "MCP Endpoints & Tunnel",
    secretUrlHint: "Quick Direct URL (SecretPath · Best for Gemini Web/Desktop 1-step setup):",
    copyFullUrl: "Copy Full URL",
    rotateSecret: "Rotate SecretPath",
    oauthUrlHint: "OAuth 2.1 Standard Endpoint (leave Client ID/Secret blank, approve with PIN below):",
    oauthOffHint: "Quick Direct URL (SecretPath) mode is active — OAuth 2.1 and .well-known discovery are completely off (zero discovery conflicts). Switch below for Claude / ChatGPT remote MCP or one-time PIN gating:",
    switchToOauth: "Switch to OAuth 2.1 Mode",
    tunnelModeLabel: "Tunnel Mode (restart daemon to apply)",
    tunnelModeDesc: "Tailscale Funnel gives a free permanent *.ts.net HTTPS URL without owning a domain",
    oauthTitle: "OAuth 2.1 One-Time Local Owner Gate",
    pinLabel: "Current One-Time Approval PIN (auto-rotates after use)",
    rotatePin: "Rotate PIN",
    savePinNote: "Save Note",
    revokeAll: "Emergency Revoke All OAuth Tokens",
    secTitle: "Live Security Policy (instant effect)",
    secProfile: "Security Profile (securityProfile)",
    secProfileDesc: "power (full) / standard (edits + checks, no shell) / readonly",
    pauseWrites: "Emergency Pause Writes & Exec (423 Locked)",
    pauseWritesDesc: "Immediately blocks all remote edits, writes, shell & external MCP calls",
    readOnly: "Read-Only Mode",
    readOnlyDesc: "Blocks file writes, edits, scripts, desktop clicks, and browser mutations",
    disableShell: "Disable Shell & Agent Execution",
    disableShellDesc: "Blocks run_shell / run_script / run_checks / dispatch_agent(run)",
    secretShield: "Secret Shield Auto-Redaction",
    secretShieldDesc: "Redacts API keys, tokens, JWTs & PEM private keys before sending to cloud",
    sensitiveGuard: "Sensitive Path Hard Blacklist",
    sensitiveGuardDesc: "Blocks .ssh / .aws / .npmrc / Keychain / browser credential DBs & dangling symlinks",
    authMode: "HTTP Auth Mode (2-Way)",
    authModeDesc: "Clean binary toggle — zero .well-known discovery conflicts",
    optSecretPath: "Quick Direct URL (SecretPath · Best for Gemini)",
    optOAuth2: "OAuth 2.1 Owner Gate (PIN · Claude/ChatGPT)",
    rootsTitle: "Allowed Workspace Roots",
    allowAll: "Allow All Paths (allowAllPaths)",
    allowAllDesc: "Sensitive Path Blacklist still protects credential stores",
    pickFolder: "Browse...",
    add: "Add",
    agentsTitle: "Pluggable Local Agents (dispatch_agent)",
    agentsHint: "Only explicitly enabled CLIs can be dispatched by cloud models",
    cpTitle: "Atomic Edit Checkpoints (1-Click Rollback)",
    mcpHubTitle: "External stdio MCP Aggregator (mcp_hub)",
    scanMcp: "Scan Local IDEs",
    toolGroupsTitle: "Tool Groups Profile (Save Context Tokens)",
    clientsLocksTitle: "Multi-Client Routes & Active Locks",
    metricsTitle: "Per-Tool Latency & Error Rate Metrics (P95)",
    auditTitle: "Live Tool Audit Log (JSONL · Secret-Redacted)"
  }
};

function applyTheme(dark) {
  document.body.classList.toggle("dark", Boolean(dark));
  try { localStorage.setItem("argonTheme", dark ? "dark" : "light"); } catch {}
}
try {
  if (localStorage.getItem("argonTheme") === "dark") applyTheme(true);
} catch {}

function formatUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (d > 0) return d + "d " + h + "h " + m + "m";
  if (h > 0) return h + "h " + m + "m " + r + "s";
  if (m > 0) return m + "m " + r + "s";
  return r + "s";
}

function updateBreadcrumb() {
  const dict = I18N[LANG] || I18N.zh;
  const map = {
    overview: dict.navOverview,
    access: dict.navAccess,
    security: dict.navSecurity,
    agents: dict.navAgents,
    audit: dict.navAudit
  };
  const el = document.getElementById("crumbCurrent");
  if (el) el.textContent = map[ACTIVE_SEC] || dict.navOverview;
}

function switchSection(sec) {
  ACTIVE_SEC = sec || "overview";
  document.querySelectorAll("#sideNav .nav-item").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-sec") === ACTIVE_SEC);
  });
  document.querySelectorAll("[data-group]").forEach((el) => {
    const groups = (el.getAttribute("data-group") || "").split(" ");
    el.classList.toggle("hidden-sec", !groups.includes(ACTIVE_SEC));
  });
  updateBreadcrumb();
  document.getElementById("sidebar").classList.remove("open");
  document.getElementById("backdrop").classList.remove("open");
  if (ACTIVE_SEC === "overview") refreshOverview().catch(() => {});
  if (ACTIVE_SEC === "security") refreshCheckpoints().catch(() => {});
  if (ACTIVE_SEC === "agents") refreshMcpHub().catch(() => {});
  if (ACTIVE_SEC === "audit") { refreshAudit().catch(() => {}); refreshMetrics().catch(() => {}); }
}

function applyI18n() {
  const dict = I18N[LANG] || I18N.zh;
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const k = el.getAttribute("data-i18n");
    if (dict[k]) el.textContent = dict[k];
  });
  const pn = document.getElementById("pinNoteInput");
  if (pn) {
    pn.placeholder = LANG === "zh"
      ? "备注本次授权用户/设备（如：手机 Gemini / 办公室电脑）"
      : "User / device note for next PIN approval (e.g. Phone Gemini)";
  }
  updateBreadcrumb();
}

function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.style.display = "block";
  clearTimeout(window._t);
  window._t = setTimeout(() => { t.style.display = "none"; }, 2400);
}

async function apiGet(path) {
  const r = await fetch(path, { headers: { "X-CSRF-Token": CSRF } });
  return r.json();
}
async function apiPost(path, body = {}) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": CSRF },
    body: JSON.stringify(body)
  });
  return r.json();
}

function copyText(txt) {
  if (!txt || txt === "-") return;
  navigator.clipboard?.writeText(txt).then(() => toast("Copied!")).catch(() => toast(txt));
}
function copyLegacy() {
  if (STATE?.endpoints?.legacyFull) copyText(STATE.endpoints.legacyFull);
}

function esc(s) {
  return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

async function refreshAll() {
  const s = await apiGet("/api/state");
  STATE = s;
  document.getElementById("osBadge").textContent = s.platform + " (" + s.arch + ")";
  document.getElementById("verBadge").textContent = "v" + s.version;
  document.getElementById("subtitle").innerHTML = "MCP :" + esc(s.mcpPort) + " · Admin :" + esc(s.adminPort) + "<br>" + esc(s.dataDir);
  document.getElementById("tunnelTag").textContent = s.tunnelMode || "auto";
  const isOAuth = s.policy.authMode === "oauth2";

  document.getElementById("oauthUrl").textContent = s.endpoints.oauthUrl;
  document.getElementById("legacyUrl").textContent = s.endpoints.legacyMasked;
  document.getElementById("secretPathSection").style.display = isOAuth ? "none" : "block";
  document.getElementById("oauthUrlSection").style.display = isOAuth ? "block" : "none";
  document.getElementById("oauthInactiveBanner").style.display = isOAuth ? "none" : "block";
  document.getElementById("oauthActiveBody").style.display = isOAuth ? "block" : "none";
  document.getElementById("inactiveEndpointNote").textContent = isOAuth
    ? (LANG === "zh" ? "当前为严格 OAuth 2.1 模式，SecretPath 入口已彻底关闭。" : "Strict OAuth 2.1 active — SecretPath route is closed.")
    : (LANG === "zh" ? "当前为快速直连模式，/mcp OAuth 入口已关闭（如 URL 意外泄露可点右侧「一键换锁」立即作废旧链接）。" : "Quick Direct mode active — OAuth /mcp is off. Click Rotate SecretPath anytime if your URL leaked.");
  document.getElementById("tunnelModeSel").value = s.tunnelMode || "cloudflare-quick";

  document.getElementById("pinVal").textContent = s.oauth.pin;
  const pinInput = document.getElementById("pinNoteInput");
  if (document.activeElement !== pinInput) {
    pinInput.value = s.oauth.pinNote || "";
  }
  const tokTag = document.getElementById("tokenCountTag");
  tokTag.textContent = isOAuth ? (s.oauth.activeTokens.length + " active") : (LANG === "zh" ? "未启用" : "OFF");
  tokTag.className = "tag " + (isOAuth ? "ok" : "off");
  const tl = document.getElementById("tokenList");
  if (!s.oauth.activeTokens.length) {
    tl.innerHTML = '<div class="row-desc">No active OAuth 2.1 tokens yet.</div>';
  } else {
    tl.innerHTML = s.oauth.activeTokens.map((t) => {
      const noteTag = t.userNote
        ? '<span class="tag note">👤 ' + esc(t.userNote) + '</span>'
        : '<span class="tag off">' + (LANG === "zh" ? "未备注" : "No note") + '</span>';
      return '<div class="token-item">' +
        '<div class="token-top">' +
          '<div><div class="row-label" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' + noteTag + '<span>' + esc(t.client_name) + '</span></div>' +
          '<div class="row-desc mono">' + esc(t.id) + ' · last: ' + esc(t.lastUsedAt || "never") + '</div></div>' +
          '<div style="display:flex;gap:6px;">' +
            '<button class="sm" data-action="edit-token-note" data-val="' + encodeURIComponent(t.id) + '">' + (LANG === "zh" ? "备注" : "Note") + '</button>' +
            '<button class="danger sm" data-action="revoke-token" data-val="' + encodeURIComponent(t.id) + '">' + (LANG === "zh" ? "吊销" : "Revoke") + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="token-edit" id="edit-' + esc(t.id) + '">' +
          '<input type="text" maxlength="80" style="flex:1;padding:5px 8px;font-size:12px;" value="' + esc(t.userNote || "") + '" placeholder="' + (LANG === "zh" ? "输入用户/设备备注..." : "Enter user/device note...") + '">' +
          '<button class="primary sm" data-action="save-token-note" data-val="' + encodeURIComponent(t.id) + '">' + (LANG === "zh" ? "保存" : "Save") + '</button>' +
          '<button class="sm" data-action="cancel-token-note" data-val="' + encodeURIComponent(t.id) + '">' + (LANG === "zh" ? "取消" : "Cancel") + '</button>' +
        '</div>' +
      '</div>';
    }).join("");
  }

  document.getElementById("secProfileSel").value = s.policy.securityProfile || "power";
  document.getElementById("swPauseWrites").checked = Boolean(s.policy.pauseWrites);
  document.getElementById("swReadOnly").checked = Boolean(s.policy.readOnlyMode);
  document.getElementById("swDisableShell").checked = Boolean(s.policy.disableShell);
  document.getElementById("swSecretShield").checked = Boolean(s.policy.secretShield);
  document.getElementById("swSensitiveGuard").checked = Boolean(s.policy.sensitivePathGuard);
  document.getElementById("authModeSel").value = isOAuth ? "oauth2" : "legacy";
  document.getElementById("swAllowAll").checked = Boolean(s.policy.allowAllPaths);

  const rl = document.getElementById("rootsList");
  rl.innerHTML = (s.policy.allowedRoots || []).map((r) =>
    '<div class="row" style="padding:6px 0;"><span class="mono" style="font-size:12px;word-break:break-all;">' + esc(r) + '</span><button class="danger sm" data-action="remove-root" data-val="' + encodeURIComponent(r) + '">×</button></div>'
  ).join("") || '<div class="row-desc">No roots configured.</div>';

  const ag = document.getElementById("agentsGrid");
  ag.innerHTML = (s.agents || []).map((a) =>
    '<div class="agent-item"><div class="agent-top"><strong style="font-size:13px;">' + esc(a.label) + '</strong><label class="switch"><input type="checkbox" ' + (a.enabled ? "checked" : "") + ' data-action="toggle-agent" data-val="' + encodeURIComponent(a.id) + '"><span class="slider"></span></label></div>' +
    '<div><span class="tag ' + (a.installed ? "ok" : "off") + '">' + (a.installed ? "Installed" : "Not found") + '</span> <span class="mono" style="font-size:11px;color:var(--muted);">' + esc(a.id) + '</span></div>' +
    '<div class="row-desc mono" style="font-size:11px;word-break:break-all;">' + esc(a.resolvedCommand || a.command || "-") + '</div></div>'
  ).join("");

  renderToolGroups(s);
  renderClientsLocks(s);
  await Promise.all([refreshAudit(), refreshOverview(), refreshCheckpoints(), refreshMcpHub(), refreshMetrics()]);
}

async function refreshMetrics() {
  try {
    const res = await apiGet("/api/metrics");
    const body = document.getElementById("metricsBody");
    const list = (res.tools || []).slice(0, 20);
    body.innerHTML = list.map((m) =>
      '<tr><td class="mono">' + esc(m.tool) + '</td><td class="mono">' + m.calls + '</td><td class="mono">' + m.okCount + '</td><td class="mono">' + (m.errorCount + m.blockedCount) + '</td><td class="mono">' + m.errorRate + '%</td><td class="mono">' + m.avgMs + 'ms</td><td class="mono">' + m.p95Ms + 'ms</td><td class="mono">' + m.maxMs + 'ms</td></tr>'
    ).join("") || '<tr><td colspan="8" style="color:var(--muted);padding:10px;">' + (LANG === "zh" ? "暂无调用耗时统计。" : "No tool metrics yet.") + '</td></tr>';
  } catch {}
}

function renderToolGroups(s) {
  const box = document.getElementById("toolGroupsList");
  const catalog = s.toolGroupsCatalog || {};
  const names = Object.keys(catalog);
  const active = Array.isArray(s.policy?.enabledToolGroups) && s.policy.enabledToolGroups.length ? s.policy.enabledToolGroups : names;
  box.innerHTML = names.map((g) => {
    const cnt = (catalog[g] || []).length;
    const checked = active.includes(g) ? "checked" : "";
    return '<label style="display:flex;align-items:center;gap:5px;background:var(--panel-2);border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12px;cursor:pointer;"><input type="checkbox" data-action="toggle-tool-group" data-val="' + encodeURIComponent(g) + '" ' + checked + '> <span class="mono">' + esc(g) + '</span> <span style="color:var(--muted);">(' + cnt + ')</span></label>';
  }).join("") || '<div class="row-desc">All tools active.</div>';
}

function renderClientsLocks(s) {
  const box = document.getElementById("clientsLocksList");
  const clients = s.clientsState?.clients || [];
  const locks = s.clientsState?.activeLocks || {};
  const lockKeys = Object.keys(locks);
  let html = "";
  if (clients.length) {
    html += clients.map((c) => {
      const tags = [
        c.readOnlyMode ? "RO" : "",
        c.disableShell ? "NoShell" : "",
        c.securityProfile ? c.securityProfile : "",
        c.pauseWrites ? "423" : "",
        c.enabledToolGroups ? ("groups:" + c.enabledToolGroups.join(",")) : "all-tools"
      ].filter(Boolean).join(" · ");
      return '<div class="row" style="padding:6px 0;"><div><div class="row-label mono" style="font-size:12px;">' + esc(c.id) + '</div><div class="row-desc">' + esc(tags) + '</div></div></div>';
    }).join("");
  } else {
    html += '<div class="row-desc">' + (LANG === "zh" ? "当前为单端 SecretPath / OAuth2 模式（未配置多端 clientPaths）。" : "Single-client SecretPath / OAuth2 mode (no clientPaths configured).") + '</div>';
  }
  if (lockKeys.length) {
    html += '<div class="sub-head" style="margin-top:10px;">Active Resource Locks</div>' + lockKeys.map((slot) => {
      const lk = locks[slot];
      return '<div class="row" style="padding:6px 0;"><div><div class="row-label mono" style="font-size:12px;">🔒 ' + esc(slot) + ' → ' + esc(lk.owner) + '</div><div class="row-desc">' + esc(lk.tool) + ' · ' + (lk.inFlight ? "running" : (lk.remainingSec + "s grace")) + '</div></div><button type="button" class="danger sm" data-action="release-lock" data-val="' + encodeURIComponent(slot) + '">Release</button></div>';
    }).join("");
  } else {
    html += '<div class="row-desc" style="margin-top:6px;">' + (LANG === "zh" ? "当前无活跃桌面 / 浏览器资源锁。" : "No active desktop/browser locks.") + '</div>';
  }
  box.innerHTML = html;
}

async function refreshCheckpoints() {
  try {
    const res = await apiGet("/api/checkpoints?limit=12");
    const box = document.getElementById("cpList");
    const list = res.checkpoints || [];
    if (!list.length) {
      box.innerHTML = '<div class="row-desc">' + (LANG === "zh" ? "暂无改码回滚点记录。" : "No checkpoints recorded yet.") + '</div>';
      return;
    }
    box.innerHTML = list.map((cp) =>
      '<div class="row" style="padding:6px 0;"><div><div class="row-label mono" style="font-size:12px;">' + esc(cp.id) + '</div><div class="row-desc">' + esc(cp.tool) + ' · ' + (cp.files?.length || 0) + ' file(s) · ' + esc((cp.ts || "").replace("T"," ").slice(0,19)) + '</div></div><button type="button" class="danger sm" data-action="restore-cp" data-val="' + encodeURIComponent(cp.id) + '">Restore</button></div>'
    ).join("");
  } catch {}
}

let LAST_SCANNED_MCP = [];

async function refreshMcpHub() {
  try {
    const res = await apiGet("/api/mcp-hub");
    const box = document.getElementById("mcpHubList");
    const list = res.servers || [];
    if (!list.length) {
      box.innerHTML = '<div class="row-desc">' + (LANG === "zh" ? "config.json 尚未配置 externalMcpServers。点击右上角「扫描本机 IDE」或上方预设一键添加。" : "No externalMcpServers configured in config.json. Click Scan to discover local IDE MCPs.") + '</div>';
      return;
    }
    box.innerHTML = list.map((srv) =>
      '<div class="row" style="padding:6px 0;gap:6px;">' +
      '<div style="min-width:0;flex:1;"><div class="row-label">' + esc(srv.id) + ' <span class="tag ' + (srv.connected ? "ok" : (srv.enabled ? "off" : "warn")) + '">' + (srv.connected ? ("connected · " + srv.toolCount) : (srv.enabled ? srv.mode : "disabled")) + '</span></div>' +
      '<div class="row-desc mono" style="font-size:11px;overflow:hidden;text-overflow:ellipsis;">' + esc(srv.command + " " + (srv.args || []).join(" ")) + '</div></div>' +
      '<div style="display:flex;gap:4px;flex-shrink:0;">' +
      '<button type="button" class="sm" data-action="mcp-toggle" data-val="' + encodeURIComponent(srv.id) + '">' + (srv.enabled ? "Off" : "On") + '</button>' +
      '<button type="button" class="sm" data-action="mcp-mode" data-val="' + encodeURIComponent(srv.id) + '">' + (srv.mode === "direct" ? "→catalog" : "→direct") + '</button>' +
      '<button type="button" class="sm" data-action="mcp-reconnect" data-val="' + encodeURIComponent(srv.id) + '">↻</button>' +
      '<button type="button" class="danger sm" data-action="mcp-remove" data-val="' + encodeURIComponent(srv.id) + '">×</button>' +
      '</div></div>'
    ).join("");
  } catch {}
}

function renderAuditRows(entries, compact = false) {
  return (entries || []).map((e) => {
    const statusTag = e.blockedBy ? '<span class="tag warn">BLOCKED</span>' : (e.ok === false ? '<span class="tag err">ERR</span>' : '<span class="tag ok">OK</span>');
    const redTag = e.redactedCount > 0 ? ' <span class="tag warn">🔒 ' + e.redactedCount + '</span>' : "";
    const detail = typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail || "");
    const detailHtml = compact
      ? '<td class="mono detail-cell" title="' + esc(detail.slice(0, 300)) + '">' + esc(detail.slice(0, 120)) + '</td>'
      : '<td class="mono" style="word-break:break-all;max-width:460px;">' + esc(detail.slice(0, 220)) + '</td>';
    return '<tr><td class="mono" style="white-space:nowrap;color:var(--muted);">' + esc((e.ts || "").replace("T"," ").slice(0,19)) + '</td><td class="mono" style="white-space:nowrap;">' + esc(e.tool) + '</td><td style="white-space:nowrap;">' + statusTag + redTag + '</td><td class="mono" style="white-space:nowrap;text-align:right;">' + (e.durationMs != null ? e.durationMs + "ms" : "-") + '</td>' + detailHtml + '</tr>';
  }).join("") || '<tr><td colspan="5" style="color:var(--muted);padding:14px;">' + (LANG === "zh" ? "暂无调用记录。" : "No audit records yet.") + '</td></tr>';
}

async function refreshOverview() {
  const s = STATE;
  if (!s) return;
  const ov = await apiGet("/api/overview");
  const rt = ov.runtime || {};
  const cs = ov.callStats || {};
  const isOAuth = s.policy.authMode === "oauth2";
  const activeTokens = s.oauth?.activeTokens || [];
  const inflight = rt.activeConnections || [];
  const enabledAgents = (s.agents || []).filter((a) => a.enabled).length;

  document.getElementById("heroBadge").textContent = (LANG === "zh" ? "在线 · " : "Online · ") + (isOAuth ? "OAuth 2.1 + PIN" : "SecretPath") + " · :" + s.mcpPort;

  document.getElementById("kpiUptimeVal").textContent = formatUptime(rt.uptimeSec || 0);
  document.getElementById("kpiMemSub").textContent = (LANG === "zh" ? "内存 " : "RSS ") + (rt.memoryMb || 0) + " MB · " + (rt.nodeVersion || "-");

  document.getElementById("kpiConnVal").textContent = inflight.length + (LANG === "zh" ? " 进行中" : " active");
  document.getElementById("kpiConnSub").textContent = (LANG === "zh" ? "已授权设备: " : "Authorized: ") + activeTokens.length + " · " + (LANG === "zh" ? "本机总请求: " : "HTTP: ") + (rt.totalHttpCalls || 0);

  const totalCalls = cs.total || 0;
  const okRate = totalCalls > 0 ? Math.round(((cs.ok || 0) / totalCalls) * 100) : 100;
  document.getElementById("kpiCallsVal").textContent = String(totalCalls);
  document.getElementById("kpiCallsSub").textContent = (LANG === "zh" ? "成功率 " : "Success ") + okRate + "% · " + (LANG === "zh" ? "异常 " : "Err ") + ((cs.err || 0) + (cs.blocked || 0)) + (rt.totalAuthFailures ? (" · 拦截 " + rt.totalAuthFailures) : "");

  document.getElementById("kpiRespVal").textContent = (cs.avgDurationMs || 0) + " ms";
  document.getElementById("kpiRespSub").textContent = (isOAuth ? "OAuth 2.1 + PIN" : "SecretPath") + " · Agent " + enabledAgents + "/" + (s.agents || []).length;

  const badge = (on, txtOn, txtOff, clsOn = "ok", clsOff = "off") => '<span class="tag ' + (on ? clsOn : clsOff) + '">' + esc(on ? txtOn : txtOff) + '</span>';
  const sysRows = [
    [LANG === "zh" ? "系统环境" : "Platform", s.platform + " (" + s.arch + ") · " + (rt.nodeVersion || "")],
    [LANG === "zh" ? "本地端口" : "Local Ports", "MCP :" + s.mcpPort + " · Admin :" + s.adminPort],
    [LANG === "zh" ? "公网端点" : "Public Endpoint", isOAuth ? s.endpoints.oauthUrl : s.endpoints.legacyMasked],
    [LANG === "zh" ? "穿透 / 鉴权" : "Tunnel / Auth", (s.tunnelMode || "none") + " · " + (isOAuth ? "OAuth 2.1 + PIN" : "SecretPath")],
    [LANG === "zh" ? "工作区范围" : "Workspace", s.policy.allowAllPaths ? (LANG === "zh" ? "全盘 (allowAllPaths)" : "All Paths") : ((s.policy.allowedRoots || []).join(", ") || "-")],
    [LANG === "zh" ? "安全防线" : "Security Guards",
      '<div class="kv-badges">' +
      '<span class="tag note">' + esc(s.policy.securityProfile || "power") + '</span>' +
      (s.policy.pauseWrites ? '<span class="tag err">423 LOCKED</span>' : '') +
      badge(s.policy.readOnlyMode, LANG === "zh" ? "只读" : "ReadOnly", LANG === "zh" ? "可读写" : "R/W", "warn", "ok") +
      badge(s.policy.disableShell, LANG === "zh" ? "禁Shell" : "NoShell", "Shell", "warn", "ok") +
      badge(s.policy.secretShield, "SecretShield", "Shield OFF", "ok", "warn") +
      badge(s.policy.sensitivePathGuard, LANG === "zh" ? "红线保护" : "PathGuard", "Guard OFF", "ok", "warn") +
      '</div>'
    ]
  ];
  document.getElementById("ovSysBody").innerHTML = sysRows.map(([k, v], i) =>
    '<tr><td class="kv-k">' + esc(k) + '</td><td class="kv-v ' + (i < 4 ? "mono" : "") + '" style="font-size:12px;">' + (i === 5 ? v : esc(v)) + '</td></tr>'
  ).join("");

  const infEl = document.getElementById("ovInflightList");
  if (!inflight.length) {
    infEl.innerHTML = '<div class="conn-item"><span class="row-desc">' + (LANG === "zh" ? "当前待命 · 暂无正在执行的远程请求" : "Idle · No in-flight MCP requests") + '</span><span class="tag ok">IDLE</span></div>';
  } else {
    infEl.innerHTML = inflight.map((c) => {
      const note = c.userNote ? '<span class="tag note">👤 ' + esc(c.userNote) + '</span> ' : "";
      return '<div class="conn-item"><div><div class="row-label">' + note + '<span class="mono">' + esc(c.toolName || c.method) + '</span></div><div class="row-desc mono">' + esc(c.principal) + ' · ' + esc(c.ip) + '</div></div><span class="tag warn">LIVE</span></div>';
    }).join("");
  }

  const cliEl = document.getElementById("ovClientsList");
  const recentClients = rt.recentClients || [];
  if (recentClients.length) {
    cliEl.innerHTML = recentClients.map((c) => {
      const note = c.userNote ? '<span class="tag note">👤 ' + esc(c.userNote) + '</span> ' : "";
      return '<div class="conn-item"><div><div class="row-label">' + note + '<span>' + esc(c.principal) + '</span></div><div class="row-desc mono">' + esc(c.ip) + ' · ' + (LANG === "zh" ? "最近: " : "last: ") + esc(c.lastTool || "-") + ' · ' + esc((c.lastSeenAt || "").replace("T", " ").slice(0, 19)) + '</div></div><span class="tag ok">' + c.callCount + ' calls</span></div>';
    }).join("");
  } else if (activeTokens.length) {
    cliEl.innerHTML = activeTokens.map((t) => {
      const note = t.userNote ? '<span class="tag note">👤 ' + esc(t.userNote) + '</span> ' : '<span class="tag off">' + (LANG === "zh" ? "未备注" : "No note") + '</span> ';
      return '<div class="conn-item"><div><div class="row-label">' + note + '<span>' + esc(t.client_name) + '</span></div><div class="row-desc mono">' + esc(t.id) + ' · last: ' + esc(t.lastUsedAt || "never") + '</div></div><span class="tag ok">TOKEN</span></div>';
    }).join("");
  } else {
    cliEl.innerHTML = '<div class="row-desc">' + (LANG === "zh" ? "暂无近期客户端连接记录。" : "No recent client activity yet.") + '</div>';
  }

  const topTools = cs.topTools || [];
  document.getElementById("ovTopToolsSummary").textContent = (LANG === "zh" ? "总计 " : "Total ") + totalCalls + (LANG === "zh" ? " 次调用" : " calls");
  const topEl = document.getElementById("ovTopToolsList");
  if (!topTools.length) {
    topEl.innerHTML = '<div class="row-desc">' + (LANG === "zh" ? "暂无工具调用统计。" : "No tool call statistics yet.") + '</div>';
  } else {
    const maxCnt = Math.max(1, topTools[0].count || 1);
    topEl.innerHTML = topTools.map((t) => {
      const pct = Math.max(6, Math.round((t.count / maxCnt) * 100));
      const errBadge = t.errCount > 0 ? ' <span class="tag err">' + t.errCount + ' err</span>' : "";
      return '<div class="bar-row"><div class="mono" style="font-weight:600;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + esc(t.tool) + '">' + esc(t.tool) + '</div><div class="bar-track"><div class="bar-fill" style="width:' + pct + '%;"></div></div><div class="mono" style="color:var(--muted);white-space:nowrap;text-align:right;">' + t.count + 'x · ' + t.avgMs + 'ms' + errBadge + '</div></div>';
    }).join("");
  }

  document.getElementById("ovRecentCallsBody").innerHTML = renderAuditRows(ov.recentCalls || [], true);
}

async function refreshAudit() {
  const tool = document.getElementById("auditFilter").value.trim();
  const onlyErrors = document.getElementById("auditOnlyErr").checked ? "1" : "0";
  const res = await apiGet("/api/audit?limit=80&tool=" + encodeURIComponent(tool) + "&onlyErrors=" + onlyErrors);
  document.getElementById("auditBody").innerHTML = renderAuditRows(res.entries || []);
}

async function savePolicy(patch) {
  const r = await apiPost("/api/policy", patch);
  if (r && r.ok === false) {
    toast(r.error || "Policy rejected");
    return;
  }
  const rr = Array.isArray(r?.restartRequired) && r.restartRequired.length ? (" (Restart required: " + r.restartRequired.join(", ") + ")") : "";
  toast("Saved" + rr);
  await refreshAll();
}
async function toggleAgent(id, enabled) {
  await apiPost("/api/agent-toggle", { id, enabled });
  toast(id + ": " + (enabled ? "enabled" : "disabled"));
  await refreshAll();
}
async function revokeOne(id) {
  await apiPost("/api/oauth/revoke", { id });
  toast("Token revoked");
  await refreshAll();
}
async function removeRoot(rootPath) {
  const next = (STATE?.policy?.allowedRoots || []).filter((r) => r !== rootPath);
  await savePolicy({ allowedRoots: next });
}

document.getElementById("secProfileSel").onchange = (e) => savePolicy({ securityProfile: e.target.value });
document.getElementById("swPauseWrites").onchange = (e) => savePolicy({ pauseWrites: e.target.checked });
document.getElementById("swReadOnly").onchange = (e) => savePolicy({ readOnlyMode: e.target.checked });
document.getElementById("swDisableShell").onchange = (e) => savePolicy({ disableShell: e.target.checked });
document.getElementById("swSecretShield").onchange = (e) => savePolicy({ secretShield: e.target.checked });
document.getElementById("swSensitiveGuard").onchange = (e) => savePolicy({ sensitivePathGuard: e.target.checked });
document.getElementById("authModeSel").onchange = (e) => savePolicy({ authMode: e.target.value });
document.getElementById("tunnelModeSel").onchange = (e) => savePolicy({ tunnelMode: e.target.value });
document.getElementById("swAllowAll").onchange = (e) => savePolicy({ allowAllPaths: e.target.checked });

document.getElementById("addRootBtn").onclick = async () => {
  const val = document.getElementById("newRootInput").value.trim();
  if (!val) return;
  const cur = STATE?.policy?.allowedRoots || [];
  if (!cur.includes(val)) await savePolicy({ allowedRoots: [...cur, val] });
  document.getElementById("newRootInput").value = "";
};
let MODAL_CUR_DIR = "";
let MODAL_PARENT_DIR = "";

async function addAllowedRoot(dirPath) {
  const clean = String(dirPath || "").trim();
  if (!clean) return;
  const cur = STATE?.policy?.allowedRoots || [];
  if (!cur.includes(clean)) await savePolicy({ allowedRoots: [...cur, clean] });
  else toast(LANG === "zh" ? "该目录已在白名单中" : "Already in allowedRoots");
}

async function loadFolderDir(dir = "") {
  const listEl = document.getElementById("folderDirList");
  listEl.innerHTML = '<div class="row-desc" style="padding:10px;">Loading...</div>';
  const res = await apiGet("/api/fs-dirs?dir=" + encodeURIComponent(dir));
  if (!res.ok) {
    toast(res.error || "Failed to read directory");
    if (dir) return loadFolderDir("");
    return;
  }
  MODAL_CUR_DIR = res.current || "";
  MODAL_PARENT_DIR = res.parent || "";
  document.getElementById("folderCurPath").textContent = MODAL_CUR_DIR || (LANG === "zh" ? "此电脑（选择磁盘）" : "Drives");
  document.getElementById("folderUpBtn").disabled = !MODAL_CUR_DIR;
  document.getElementById("folderSelectBtn").disabled = !MODAL_CUR_DIR;
  document.getElementById("folderModalTitle").textContent = LANG === "zh" ? "选择工作区目录" : "Select Workspace Folder";
  document.getElementById("folderUpBtn").textContent = LANG === "zh" ? "↑ 上级" : "↑ Up";
  document.getElementById("folderCancelBtn").textContent = LANG === "zh" ? "取消" : "Cancel";
  document.getElementById("folderSelectBtn").textContent = LANG === "zh" ? "选择当前目录" : "Select This Folder";

  const entries = res.entries || res.dirs || [];
  if (!entries.length) {
    listEl.innerHTML = '<div class="row-desc" style="padding:10px;">' + (LANG === "zh" ? "该目录下没有子文件夹" : "No subdirectories") + '</div>';
    return;
  }
  listEl.innerHTML = entries.map((e) =>
    '<div class="dir-row" data-dir="' + encodeURIComponent(e.path) + '">' +
      '<div class="dir-name"><span>📁</span><span class="mono">' + esc(e.name) + '</span></div>' +
      '<button type="button" class="sm" data-pick-dir="' + encodeURIComponent(e.path) + '">' + (LANG === "zh" ? "选定" : "Select") + '</button>' +
    '</div>'
  ).join("");
}

function closeFolderModal() {
  document.getElementById("folderModal").classList.remove("open");
}

document.getElementById("pickFolderBtn").onclick = () => {
  document.getElementById("folderModal").classList.add("open");
  const initial = document.getElementById("newRootInput").value.trim();
  loadFolderDir(initial);
};
document.getElementById("folderCloseBtn").onclick = closeFolderModal;
document.getElementById("folderCancelBtn").onclick = closeFolderModal;
document.getElementById("folderModal").onclick = (e) => {
  if (e.target?.id === "folderModal") closeFolderModal();
};
document.getElementById("folderUpBtn").onclick = () => {
  if (MODAL_CUR_DIR) loadFolderDir(MODAL_PARENT_DIR);
};
document.getElementById("folderSelectBtn").onclick = async () => {
  if (!MODAL_CUR_DIR) return;
  closeFolderModal();
  await addAllowedRoot(MODAL_CUR_DIR);
};
document.getElementById("folderDirList").onclick = async (e) => {
  const pickBtn = e.target?.closest?.("[data-pick-dir]");
  if (pickBtn) {
    e.stopPropagation();
    const p = decodeURIComponent(pickBtn.getAttribute("data-pick-dir") || "");
    closeFolderModal();
    await addAllowedRoot(p);
    return;
  }
  const row = e.target?.closest?.("[data-dir]");
  if (row) {
    loadFolderDir(decodeURIComponent(row.getAttribute("data-dir") || ""));
  }
};
document.getElementById("rotateSecretBtn").onclick = async () => {
  if (!confirm(LANG === "zh" ? "立即生成新 SecretPath？旧链接会立刻失效，需在 Gemini 关联应用中更新为新链接。" : "Rotate SecretPath now? Your old URL will stop working immediately.")) return;
  const r = await apiPost("/api/secret-path/rotate");
  if (r.ok) {
    toast(LANG === "zh" ? "已换新锁！请点击「复制完整链接」更新客户端" : "SecretPath rotated! Copy the new URL.");
    await refreshAll();
  }
};
document.getElementById("switchToOauthBtn").onclick = () => savePolicy({ authMode: "oauth2" });
document.getElementById("rotatePinBtn").onclick = async () => {
  const note = document.getElementById("pinNoteInput").value.trim();
  await apiPost("/api/oauth/rotate-pin", { note });
  toast(LANG === "zh" ? "已生成新 PIN" : "PIN rotated");
  await refreshAll();
};
document.getElementById("savePinNoteBtn").onclick = async () => {
  const note = document.getElementById("pinNoteInput").value.trim();
  const r = await apiPost("/api/oauth/pin-note", { note });
  if (r.ok) {
    toast(LANG === "zh" ? "已保存用户备注" : "User note saved");
    await refreshAll();
  }
};
document.getElementById("revokeAllBtn").onclick = async () => {
  if (!confirm("Revoke ALL OAuth 2.1 tokens immediately?")) return;
  const r = await apiPost("/api/oauth/revoke-all");
  toast("Revoked " + r.revokedTokens + " token(s) & rotated PIN");
  await refreshAll();
};
document.getElementById("refreshCpBtn").onclick = () => refreshCheckpoints();
document.getElementById("refreshMetricsBtn").onclick = () => refreshMetrics();
document.getElementById("scanMcpBtn").onclick = async () => {
  const r = await apiPost("/api/mcp-hub/scan");
  const found = r.discovered || [];
  LAST_SCANNED_MCP = found;
  const box = document.getElementById("mcpHubList");
  if (!found.length) { toast("No IDE MCP configs found"); return; }
  box.innerHTML = '<div class="row-desc" style="margin-bottom:6px;">Discovered ' + found.length + ' local IDE MCP server(s):</div>' + found.map((d) =>
    '<div class="row" style="padding:5px 0;gap:6px;"><div style="min-width:0;flex:1;"><div class="row-label">' + esc(d.id) + ' <span class="tag off">' + esc(d.source) + '</span></div><div class="row-desc mono" style="font-size:11px;overflow:hidden;text-overflow:ellipsis;">' + esc(d.command + " " + (d.args || []).join(" ")) + '</div></div><button type="button" class="primary sm" data-action="mcp-import" data-val="' + encodeURIComponent(d.id) + '">Import</button></div>'
  ).join("");
  toast("Found " + found.length + " MCP server(s)");
};
document.getElementById("resetToolGroupsBtn").onclick = () => savePolicy({ enabledToolGroups: [] });
document.getElementById("releaseAllLocksBtn").onclick = async () => {
  const r = await apiPost("/api/locks/release", {});
  toast("Released " + (r.released || 0) + " lock(s)");
  await refreshAll();
};
document.getElementById("refreshBtn").onclick = () => refreshAll();
document.getElementById("langBtn").onclick = () => { LANG = LANG === "zh" ? "en" : "zh"; applyI18n(); refreshAll(); };
document.getElementById("themeBtn").onclick = () => applyTheme(!document.body.classList.contains("dark"));
document.getElementById("menuBtn").onclick = () => {
  document.getElementById("sidebar").classList.toggle("open");
  document.getElementById("backdrop").classList.toggle("open");
};
document.getElementById("backdrop").onclick = () => {
  document.getElementById("sidebar").classList.remove("open");
  document.getElementById("backdrop").classList.remove("open");
};
document.querySelectorAll("#sideNav .nav-item").forEach((btn) => {
  btn.addEventListener("click", () => switchSection(btn.getAttribute("data-sec")));
});
document.querySelectorAll("[data-jump]").forEach((btn) => {
  btn.addEventListener("click", () => switchSection(btn.getAttribute("data-jump")));
});
document.getElementById("auditFilter").oninput = () => refreshAudit();
document.getElementById("auditOnlyErr").onchange = () => refreshAudit();

document.addEventListener("click", async (e) => {
  const btn = e.target?.closest?.("[data-action]");
  if (!btn) return;
  const action = btn.getAttribute("data-action");
  const val = decodeURIComponent(btn.getAttribute("data-val") || "");
  if (action === "remove-root") removeRoot(val);
  else if (action === "revoke-token") revokeOne(val);
  else if (action === "edit-token-note") {
    const row = document.getElementById("edit-" + val);
    if (row) {
      row.classList.toggle("open");
      const inp = row.querySelector("input");
      if (row.classList.contains("open") && inp) inp.focus();
    }
  } else if (action === "cancel-token-note") {
    const row = document.getElementById("edit-" + val);
    if (row) row.classList.remove("open");
  } else if (action === "save-token-note") {
    const row = document.getElementById("edit-" + val);
    const inp = row?.querySelector("input");
    const note = inp ? inp.value.trim() : "";
    const r = await apiPost("/api/oauth/token-note", { id: val, note });
    if (r.ok) {
      toast(LANG === "zh" ? "已更新设备备注" : "Device note updated");
      await refreshAll();
    }
  } else if (action === "restore-cp") {
    if (!confirm("Restore checkpoint " + val + "?")) return;
    const r = await apiPost("/api/checkpoints/restore", { id: val });
    toast(r.ok ? ("Restored " + r.restoredCount + " file(s)") : (r.error || "Restore failed"));
    await refreshAll();
  } else if (action === "release-lock") {
    await apiPost("/api/locks/release", { slot: val });
    toast("Lock released: " + val);
    await refreshAll();
  } else if (action === "mcp-import") {
    const item = LAST_SCANNED_MCP.find((x) => x.id === val);
    if (!item) return;
    const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
    cur[item.id] = { command: item.command, args: item.args || [], ...(item.cwd ? { cwd: item.cwd } : {}), mode: "catalog", enabled: true };
    await savePolicy({ externalMcpServers: cur });
  } else if (action === "mcp-toggle") {
    const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
    if (!cur[val]) return;
    cur[val] = { ...cur[val], enabled: cur[val].enabled === false };
    await savePolicy({ externalMcpServers: cur });
  } else if (action === "mcp-mode") {
    const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
    if (!cur[val]) return;
    cur[val] = { ...cur[val], mode: cur[val].mode === "direct" ? "catalog" : "direct" };
    await savePolicy({ externalMcpServers: cur });
  } else if (action === "mcp-reconnect") {
    const r = await apiPost("/api/mcp-hub/reconnect", { server: val });
    toast(r.ok ? ("Reconnected " + val) : (r.error || "Reconnect failed"));
    await refreshAll();
  } else if (action === "mcp-remove") {
    const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
    delete cur[val];
    await savePolicy({ externalMcpServers: cur });
  } else if (action === "mcp-preset") {
    const PRESETS = {
      "ast-grep": { command: "uvx", args: ["--from", "git+https://github.com/ast-grep/ast-grep-mcp", "ast-grep-server"], mode: "catalog", enabled: true },
      "serena": { command: "uvx", args: ["--from", "git+https://github.com/oraios/serena", "serena-mcp-server"], mode: "catalog", enabled: true },
      "context7": { command: "npx", args: ["-y", "@upstash/context7-mcp"], mode: "catalog", enabled: true }
    };
    const tpl = PRESETS[val];
    if (!tpl) return;
    const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
    cur[val] = tpl;
    await savePolicy({ externalMcpServers: cur });
  }
});
document.addEventListener("change", (e) => {
  const inp = e.target?.closest?.('input[data-action="toggle-agent"]');
  if (inp) {
    toggleAgent(decodeURIComponent(inp.getAttribute("data-val") || ""), Boolean(inp.checked));
    return;
  }
  const tg = e.target?.closest?.('input[data-action="toggle-tool-group"]');
  if (tg) {
    const checked = [...document.querySelectorAll('input[data-action="toggle-tool-group"]:checked')].map((el) => decodeURIComponent(el.getAttribute("data-val") || ""));
    const allNames = Object.keys(STATE?.toolGroupsCatalog || {});
    savePolicy({ enabledToolGroups: checked.length >= allNames.length ? [] : checked });
  }
});

applyI18n();
switchSection("overview");
refreshAll();
setInterval(() => {
  if (ACTIVE_SEC === "overview") refreshOverview().catch(() => {});
  else if (ACTIVE_SEC === "audit") refreshAudit().catch(() => {});
}, 3000);
</script>
</body>
</html>`;
}

export function startAdminConsole({
  port,
  mcpPort,
  version,
  dataDir,
  getConfig,
  updateConfig,
  rotateSecretPath,
  getOAuthStatus,
  rotatePin,
  setPinNote = () => "",
  revokeAllTokens,
  revokeToken,
  updateTokenNote = () => ({ ok: false }),
  getAgents,
  setAgentEnabled,
  readAuditRecent,
  getRuntimeOverview,
  getMetrics = () => ({ totalEvents: 0, tools: [] }),
  validatePolicyPatch = () => ({ ok: true, errors: [], restartRequired: [] }),
  getCheckpoints = () => [],
  restoreCheckpoint = () => ({ ok: false }),
  getMcpHubStatus = () => [],
  scanMcpHub = () => [],
  reconnectMcpHub = async () => ({ ok: false }),
  toolGroupsCatalog = {},
  getClientsState = () => ({ clients: [], activeLocks: {} }),
  releaseLock = () => ({ released: 0 }),
  tunnelModeOverride = "",
  maskSecretPath
}) {
  const csrfToken = crypto.randomBytes(24).toString("hex");
  const urlFile = path.join(dataDir, "current-public-url.txt");

  function resolveEffectiveTunnelMode(cfg) {
    const ov = String(tunnelModeOverride || process.env.GEMINI_HUB_TUNNEL_MODE_OVERRIDE || "").trim().toLowerCase();
    if (ov) return ov;
    return String(cfg.tunnelMode || "").trim().toLowerCase() || (fs.existsSync(path.join(dataDir, "tunnel-config.yml")) ? "cloudflare-named" : "cloudflare-quick");
  }

  function computeEndpoints(cfg) {
    let baseOrigin = `http://127.0.0.1:${mcpPort}`;
    const tunnelDisabled = resolveEffectiveTunnelMode(cfg) === "none";
    if (!tunnelDisabled) {
      if (cfg.publicDomain) {
        baseOrigin = `https://${cfg.publicDomain}`;
      } else if (fs.existsSync(urlFile)) {
        try {
          const raw = fs.readFileSync(urlFile, "utf8").trim();
          if (raw) baseOrigin = new URL(raw).origin;
        } catch {}
      }
    }
    return {
      oauthUrl: `${baseOrigin}/mcp`,
      legacyMasked: `${baseOrigin}${maskSecretPath(cfg.secretPath)}`,
      legacyFull: `${baseOrigin}${cfg.secretPath || ""}`
    };
  }

  const server = http.createServer(async (req, res) => {
    // Hard loopback + anti-proxy boundary
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      writeJson(res, 403, { error: "Admin console accepts loopback connections only." });
      return;
    }
    for (const h of PROXY_HEADERS) {
      if (req.headers[h]) {
        writeJson(res, 403, { error: `Proxy header "${h}" rejected on local Admin Console.` });
        return;
      }
    }
    const effectivePort = server.address()?.port || port;
    if (!isLoopbackHost(req.headers.host, effectivePort)) {
      writeJson(res, 403, { error: "Invalid Host header for local Admin Console." });
      return;
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);

    if (url.pathname === "/" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'"
      });
      res.end(renderConsoleHtml(csrfToken));
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/icon.png" || url.pathname === "/favicon.ico")) {
      const isIco = url.pathname === "/favicon.ico";
      const filePath = path.resolve(dataDir, "..", "assets", isIco ? "favicon.ico" : "app-icon.png");
      if (fs.existsSync(filePath)) {
        const buf = fs.readFileSync(filePath);
        res.writeHead(200, {
          "Content-Type": isIco ? "image/x-icon" : "image/png",
          "Content-Length": String(buf.length),
          "Cache-Control": "public, max-age=86400"
        });
        res.end(req.method === "HEAD" ? undefined : buf);
        return;
      }
    }

    // All /api/* endpoints require CSRF header + same-origin check
    const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      writeJson(res, 403, { error: "Cross-site request blocked." });
      return;
    }
    if (!safeEq(req.headers["x-csrf-token"], csrfToken)) {
      writeJson(res, 403, { error: "Invalid CSRF token." });
      return;
    }

    try {
      if (url.pathname === "/api/state" && req.method === "GET") {
        const cfg = getConfig();
        writeJson(res, 200, {
          version,
          platform: process.platform,
          arch: process.arch,
          mcpPort,
          adminPort: port,
          dataDir,
          tunnelMode: resolveEffectiveTunnelMode(cfg),
          endpoints: computeEndpoints(cfg),
          oauth: getOAuthStatus(),
          policy: {
            readOnlyMode: Boolean(cfg.readOnlyMode),
            disableShell: Boolean(cfg.disableShell),
            securityProfile: ["power", "standard", "readonly"].includes(String(cfg.securityProfile || "").toLowerCase())
              ? String(cfg.securityProfile).toLowerCase()
              : "power",
            pauseWrites: Boolean(cfg.pauseWrites),
            secretShield: cfg.secretShield !== false,
            sensitivePathGuard: cfg.sensitivePathGuard !== false,
            authMode: String(cfg.authMode || "").trim().toLowerCase() === "oauth2" ? "oauth2" : "legacy",
            allowAllPaths: Boolean(cfg.allowAllPaths),
            allowedRoots: Array.isArray(cfg.allowedRoots) ? cfg.allowedRoots : [],
            enabledToolGroups: Array.isArray(cfg.enabledToolGroups) ? cfg.enabledToolGroups : [],
            externalMcpServers: (cfg.externalMcpServers && typeof cfg.externalMcpServers === "object") ? cfg.externalMcpServers : {}
          },
          toolGroupsCatalog,
          clientsState: getClientsState(),
          agents: getAgents()
        });
        return;
      }

      if (url.pathname === "/api/overview" && req.method === "GET") {
        const runtime = typeof getRuntimeOverview === "function"
          ? getRuntimeOverview()
          : { startedAt: Date.now(), uptimeSec: 0, memoryMb: 0, nodeVersion: process.version, activeConnections: [], recentClients: [], totalHttpCalls: 0, totalAuthFailures: 0 };
        const entries = readAuditRecent({ limit: 200 });
        let ok = 0;
        let err = 0;
        let blocked = 0;
        let durSum = 0;
        let durCnt = 0;
        const toolMap = new Map();
        for (const e of entries) {
          if (e.blockedBy) blocked += 1;
          else if (e.ok === false) err += 1;
          else ok += 1;
          if (typeof e.durationMs === "number") {
            durSum += e.durationMs;
            durCnt += 1;
          }
          const name = String(e.tool || "unknown");
          const cur = toolMap.get(name) || { tool: name, count: 0, errCount: 0, durSum: 0, durCnt: 0 };
          cur.count += 1;
          if (e.ok === false || e.blockedBy) cur.errCount += 1;
          if (typeof e.durationMs === "number") {
            cur.durSum += e.durationMs;
            cur.durCnt += 1;
          }
          toolMap.set(name, cur);
        }
        const topTools = Array.from(toolMap.values())
          .sort((a, b) => b.count - a.count)
          .slice(0, 6)
          .map((t) => ({
            tool: t.tool,
            count: t.count,
            errCount: t.errCount,
            avgMs: t.durCnt ? Math.round(t.durSum / t.durCnt) : 0
          }));
        writeJson(res, 200, {
          runtime,
          callStats: {
            total: entries.length,
            ok,
            err,
            blocked,
            avgDurationMs: durCnt ? Math.round(durSum / durCnt) : 0,
            topTools
          },
          recentCalls: entries.slice(0, 10)
        });
        return;
      }

      if (url.pathname === "/api/audit" && req.method === "GET") {
        const limit = Number(url.searchParams.get("limit")) || 80;
        const tool = url.searchParams.get("tool") || "";
        const onlyErrors = url.searchParams.get("onlyErrors") === "1";
        writeJson(res, 200, { entries: readAuditRecent({ limit, tool, onlyErrors }) });
        return;
      }

      if (url.pathname === "/api/metrics" && req.method === "GET") {
        writeJson(res, 200, getMetrics());
        return;
      }

      if (url.pathname === "/api/policy" && req.method === "POST") {
        const body = await readJsonBody(req);
        const allowedKeys = ["readOnlyMode", "disableShell", "secretShield", "sensitivePathGuard", "authMode", "allowAllPaths", "allowedRoots", "tunnelMode", "securityProfile", "pauseWrites", "externalMcpServers", "enabledToolGroups", "visionProxyUrl", "allowedOrigins"];
        const patch = {};
        for (const k of allowedKeys) {
          if (Object.prototype.hasOwnProperty.call(body, k)) {
            if (k === "authMode") {
              patch[k] = String(body[k] || "").trim().toLowerCase() === "oauth2" ? "oauth2" : "legacy";
            } else if (k === "securityProfile") {
              const sp = String(body[k] || "power").trim().toLowerCase();
              patch[k] = ["power", "standard", "readonly"].includes(sp) ? sp : "power";
            } else if (k === "pauseWrites") {
              patch[k] = Boolean(body[k]);
            } else {
              patch[k] = body[k];
            }
          }
        }
        const validation = validatePolicyPatch(patch, getConfig());
        if (!validation.ok) {
          writeJson(res, 400, { ok: false, error: validation.errors.join("; "), errors: validation.errors });
          return;
        }
        const updated = updateConfig(patch);
        writeJson(res, 200, { ok: true, policy: patch, version, updatedKeys: Object.keys(patch), restartRequired: validation.restartRequired || [], allowedRoots: updated.allowedRoots });
        return;
      }

      if (url.pathname === "/api/agent-toggle" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body?.id) {
          writeJson(res, 400, { error: "Missing agent id" });
          return;
        }
        setAgentEnabled(String(body.id), Boolean(body.enabled));
        writeJson(res, 200, { ok: true, id: body.id, enabled: Boolean(body.enabled) });
        return;
      }

      if (url.pathname === "/api/secret-path/rotate" && req.method === "POST") {
        if (typeof rotateSecretPath !== "function") {
          writeJson(res, 501, { error: "rotateSecretPath not configured" });
          return;
        }
        const rotated = rotateSecretPath();
        writeJson(res, 200, { ok: true, masked: rotated.masked });
        return;
      }

      if (url.pathname === "/api/oauth/rotate-pin" && req.method === "POST") {
        const body = await readJsonBody(req);
        const pin = rotatePin(String(body?.note || ""));
        writeJson(res, 200, { ok: true, pin, pinNote: getOAuthStatus()?.pinNote || "" });
        return;
      }

      if (url.pathname === "/api/oauth/pin-note" && req.method === "POST") {
        const body = await readJsonBody(req);
        const pinNote = typeof setPinNote === "function" ? setPinNote(String(body?.note || "")) : "";
        writeJson(res, 200, { ok: true, pinNote });
        return;
      }

      if (url.pathname === "/api/oauth/token-note" && req.method === "POST") {
        const body = await readJsonBody(req);
        const result = typeof updateTokenNote === "function"
          ? updateTokenNote(String(body?.id || ""), String(body?.note || ""))
          : { ok: false };
        writeJson(res, result.ok ? 200 : 404, result);
        return;
      }

      if (url.pathname === "/api/oauth/revoke-all" && req.method === "POST") {
        const resRevoke = revokeAllTokens();
        writeJson(res, 200, { ok: true, ...resRevoke });
        return;
      }

      if (url.pathname === "/api/oauth/revoke" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ok = revokeToken(String(body?.id || ""));
        writeJson(res, 200, { ok });
        return;
      }

      if (url.pathname === "/api/fs-dirs" && req.method === "GET") {
        const rawDir = String(url.searchParams.get("dir") || "").trim();
        if (!rawDir) {
          if (process.platform === "win32") {
            const drives = [];
            for (let code = 65; code <= 90; code++) {
              const drv = `${String.fromCharCode(code)}:\\`;
              try {
                if (fs.existsSync(drv)) drives.push({ name: drv, path: drv });
              } catch {}
            }
            writeJson(res, 200, { ok: true, current: "", parent: "", entries: drives });
            return;
          }
          const entries = fs.readdirSync("/", { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((d) => ({ name: d.name, path: path.posix.join("/", d.name) }));
          writeJson(res, 200, { ok: true, current: "/", parent: "", entries });
          return;
        }
        try {
          const resolved = path.resolve(rawDir);
          const entries = fs.readdirSync(resolved, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((d) => ({ name: d.name, path: path.join(resolved, d.name) }));
          const parsed = path.parse(resolved);
          const isRoot = resolved === parsed.root;
          const parent = process.platform === "win32" && isRoot ? "" : (isRoot ? "" : path.dirname(resolved));
          writeJson(res, 200, { ok: true, current: resolved, parent, entries });
        } catch (dirErr) {
          writeJson(res, 400, { ok: false, error: dirErr?.message || "Cannot read directory" });
        }
        return;
      }

      if (url.pathname === "/api/pick-folder" && req.method === "POST") {
        const picked = await pickNativeFolder();
        writeJson(res, 200, picked);
        return;
      }

      if (url.pathname === "/api/checkpoints" && req.method === "GET") {
        const limit = Number(url.searchParams.get("limit") || 20);
        writeJson(res, 200, { checkpoints: getCheckpoints(limit) });
        return;
      }

      if (url.pathname === "/api/checkpoints/restore" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body?.id) {
          writeJson(res, 400, { error: "Missing checkpoint id" });
          return;
        }
        try {
          const restored = restoreCheckpoint(String(body.id));
          writeJson(res, 200, restored);
        } catch (cpErr) {
          console.error("[admin-console] Checkpoint restore failed:", cpErr?.message || cpErr);
          writeJson(res, 400, { ok: false, error: "Checkpoint restore failed (invalid id or missing backup)" });
        }
        return;
      }

      if (url.pathname === "/api/mcp-hub" && req.method === "GET") {
        writeJson(res, 200, { servers: getMcpHubStatus() });
        return;
      }

      if (url.pathname === "/api/mcp-hub/scan" && req.method === "POST") {
        writeJson(res, 200, { discovered: scanMcpHub() });
        return;
      }

      if (url.pathname === "/api/mcp-hub/reconnect" && req.method === "POST") {
        const body = await readJsonBody(req);
        try {
          const out = await reconnectMcpHub(body?.server ? String(body.server) : undefined);
          writeJson(res, 200, { ok: true, ...out });
        } catch (err) {
          console.error("[admin-console] MCP Hub reconnect failed:", err?.message || err);
          writeJson(res, 400, { ok: false, error: "MCP Hub reconnect failed" });
        }
        return;
      }

      if (url.pathname === "/api/locks/release" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = releaseLock(body?.slot ? String(body.slot) : "");
        writeJson(res, 200, { ok: true, ...out });
        return;
      }

      writeJson(res, 404, { error: "Not Found" });
    } catch (err) {
      if (err?.message === "Body too large") {
        writeJson(res, 413, { error: "Body too large" });
        return;
      }
      if (err instanceof SyntaxError) {
        writeJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      console.error("[admin-console] Request handler error:", err?.message || err);
      writeJson(res, 500, { error: "Internal server error" });
    }
  });

  server.on("error", (err) => {
    console.error(`[admin-console] Failed to listen on http://127.0.0.1:${port}: ${err?.message || err}`);
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`[admin-console] Local-only Studio UI ready at http://127.0.0.1:${port} (never exposed to tunnel)`);
  });

  return {
    server,
    port,
    csrfToken,
    close: () => {
      try { server.close(); } catch {}
    }
  };
}
