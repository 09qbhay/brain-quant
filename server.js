// ==============================================================================
// REMOTE SYSTEM & AI AGENT CONTROL CENTRE (server.js)
// ==============================================================================
// Integrates:
// 1. Existing WorldQuant BRAIN Agent Controls, Activity, Pipeline & Logs
// 2. WebAuthn Biometric / Passkey Authentication & Step-Up Verification
// 3. System Telemetry & Remote Power Management (WoL, Sleep, Restart, Shutdown)
// 4. Restricted Project Terminal & AI Agent Process Monitor
// 5. Persistent Prompt Library with Version History & One-Tap START AGENT
// 6. Real-Time Remote Permission Approval System (SSE + Cryptographic Binding)
// ==============================================================================

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { AlphaDB } = require('./alpha_db.js');
const { PermissionManager } = require('./permission_manager.js');
const { runShellCommand } = require('./command_runner.js');
const { AuthManager } = require('./auth_webauthn.js');
const { SystemMonitor } = require('./system_monitor.js');
const { PromptLibrary } = require('./prompt_library.js');
const { TerminalManager } = require('./terminal_manager.js');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';

const PID_FILE = path.join(__dirname, 'agent.pid');
const STOP_SIGNAL = path.join(__dirname, 'stop.signal');
const PAUSE_SIGNAL = path.join(__dirname, 'pause.signal');
const STATE_FILE = path.join(__dirname, 'agent_state.json');
const LOG_FILE = path.join(__dirname, 'agent.log');
const PW_FILE = path.join(__dirname, 'dashboard_password.txt');

function getDashboardPassword() {
  if (process.env.DASHBOARD_PASSWORD && process.env.DASHBOARD_PASSWORD.trim()) {
    return process.env.DASHBOARD_PASSWORD.trim();
  }
  if (fs.existsSync(PW_FILE)) {
    return fs.readFileSync(PW_FILE, 'utf8').trim();
  }
  const generated = crypto.randomBytes(12).toString('base64url');
  fs.writeFileSync(PW_FILE, generated + '\n', { encoding: 'utf8', mode: 0o600 });
  return generated;
}

const DASHBOARD_PASSWORD = getDashboardPassword();

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function isAuthorized(req, expectedPassword = DASHBOARD_PASSWORD, authMgr = null) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const pass = idx >= 0 ? decoded.slice(idx + 1) : decoded;
    if (safeCompare(pass, expectedPassword)) return true;
  }
  if (auth.startsWith('Bearer ')) {
    if (safeCompare(auth.slice(7).trim(), expectedPassword)) return true;
  }
  if (authMgr) {
    const cookies = parseCookies(req);
    const tok = req.headers['x-session-token'] || cookies.brain_sess;
    if (tok && authMgr.validateSessionToken(tok)) return true;
  }
  return false;
}

function isPidAlive(pid) {
  if (!pid || Number.isNaN(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

function getLiveStatus() {
  let pid = null;
  let alive = false;
  if (fs.existsSync(PID_FILE)) {
    pid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
    alive = isPidAlive(pid);
  }

  let saved = { state: 'Idle', updatedAt: null, startedAt: null };
  try {
    if (fs.existsSync(STATE_FILE)) {
      saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch (e) {}

  let status = 'Idle';
  if (alive) {
    if (fs.existsSync(PAUSE_SIGNAL) || saved.state === 'Paused') {
      status = fs.existsSync(PAUSE_SIGNAL) && saved.state !== 'Paused' ? 'Pausing' : 'Paused';
    } else {
      status = 'Running';
    }
  } else {
    status = saved.state === 'Finished' ? 'Finished' : 'Idle';
  }

  const db = new AlphaDB();
  const counts = db.getCounts();

  const nowMs = Date.now();
  const oneHourAgoMs = nowMs - 3600 * 1000;
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todayStartMs = startOfToday.getTime();

  let submittedToday = 0;
  let submittedLast1h = 0;
  let createdToday = 0;
  let createdLast1h = 0;

  for (const a of db.data.alphas) {
    const cMs = Date.parse(a.createdAt || '');
    if (!Number.isNaN(cMs)) {
      if (cMs >= todayStartMs) createdToday++;
      if (cMs >= oneHourAgoMs) createdLast1h++;
    }
    if (a.category === 'SUBMITTED') {
      const sMs = Date.parse(a.submission?.date || a.updatedAt || '');
      if (!Number.isNaN(sMs)) {
        if (sMs >= todayStartMs) submittedToday++;
        if (sMs >= oneHourAgoMs) submittedLast1h++;
      }
    }
  }

  const activity = { submittedToday, submittedLast1h, createdToday, createdLast1h };
  const recentSubmitted = db.getByCategory('SUBMITTED')
    .sort((a, b) => String(b.submission?.date || b.updatedAt).localeCompare(String(a.submission?.date || a.updatedAt)))
    .slice(0, 8)
    .map(a => ({
      alphaId: a.alphaId,
      sharpe: a.metrics?.sharpe,
      fitness: a.metrics?.fitness,
      turnover: a.metrics?.turnover,
      expr: a.expr
    }));

  let logs = [];
  try {
    if (fs.existsSync(LOG_FILE)) {
      logs = fs.readFileSync(LOG_FILE, 'utf8').trim().split(/\r?\n/).slice(-25);
    }
  } catch (e) {}

  return {
    status,
    alive,
    pid: alive ? pid : null,
    updatedAt: saved.updatedAt,
    counts,
    activity,
    recentSubmitted,
    logs
  };
}

function spawnAgent() {
  if (fs.existsSync(STOP_SIGNAL)) {
    try { fs.unlinkSync(STOP_SIGNAL); } catch (e) {}
  }
  if (fs.existsSync(PAUSE_SIGNAL)) {
    try { fs.unlinkSync(PAUSE_SIGNAL); } catch (e) {}
  }
  const child = spawn(process.execPath, [path.join(__dirname, 'agent.js'), 'start'], {
    cwd: __dirname,
    detached: true,
    windowsHide: true,
    stdio: 'ignore'
  });
  child.unref();
  return child.pid;
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk.toString('utf8');
      if (raw.length > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const SW_JS = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/#permissions';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      for (const client of clients) {
        if ('focus' in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
`;

const HTML_UI = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <meta name="theme-color" content="#0b1020" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="BRAIN Control" />
  <link rel="manifest" href="/manifest.json" />
  <link rel="icon" type="image/svg+xml" href="/icon.svg" />
  <title>Remote System &amp; AI Agent Control Centre</title>
  <style>
    :root { --bg:#0b1020; --card:#141b33; --text:#eef2ff; --muted:#94a3b8; --green:#10b981; --amber:#f59e0b; --red:#ef4444; --blue:#3b82f6; --purple:#8b5cf6; }
    * { box-sizing:border-box; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    body { margin:0; padding:12px; background:var(--bg); color:var(--text); }
    .wrap { max-width:720px; margin:0 auto; }
    .card { background:var(--card); border-radius:14px; padding:14px; margin-bottom:12px; border:1px solid #222d52; }
    .hdr { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
    h1 { font-size:1.05rem; margin:0; }
    .sec-title { font-size:0.85rem; font-weight:800; letter-spacing:0.04em; color:#93c5fd; text-transform:uppercase; }
    .pill { padding:4px 10px; border-radius:999px; font-weight:700; font-size:0.75rem; text-transform:uppercase; }
    .st-Running { background:#064e3b; color:#6ee7b7; }
    .st-Paused, .st-Pausing { background:#78350f; color:#fcd34d; }
    .st-Idle, .st-Finished { background:#1e293b; color:#cbd5e1; }
    .badge-pending { background:#7f1d1d; color:#fecaca; padding:4px 9px; border-radius:999px; font-size:0.75rem; font-weight:700; text-decoration:none; }
    .badge-clear { background:#064e3b; color:#6ee7b7; padding:4px 9px; border-radius:999px; font-size:0.75rem; font-weight:700; text-decoration:none; }
    .sse-dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:5px; background:#64748b; }
    .sse-live { background:#10b981; box-shadow:0 0 6px #10b981; }
    .btns { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:10px; }
    .btns-4 { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; margin-top:10px; }
    button { border:none; border-radius:10px; padding:11px 12px; font-size:0.88rem; font-weight:700; color:#fff; cursor:pointer; }
    button:disabled { opacity:0.45; cursor:not-allowed; }
    button:active:not(:disabled) { opacity:0.8; transform:scale(0.98); }
    .b-start { background:var(--green); }
    .b-pause { background:var(--amber); color:#111; }
    .b-resume { background:var(--blue); }
    .b-stop { background:var(--red); }
    .b-purple { background:var(--purple); }
    .b-ghost { background:#1e294a; color:#cbd5e1; padding:7px 10px; font-size:0.78rem; border-radius:8px; }
    .b-tab { background:#0e1529; color:#94a3b8; padding:7px 10px; font-size:0.78rem; border-radius:8px; }
    .b-tab.active { background:var(--blue); color:#fff; }
    .grid { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; margin-top:8px; }
    .grid-4 { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; margin-top:8px; }
    .stat { background:#0e1529; padding:9px; border-radius:10px; text-align:center; }
    .stat .v { font-size:1.05rem; font-weight:800; }
    .stat .k { font-size:0.68rem; color:var(--muted); margin-top:2px; }
    input, select, textarea { width:100%; background:#090d1a; color:#eef2ff; border:1px solid #26335d; border-radius:8px; padding:8px 10px; font-size:0.85rem; margin-top:6px; }
    pre { background:#090d1a; padding:10px; border-radius:10px; font-size:0.72rem; overflow-x:auto; max-height:200px; color:#cbd5e1; white-space:pre-wrap; word-break:break-word; }
    .row { font-size:0.8rem; padding:6px 0; border-bottom:1px solid #1e294a; }
    .msg { font-size:0.82rem; color:#93c5fd; margin-top:6px; min-height:1.1em; }
    .alert-banner { display:none; background:#7f1d1d; border:1px solid #ef4444; color:#fee2e2; padding:10px 13px; border-radius:12px; margin-bottom:12px; font-weight:700; font-size:0.86rem; cursor:pointer; }
    .item-box { background:#0e1529; border:1px solid #26335d; border-radius:11px; padding:11px; margin-top:8px; }
    .item-box.highlight { border-color:#f59e0b; box-shadow:0 0 0 2px rgba(245,158,11,0.35); }
    .risk { padding:3px 7px; border-radius:6px; font-size:0.7rem; font-weight:800; text-transform:uppercase; }
    .risk-low { background:#064e3b; color:#6ee7b7; }
    .risk-medium { background:#1e3a8a; color:#93c5fd; }
    .risk-high { background:#78350f; color:#fcd34d; }
    .risk-critical { background:#7f1d1d; color:#fecaca; }
    .cmd-box { background:#070b14; border:1px solid #1e294a; border-radius:8px; padding:8px; font-family:ui-monospace,Consolas,monospace; font-size:0.78rem; color:#f8fafc; overflow-x:auto; white-space:pre-wrap; word-break:break-all; margin:6px 0; }
    .kv { font-size:0.76rem; color:#cbd5e1; line-height:1.45; }
    .kv b { color:#94a3b8; }
    .tabs { display:flex; gap:6px; flex-wrap:wrap; margin-top:8px; }
    .notice { font-size:0.73rem; color:#94a3b8; background:#0b1122; padding:8px 10px; border-radius:8px; margin-top:8px; border-left:3px solid #3b82f6; }
    @media (max-width:520px) { .btns-4, .grid-4 { grid-template-columns:1fr 1fr; } .grid { grid-template-columns:1fr 1fr; } }
  </style>
</head>
<body>
<div class="wrap">
  <div id="alertBanner" class="alert-banner" onclick="document.getElementById('permissions').scrollIntoView({behavior:'smooth'})"></div>

  <!-- HEADER & BIOMETRIC SECURITY -->
  <div class="card">
    <div class="hdr">
      <div>
        <h1>Remote System &amp; AI Control Centre</h1>
        <div style="font-size:0.72rem;color:var(--muted);margin-top:3px;">
          <span id="sseDot" class="sse-dot"></span><span id="sseText">Connecting...</span>
          <span id="bioBadge" style="margin-left:8px;"></span>
        </div>
      </div>
      <div style="display:flex;gap:6px;align-items:center;">
        <a id="permBadge" href="#permissions" class="badge-clear">0 pending</a>
        <span id="statusPill" class="pill st-Idle">Idle</span>
      </div>
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;">
      <button class="b-purple" style="padding:8px 11px;font-size:0.78rem;" onclick="registerPasskey()">Register Biometric Passkey</button>
      <button class="b-resume" style="padding:8px 11px;font-size:0.78rem;" onclick="verifyPasskey()">Biometric Step-Up Verify</button>
      <button id="notifBtn" class="b-ghost" onclick="enableNotifications()">Enable Alerts</button>
      <button class="b-ghost" onclick="revokeAllDevices()">Revoke Devices</button>
    </div>
    <div id="msg" class="msg"></div>
  </div>

  <!-- 1. SYSTEM STATUS -->
  <div class="card">
    <div class="hdr">
      <span class="sec-title">System Status</span>
      <span id="sysPowerPill" class="pill st-Running">Checking...</span>
    </div>
    <div id="sysStats" class="grid-4"></div>
    <div id="sysCaps" class="notice">Checking hardware Wake-on-LAN &amp; power capabilities...</div>
  </div>

  <!-- 2. SYSTEM CONTROLS -->
  <div class="card">
    <div class="hdr">
      <span class="sec-title">System Controls</span>
      <button class="b-ghost" onclick="installStartup()">Auto-Start on Login</button>
    </div>
    <div class="btns-4">
      <button class="b-resume" onclick="powerAct('wake')">Wake (WoL)</button>
      <button class="b-pause" onclick="powerAct('sleep')">Sleep</button>
      <button class="b-purple" onclick="powerAct('restart')">Restart</button>
      <button class="b-stop" onclick="powerAct('shutdown')">Shutdown</button>
    </div>
  </div>

  <!-- 3. AGENT CONTROLS & ONE-TAP START -->
  <div class="card">
    <div class="hdr">
      <span class="sec-title">Agent Controls</span>
      <span id="agentTaskMeta" style="font-size:0.74rem;color:var(--muted);"></span>
    </div>
    <button class="b-start" style="width:100%;margin-top:8px;padding:13px;" onclick="oneTapStart()">START AGENT (One-Tap Workflow)</button>
    <button class="b-purple" style="width:100%;margin-top:8px;padding:11px;" onclick="startTwoWorkers()">START 2 ALPHA WORKERS (Parallel)</button>
    <div class="btns-4">
      <button class="b-start" onclick="act('start')">Start</button>
      <button class="b-pause" onclick="act('pause')">Pause</button>
      <button class="b-resume" onclick="act('resume')">Resume</button>
      <button class="b-stop" onclick="act('stop')">Stop</button>
    </div>
    <div id="activity" class="grid-4" style="margin-top:10px;"></div>
    <div id="counts" class="grid"></div>
  </div>

  <!-- 4. PROMPT LIBRARY -->
  <div class="card" id="prompts">
    <div class="hdr">
      <span class="sec-title">Prompt Library</span>
      <button class="b-ghost" onclick="toggleAddPrompt()">+ New Prompt</button>
    </div>
    <div style="display:flex;gap:6px;margin-top:8px;">
      <input id="promptSearch" placeholder="Search prompts..." oninput="renderPrompts()" style="margin-top:0;" />
      <select id="promptCatFilter" onchange="renderPrompts()" style="margin-top:0;max-width:160px;">
        <option value="">All Categories</option>
      </select>
    </div>
    <div id="promptForm" class="item-box" style="display:none;">
      <input id="pfId" type="hidden" />
      <input id="pfTitle" placeholder="Prompt Title" />
      <div style="display:flex;gap:6px;">
        <input id="pfCat" placeholder="Category (e.g. WorldQuant BRAIN)" />
        <select id="pfAgent" style="max-width:170px;">
          <option value="brain-agent">brain-agent</option>
          <option value="claude-cli">claude-cli</option>
        </select>
      </div>
      <textarea id="pfContent" rows="3" placeholder="Prompt instructions (never executed as raw shell)..."></textarea>
      <label style="font-size:0.78rem;display:flex;align-items:center;gap:6px;margin-top:6px;">
        <input id="pfDefault" type="checkbox" style="width:auto;margin:0;" /> Set as Default Startup Prompt
      </label>
      <div class="btns">
        <button class="b-start" onclick="savePrompt()">Save Prompt</button>
        <button class="b-ghost" onclick="toggleAddPrompt(false)">Cancel</button>
      </div>
    </div>
    <div id="promptList"></div>
  </div>

  <!-- 5. TERMINAL MONITOR -->
  <div class="card" id="terminal">
    <div class="hdr">
      <span class="sec-title">Terminal Monitor</span>
      <span id="termRunningBadge" style="font-size:0.74rem;color:var(--muted);">0 running</span>
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">
      <select id="termAgent" style="max-width:210px;margin-top:0;">
        <option value="powershell-project">PowerShell (Workspace)</option>
        <option value="brain-agent">WorldQuant BRAIN Agent</option>
        <option value="claude-cli">Claude Code CLI</option>
      </select>
      <input id="termCmd" placeholder="Project command or prompt..." style="flex:1;margin-top:0;" />
      <button class="b-resume" style="padding:8px 14px;" onclick="runTerminal()">Run</button>
    </div>
    <div id="termTasks"></div>
  </div>

  <!-- 6. PERMISSION CENTRE -->
  <div id="permissions" class="card">
    <div class="hdr">
      <span class="sec-title">Permission Centre</span>
      <button class="b-ghost" onclick="revokeSession(null, true)">Revoke All Sessions</button>
    </div>
    <div id="permStats" class="grid" style="grid-template-columns:repeat(5,1fr);"></div>
    <div class="tabs">
      <button class="b-tab active" id="tab-pending" onclick="setTab('pending')">Pending</button>
      <button class="b-tab" id="tab-history" onclick="setTab('history')">History</button>
      <button class="b-tab" id="tab-sessions" onclick="setTab('sessions')">Sessions</button>
      <button class="b-tab" id="tab-audit" onclick="setTab('audit')">Audit Log</button>
    </div>
    <div id="permBody"></div>
    <div id="nativeNotice" class="notice"></div>
  </div>

  <!-- RECENT OS & LIVE LOGS -->
  <div class="card">
    <span class="sec-title">Recent Submitted (OS) &amp; Logs</span>
    <div id="recent"></div>
    <pre id="logs" style="margin-top:8px;">Loading...</pre>
  </div>
</div>

<script>
let permState = { stats: {}, requests: [], sessionGrants: [], auditTail: [], nativeCompatibility: {} };
let sysState = null;
let promptState = [];
let termState = { tasks: [], runningCount: 0 };
let authState = { biometricEnabled: false, freshStepUp: true, devices: [] };
let currentTab = 'pending';
let lastNotifiedIds = new Set();
const urlParams = new URLSearchParams(window.location.search);
let focusPermId = urlParams.get('perm') || null;

function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function b64uToBuf(b64u) {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - b64.length % 4) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
function bufToB64u(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/g, '');
}
function setMsg(text) { document.getElementById('msg').textContent = text; }

async function registerPasskey() {
  if (!window.isSecureContext || !window.PublicKeyCredential) {
    return setMsg('Biometric Passkey requires HTTPS (https://...) or localhost. Open the HTTPS tunnel URL on your phone for Fingerprint/Face ID.');
  }
  try {
    setMsg('Requesting biometric registration...');
    const optRes = await fetch('/api/auth/webauthn/register/options', { method: 'POST' });
    const opt = await optRes.json();
    opt.challenge = b64uToBuf(opt.challenge);
    opt.user.id = b64uToBuf(opt.user.id);
    const cred = await navigator.credentials.create({ publicKey: opt });
    const body = {
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      deviceName: navigator.userAgent.slice(0, 48),
      response: {
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        attestationObject: cred.response.attestationObject ? bufToB64u(cred.response.attestationObject) : undefined,
        publicKey: cred.response.getPublicKey ? bufToB64u(cred.response.getPublicKey()) : undefined,
        publicKeyAlgorithm: cred.response.getPublicKeyAlgorithm ? cred.response.getPublicKeyAlgorithm() : -7
      }
    };
    const vRes = await fetch('/api/auth/webauthn/register/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const v = await vRes.json();
    setMsg(v.ok ? 'Biometric passkey registered & verified!' : ('Error: ' + v.error));
    await refreshAuth();
  } catch (e) { setMsg('Biometric registration failed: ' + e.message); }
}

async function verifyPasskey() {
  if (!window.isSecureContext || !window.PublicKeyCredential) {
    return setMsg('Biometric Passkey requires HTTPS (https://...) or localhost. Open the HTTPS tunnel URL on your phone.');
  }
  try {
    setMsg('Waiting for phone fingerprint/face verification...');
    const optRes = await fetch('/api/auth/webauthn/login/options', { method: 'POST' });
    const opt = await optRes.json();
    if (opt.error) return setMsg(opt.error);
    opt.challenge = b64uToBuf(opt.challenge);
    opt.allowCredentials = (opt.allowCredentials || []).map(c => ({ ...c, id: b64uToBuf(c.id) }));
    const assertion = await navigator.credentials.get({ publicKey: opt });
    const body = {
      id: assertion.id,
      response: {
        clientDataJSON: bufToB64u(assertion.response.clientDataJSON),
        authenticatorData: bufToB64u(assertion.response.authenticatorData),
        signature: bufToB64u(assertion.response.signature)
      }
    };
    const vRes = await fetch('/api/auth/webauthn/login/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const v = await vRes.json();
    setMsg(v.ok ? 'Biometric step-up verified (valid 3 min)!' : ('Error: ' + v.error));
    await refreshAuth();
    return !!v.ok;
  } catch (e) { setMsg('Biometric verification failed: ' + e.message); return false; }
}

async function revokeAllDevices() {
  const r = await fetch('/api/auth/devices/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ all: true }) });
  const d = await r.json();
  setMsg('Revoked ' + (d.revoked ?? 0) + ' trusted device(s) & sessions.');
  await refreshAuth();
}

async function securePost(url, bodyObj) {
  let r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyObj || {})
  });
  let d = await r.json().catch(() => ({}));
  if (r.status === 403 && d.code === 'STEP_UP_REQUIRED') {
    const ok = await verifyPasskey();
    if (!ok) return { ok: false, error: 'Biometric step-up required' };
    r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyObj || {})
    });
    d = await r.json().catch(() => ({}));
  }
  return d;
}

function renderAuth() {
  const b = document.getElementById('bioBadge');
  if (!authState.biometricEnabled) {
    b.textContent = 'Passkey: Not registered';
    b.style.color = '#fbbf24';
  } else if (authState.freshStepUp) {
    b.textContent = 'Biometric: Verified (' + authState.devices.length + ' device)';
    b.style.color = '#6ee7b7';
  } else {
    b.textContent = 'Biometric: Step-up needed';
    b.style.color = '#fca5a5';
  }
}

function renderSystem() {
  if (!sysState) return;
  document.getElementById('sysPowerPill').textContent = sysState.powerState || 'Online';
  const netTxt = (sysState.network || []).map(n => n.name + ': ' + n.address).join(', ') || 'None';
  document.getElementById('sysStats').innerHTML = [
    ['BATTERY', (sysState.battery?.percent ?? '-') + '%'],
    ['CPU', (sysState.cpu?.usagePct ?? '-') + '%'],
    ['RAM', (sysState.ram?.usagePct ?? '-') + '%'],
    ['STORAGE FREE', (sysState.storage?.freeGb ?? '-') + ' GB'],
    ['UPTIME', Math.round((sysState.uptimeSec || 0) / 60) + 'm'],
    ['NETWORK', netTxt],
    ['LAST SEEN', sysState.lastConnectedAt ? new Date(sysState.lastConnectedAt).toLocaleTimeString() : '-'],
    ['HOST', sysState.hostname || '-']
  ].map(([k, v]) => '<div class="stat"><div class="v" style="font-size:0.86rem;">' + esc(v) + '</div><div class="k">' + k + '</div></div>').join('');

  const caps = sysState.capabilities || {};
  document.getElementById('sysCaps').innerHTML =
    '<b>Power Support:</b> Modern Standby S0ix=' + (caps.modernStandbyS0ix ? 'Yes' : 'No') +
    ' | Hibernate=' + (caps.hibernateSupported ? 'Yes' : 'No') +
    ' | Wake-armed: ' + esc((caps.wakeArmedDevices || []).join(', ') || 'None') +
    '<br/>' + esc(caps.wolLimitationNote || '');
}

async function powerAct(action) {
  let payload = { action };
  if (action === 'wake') {
    const mac = sysState?.capabilities?.activeNic?.MacAddress || '48-45-E6-80-47-39';
    payload.mac = mac;
  } else if (!confirm('Confirm remote ' + action.toUpperCase() + ' of your laptop?')) {
    return;
  }
  const d = await securePost('/api/system/power', payload);
  setMsg(d.ok ? ('Power action ' + action + ' executed') : ('Error: ' + d.error));
}

async function installStartup() {
  const d = await securePost('/api/system/startup', {});
  setMsg(d.message || (d.ok ? 'Startup task installed' : d.error));
}

async function oneTapStart() {
  setMsg('Running One-Tap START AGENT workflow...');
  const d = await securePost('/api/agent/one-tap', {});
  setMsg(d.ok ? ('START AGENT OK: ' + (d.steps || []).join(' -> ')) : ('Error: ' + d.error));
  await refreshAll();
}

async function startTwoWorkers() {
  setMsg('Starting 2 Alpha workers...');
  const d = await securePost('/api/agent/start-two', {});
  setMsg(d.ok ? ('2 Alpha Workers started: ' + (d.workers || []).join(', ')) : ('Error: ' + d.error));
  await refreshAll();
}

function toggleAddPrompt(show = true) {
  document.getElementById('promptForm').style.display = show ? 'block' : 'none';
  if (!show) {
    document.getElementById('pfId').value = '';
    document.getElementById('pfTitle').value = '';
    document.getElementById('pfCat').value = '';
    document.getElementById('pfContent').value = '';
    document.getElementById('pfDefault').checked = false;
  }
}

function editPrompt(id) {
  const p = promptState.find(x => x.id === id);
  if (!p) return;
  toggleAddPrompt(true);
  document.getElementById('pfId').value = p.id;
  document.getElementById('pfTitle').value = p.title;
  document.getElementById('pfCat').value = p.category;
  document.getElementById('pfAgent').value = p.targetAgent;
  document.getElementById('pfContent').value = p.content;
  document.getElementById('pfDefault').checked = !!p.isDefault;
}

async function savePrompt() {
  const id = document.getElementById('pfId').value;
  const body = {
    title: document.getElementById('pfTitle').value,
    category: document.getElementById('pfCat').value || 'General',
    targetAgent: document.getElementById('pfAgent').value,
    content: document.getElementById('pfContent').value,
    isDefault: document.getElementById('pfDefault').checked
  };
  const r = await fetch(id ? ('/api/prompts/' + encodeURIComponent(id)) : '/api/prompts', {
    method: id ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const d = await r.json();
  setMsg(d.ok ? 'Prompt saved.' : ('Error: ' + d.error));
  toggleAddPrompt(false);
  await refreshPrompts();
}

async function dupPrompt(id) {
  await fetch('/api/prompts/' + encodeURIComponent(id) + '/duplicate', { method: 'POST' });
  await refreshPrompts();
}
async function delPrompt(id) {
  if (!confirm('Delete this prompt?')) return;
  await fetch('/api/prompts/' + encodeURIComponent(id), { method: 'DELETE' });
  await refreshPrompts();
}
async function runPrompt(id) {
  const p = promptState.find(x => x.id === id);
  if (!p) return;
  if (!confirm('Execute prompt?\\n\\nTitle: ' + p.title + '\\nTarget Agent: ' + p.targetAgent + '\\nDirectory: ' + p.projectDir + '\\n\\nPrompt: ' + p.content.slice(0, 180))) return;
  const d = await securePost('/api/prompts/' + encodeURIComponent(id) + '/run', {});
  setMsg(d.ok ? ('Prompt launched on ' + p.targetAgent) : ('Error: ' + d.error));
  await refreshTerminal();
}

function renderPrompts() {
  const q = (document.getElementById('promptSearch').value || '').toLowerCase();
  const cat = document.getElementById('promptCatFilter').value || '';
  const cats = [...new Set(promptState.map(p => p.category).filter(Boolean))];
  const sel = document.getElementById('promptCatFilter');
  const prev = sel.value;
  sel.innerHTML = '<option value="">All Categories</option>' + cats.map(c => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('');
  sel.value = prev;

  const list = promptState.filter(p => {
    if (cat && p.category !== cat) return false;
    if (q && !(p.title + ' ' + p.category + ' ' + p.content).toLowerCase().includes(q)) return false;
    return true;
  });

  document.getElementById('promptList').innerHTML = list.map(p =>
    '<div class="item-box">' +
      '<div class="hdr"><b>' + esc(p.title) + (p.isDefault ? ' ⭐' : '') + '</b><span class="pill st-Idle">v' + p.version + ' | ' + esc(p.targetAgent) + '</span></div>' +
      '<div class="kv"><b>Category:</b> ' + esc(p.category) + ' | <b>Dir:</b> ' + esc(p.projectDir) + '</div>' +
      '<div class="cmd-box">' + esc(p.content) + '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
        '<button class="b-start" style="padding:7px 10px;font-size:0.78rem;" onclick="runPrompt(\\'' + esc(p.id) + '\\')">Run Prompt</button>' +
        '<button class="b-ghost" onclick="editPrompt(\\'' + esc(p.id) + '\\')">Edit</button>' +
        '<button class="b-ghost" onclick="dupPrompt(\\'' + esc(p.id) + '\\')">Duplicate</button>' +
        '<button class="b-ghost" onclick="delPrompt(\\'' + esc(p.id) + '\\')">Delete</button>' +
      '</div>' +
    '</div>'
  ).join('') || '<div class="row">No matching prompts.</div>';
}

async function runTerminal() {
  const agent = document.getElementById('termAgent').value;
  const val = document.getElementById('termCmd').value;
  const body = agent === 'powershell-project' ? { agent, command: val } : { agent, prompt: val };
  const d = await securePost('/api/terminal/run', body);
  setMsg(d.ok ? ('Started task ' + d.task?.taskId?.slice(0, 8)) : ('Error: ' + d.error));
  await refreshTerminal();
}

async function stopTerminalTask(id) {
  const d = await securePost('/api/terminal/' + encodeURIComponent(id) + '/stop', {});
  setMsg(d.ok ? 'Task stopped' : ('Error: ' + d.error));
  await refreshTerminal();
}

function renderTerminal() {
  document.getElementById('termRunningBadge').textContent = (termState.runningCount || 0) + ' running';
  const tasks = termState.tasks || [];
  document.getElementById('termTasks').innerHTML = tasks.slice(0, 8).map(t =>
    '<div class="item-box">' +
      '<div class="hdr"><b>' + esc(t.agent) + '</b><span class="pill st-' + (t.status === 'RUNNING' ? 'Running' : 'Idle') + '">' + esc(t.status) + '</span></div>' +
      '<div class="kv"><b>Dir:</b> ' + esc(t.cwd) + ' | <b>PID:</b> ' + esc(t.pid ?? '-') + ' | <b>Exit:</b> ' + esc(t.exitCode ?? '-') + '</div>' +
      '<div class="cmd-box">' + esc(t.command) + '</div>' +
      (t.outputTail ? ('<pre>' + esc(t.outputTail) + '</pre>') : '') +
      (t.error ? ('<div style="color:#fca5a5;font-size:0.76rem;">Error: ' + esc(t.error) + '</div>') : '') +
      (t.status === 'RUNNING' ? ('<button class="b-stop" style="padding:6px 10px;font-size:0.76rem;" onclick="stopTerminalTask(\\'' + esc(t.taskId) + '\\')">Stop Task</button>') : '') +
    '</div>'
  ).join('') || '<div class="row">No terminal tasks yet.</div>';
}

function setTab(t) {
  currentTab = t;
  ['pending','history','sessions','audit'].forEach(k => {
    const el = document.getElementById('tab-' + k);
    if (el) el.className = 'b-tab' + (k === t ? ' active' : '');
  });
  renderPermissions();
}

function playBeep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = 880; g.gain.value = 0.08;
    o.connect(g); g.connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + 0.16);
  } catch (e) {}
  try { if (navigator.vibrate) navigator.vibrate([180, 90, 180]); } catch (e) {}
}

async function enableNotifications() {
  if ('serviceWorker' in navigator) {
    try { await navigator.serviceWorker.register('/sw.js'); } catch (e) {}
  }
  if ('Notification' in window) {
    const res = await Notification.requestPermission();
    document.getElementById('notifBtn').textContent = res === 'granted' ? 'Alerts Active' : ('Alerts: ' + res);
  }
}

function notifyNewRequest(req) {
  if (!req || req.status !== 'PENDING' || lastNotifiedIds.has(req.requestId)) return;
  lastNotifiedIds.add(req.requestId);
  playBeep();
  if ('Notification' in window && Notification.permission === 'granted') {
    const title = 'Permission Required (' + req.riskLevel.toUpperCase() + ')';
    const body = req.agentName + ': ' + req.reason;
    const data = { url: '/?perm=' + encodeURIComponent(req.requestId) + '#permissions' };
    if (navigator.serviceWorker && navigator.serviceWorker.ready) {
      navigator.serviceWorker.ready.then(reg => reg.showNotification(title, { body, tag: req.requestId, data })).catch(() => {});
    }
  }
}

function renderStatus(d) {
  const pill = document.getElementById('statusPill');
  pill.textContent = d.status;
  pill.className = 'pill st-' + d.status;
  document.getElementById('agentTaskMeta').textContent = d.pid ? ('PID ' + d.pid) : 'Stopped';
  const act = d.activity || {};
  document.getElementById('activity').innerHTML = [
    ['SUBMITTED TODAY', act.submittedToday ?? 0],
    ['SUBMITTED (1H)', act.submittedLast1h ?? 0],
    ['CREATED TODAY', act.createdToday ?? 0],
    ['CREATED (1H)', act.createdLast1h ?? 0]
  ].map(([k, v]) => '<div class="stat"><div class="v">' + v + '</div><div class="k">' + k + '</div></div>').join('');
  const keys = ['SUBMITTED','QUALIFIED','SIMULATING','VALIDATED','REJECTED','TOTAL'];
  document.getElementById('counts').innerHTML = keys.map(k =>
    '<div class="stat"><div class="v">' + ((d.counts && d.counts[k]) ?? 0) + '</div><div class="k">' + k + '</div></div>'
  ).join('');
  document.getElementById('recent').innerHTML = (d.recentSubmitted || []).map(a =>
    '<div class="row"><b>' + esc(a.alphaId) + '</b> | Sh ' + esc(a.sharpe ?? '-') + ' | Fit ' + esc(a.fitness ?? '-') + '<br/><code>' + esc(a.expr) + '</code></div>'
  ).join('') || '<div class="row">None yet</div>';
  document.getElementById('logs').textContent = (d.logs || []).join('\\n');
}

function renderPermissions() {
  const st = permState.stats || {};
  const pend = st.pending || 0;
  const badge = document.getElementById('permBadge');
  badge.textContent = pend + ' pending';
  badge.className = pend > 0 ? 'badge-pending' : 'badge-clear';

  const banner = document.getElementById('alertBanner');
  if (pend > 0) {
    banner.style.display = 'block';
    banner.textContent = '⚠ ' + pend + ' pending permission request(s) awaiting your approval — tap to review';
  } else {
    banner.style.display = 'none';
  }

  document.getElementById('permStats').innerHTML = [
    ['TOTAL', st.total ?? 0],
    ['PENDING', st.pending ?? 0],
    ['APPROVED', st.approved ?? 0],
    ['DENIED', st.denied ?? 0],
    ['EXPIRED', st.expired ?? 0]
  ].map(([k, v]) => '<div class="stat"><div class="v">' + v + '</div><div class="k">' + k + '</div></div>').join('');

  const nat = permState.nativeCompatibility || {};
  document.getElementById('nativeNotice').textContent = (nat.layer || 'Project Layer') + ': ' + (nat.note || '');

  const body = document.getElementById('permBody');
  const reqs = permState.requests || [];

  if (currentTab === 'sessions') {
    const grants = permState.sessionGrants || [];
    body.innerHTML = grants.map(g =>
      '<div class="item-box"><div class="hdr"><b>Scope: ' + esc(g.scope) + '</b><button class="b-ghost" onclick="revokeSession(\\'' + esc(g.grantId) + '\\', false)">Revoke</button></div>' +
      '<div class="kv"><b>Grant ID:</b> ' + esc(g.grantId) + '<br/><b>Agent:</b> ' + esc(g.agentName) + '<br/><b>Command:</b> <code>' + esc(g.commandPreview) + '</code><br/><b>Expires:</b> ' + new Date(g.expiresAt).toLocaleString() + '</div></div>'
    ).join('') || '<div class="row">No active scoped session grants.</div>';
    return;
  }

  if (currentTab === 'audit') {
    const tail = permState.auditTail || [];
    body.innerHTML = tail.map(a =>
      '<div class="row"><b>' + esc(a.eventType) + '</b> <span style="color:var(--muted)">' + esc(a.ts) + '</span><br/><code>' + esc(JSON.stringify(a)) + '</code></div>'
    ).join('') || '<div class="row">No audit events yet.</div>';
    return;
  }

  const list = currentTab === 'pending' ? reqs.filter(r => r.status === 'PENDING') : reqs;
  if (!list.length) {
    body.innerHTML = '<div class="row">' + (currentTab === 'pending' ? 'No pending permission requests.' : 'No permission history yet.') + '</div>';
    return;
  }

  body.innerHTML = list.map(r => {
    const hl = focusPermId && focusPermId === r.requestId ? ' highlight' : '';
    const ttlSec = Math.max(0, Math.round((r.expiresAt - Date.now()) / 1000));
    const exec = r.execution || {};
    const execHtml = r.execution ? (
      '<div class="kv" style="margin-top:6px;"><b>Execution:</b> exit=' + esc(exec.exitCode ?? 'running') +
      (exec.error ? (' | <span style="color:#fca5a5">err: ' + esc(exec.error) + '</span>') : '') + '</div>' +
      ((exec.stdout || exec.stderr) ? ('<pre>' + esc((exec.stdout || '') + (exec.stderr ? ('\\n[stderr]\\n' + exec.stderr) : '')) + '</pre>') : '')
    ) : '';

    const actionsHtml = r.status === 'PENDING' ? (
      '<div class="grid" style="margin-top:8px;">' +
        '<button class="b-start" onclick="decide(\\'' + esc(r.requestId) + '\\',\\'allow_once\\',\\'' + esc(r.commandHash) + '\\')">Allow Once</button>' +
        '<button class="b-resume" ' + (r.riskLevel === 'critical' ? 'disabled title="Disabled for critical risk"' : '') + ' onclick="decide(\\'' + esc(r.requestId) + '\\',\\'allow_session\\',\\'' + esc(r.commandHash) + '\\')">Allow for Session</button>' +
        '<button class="b-stop" onclick="decide(\\'' + esc(r.requestId) + '\\',\\'deny\\',\\'' + esc(r.commandHash) + '\\')">Deny</button>' +
      '</div>'
    ) : '';

    return '<div id="perm-' + esc(r.requestId) + '" class="item-box' + hl + '">' +
      '<div class="hdr"><span class="risk risk-' + esc(r.riskLevel) + '">' + esc(r.riskLevel) + '</span><span class="pill st-Idle">' + esc(r.status) + '</span></div>' +
      '<div class="kv"><b>Request ID:</b> ' + esc(r.requestId) + '<br/><b>Agent:</b> ' + esc(r.agentName) + ' | <b>Scope:</b> ' + esc(r.scope) + '<br/><b>Dir:</b> ' + esc(r.cwd) + '<br/><b>Reason:</b> ' + esc(r.reason) + '<br/><b>Impact:</b> ' + esc(r.impact) + '<br/><b>Requested:</b> ' + new Date(r.createdAt).toLocaleString() + (r.status === 'PENDING' ? (' (expires in ' + ttlSec + 's)') : '') + '</div>' +
      '<div class="cmd-box">' + esc(r.command) + '</div>' +
      actionsHtml + execHtml + '</div>';
  }).join('');
}

async function decide(id, decision, hash) {
  const d = await securePost('/api/permissions/' + encodeURIComponent(id) + '/decide', { decision, expectedCommandHash: hash });
  setMsg(d.ok ? ('Decision applied: ' + decision) : ('Error: ' + d.error));
  await refreshPermissions();
}

async function revokeSession(grantId, all) {
  const d = await securePost('/api/permissions/sessions/revoke', { grantId, all: !!all });
  setMsg('Revoked ' + (d.revoked ?? 0) + ' session grant(s).');
  await refreshPermissions();
}

async function act(cmd) {
  setMsg('Sending ' + cmd + '...');
  const r = await fetch('/api/' + cmd, { method: 'POST' });
  const d = await r.json();
  setMsg(d.message || (cmd + ' OK'));
  setTimeout(refreshStatus, 500);
}

async function refreshAuth() { const r = await fetch('/api/auth/status'); if (r.ok) { authState = await r.json(); renderAuth(); } }
async function refreshSystem() { const r = await fetch('/api/system/telemetry'); if (r.ok) { sysState = await r.json(); renderSystem(); } }
async function refreshPrompts() { const r = await fetch('/api/prompts'); if (r.ok) { promptState = (await r.json()).prompts || []; renderPrompts(); } }
async function refreshTerminal() { const r = await fetch('/api/terminal'); if (r.ok) { termState = await r.json(); renderTerminal(); } }
async function refreshStatus() { const r = await fetch('/api/status'); if (r.ok) renderStatus(await r.json()); }
async function refreshPermissions() {
  const r = await fetch('/api/permissions');
  if (r.ok) { permState = await r.json(); (permState.requests || []).forEach(notifyNewRequest); renderPermissions(); }
}
async function refreshAll() {
  await Promise.all([refreshAuth(), refreshSystem(), refreshStatus(), refreshPrompts(), refreshTerminal(), refreshPermissions()]);
}

function connectSSE() {
  const dot = document.getElementById('sseDot');
  const txt = document.getElementById('sseText');
  const es = new EventSource('/api/events');
  es.onopen = () => { dot.className = 'sse-dot sse-live'; txt.textContent = 'Real-time SSE connected'; };
  es.addEventListener('init', ev => {
    const d = JSON.parse(ev.data);
    if (d.status) renderStatus(d.status);
    if (d.permissions) { permState = d.permissions; renderPermissions(); }
    if (d.system) { sysState = d.system; renderSystem(); }
    if (d.terminal) { termState = d.terminal; renderTerminal(); }
  });
  es.addEventListener('status', ev => renderStatus(JSON.parse(ev.data)));
  es.addEventListener('system', ev => { sysState = JSON.parse(ev.data); renderSystem(); });
  es.addEventListener('terminal_update', ev => { termState = JSON.parse(ev.data); renderTerminal(); });
  es.addEventListener('permission_snapshot', ev => {
    permState = JSON.parse(ev.data);
    (permState.requests || []).forEach(notifyNewRequest);
    renderPermissions();
  });
  es.addEventListener('execution_output', ev => {
    const out = JSON.parse(ev.data);
    const req = (permState.requests || []).find(r => r.requestId === out.requestId);
    if (req) {
      req.execution = req.execution || { stdout: '', stderr: '' };
      req.execution[out.stream] = (req.execution[out.stream] || '') + out.chunk;
      renderPermissions();
    }
  });
  es.onerror = () => { dot.className = 'sse-dot'; txt.textContent = 'Reconnecting...'; };
}

refreshAll();
connectSSE();
setInterval(() => {
  if ((permState.stats?.pending || 0) > 0 && currentTab === 'pending') renderPermissions();
}, 1000);
</script>
</body>
</html>`;

function createDashboardServer(opts = {}) {
  const pm = opts.permissionManager || new PermissionManager();
  const auth = opts.authManager || new AuthManager();
  const sys = opts.systemMonitor || new SystemMonitor();
  const prompts = opts.promptLibrary || new PromptLibrary();
  const term = opts.terminalManager || new TerminalManager();
  const password = opts.password || DASHBOARD_PASSWORD;
  const sseClients = new Set();

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch (e) { sseClients.delete(res); }
    }
  }

  const pushSnapshot = () => broadcast('permission_snapshot', pm.getSnapshot());
  pm.on('request_created', pushSnapshot);
  pm.on('request_updated', pushSnapshot);
  pm.on('session_revoked', pushSnapshot);
  pm.on('execution_output', data => broadcast('execution_output', data));
  term.on('terminal_update', snap => broadcast('terminal_update', snap));
  term.on('terminal_output', () => broadcast('terminal_update', term.getSnapshot()));

  const statusTimer = setInterval(async () => {
    if (sseClients.size > 0) {
      broadcast('status', getLiveStatus());
      broadcast('system', await sys.getTelemetry());
    }
  }, 4000);
  if (statusTimer.unref) statusTimer.unref();

  function getSession(req) {
    const cookies = parseCookies(req);
    const tok = req.headers['x-session-token'] || cookies.brain_sess;
    return tok ? auth.validateSessionToken(tok) : null;
  }

  function requireStepUp(req, res) {
    const sess = getSession(req);
    if (!auth.hasFreshStepUp(sess)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'STEP_UP_REQUIRED', error: 'Fresh biometric verification required' }));
      return false;
    }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const ip = req.socket?.remoteAddress || 'unknown';
    if (!auth.checkRateLimit(ip, 180)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
      return;
    }

    if (!isAuthorized(req, password, auth)) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="BRAIN Control Centre"',
        'Content-Type': 'application/json'
      });
      res.end(JSON.stringify({ error: 'Authentication required' }));
      return;
    }

    const [url, qs] = (req.url || '/').split('?');
    const hostHeader = req.headers.host || `127.0.0.1:${PORT}`;
    const rpId = hostHeader.split(':')[0];
    const isHttpsProxy = req.headers['x-forwarded-proto'] === 'https' || /\.lhr\.life$/i.test(rpId);
    const proto = isHttpsProxy ? 'https' : 'http';
    const origin = `${proto}://${hostHeader}`;

    if (req.method === 'GET' && url === '/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
      res.end(JSON.stringify({
        name: 'Remote System & AI Agent Control Centre',
        short_name: 'BRAIN Control',
        start_url: '/',
        display: 'standalone',
        background_color: '#0b1020',
        theme_color: '#0b1020',
        icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }]
      }));
      return;
    }

    if (req.method === 'GET' && url === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(SW_JS);
      return;
    }

    if (req.method === 'GET' && url === '/icon.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="28" fill="#0b1020"/><circle cx="64" cy="64" r="44" fill="#10b981" opacity="0.2"/><text x="64" y="82" font-size="64" font-family="Arial,sans-serif" font-weight="bold" text-anchor="middle" fill="#10b981">α</text></svg>');
      return;
    }

    if (req.method === 'GET' && url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HTML_UI);
      return;
    }

    // --- WEBAUTHN & BIOMETRIC AUTH ---
    if (req.method === 'GET' && url === '/api/auth/status') {
      const sess = getSession(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        biometricEnabled: auth.hasRegisteredDevices(),
        devices: auth.listDevices(),
        sessionValid: !!sess,
        freshStepUp: auth.hasFreshStepUp(sess)
      }));
      return;
    }

    if (req.method === 'POST' && url === '/api/auth/webauthn/register/options') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(auth.createRegistrationOptions(rpId, origin)));
      return;
    }

    if (req.method === 'POST' && url === '/api/auth/webauthn/register/verify') {
      try {
        const body = await readJsonBody(req);
        const out = auth.verifyRegistration({ ...body, expectedRpId: rpId, expectedOrigin: origin });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': `brain_sess=${encodeURIComponent(out.session.token)}; HttpOnly; Path=/; SameSite=Lax`
        });
        res.end(JSON.stringify({ ok: true, device: out.device, session: out.session }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url === '/api/auth/webauthn/login/options') {
      try {
        const optsData = auth.createAuthenticationOptions(rpId, origin);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(optsData));
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
        }
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url === '/api/auth/webauthn/login/verify') {
      try {
        const body = await readJsonBody(req);
        const out = auth.verifyAuthentication({ ...body, expectedRpId: rpId, expectedOrigin: origin });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': `brain_sess=${encodeURIComponent(out.session.token)}; HttpOnly; Path=/; SameSite=Lax`
        });
        res.end(JSON.stringify({ ok: true, session: out.session, freshStepUp: true }));
      } catch (err) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url === '/api/auth/devices/revoke') {
      const body = await readJsonBody(req).catch(() => ({}));
      const revoked = auth.revokeDeviceOrSessions(body.all ? null : body.deviceId);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'brain_sess=; HttpOnly; Path=/; Max-Age=0'
      });
      res.end(JSON.stringify({ ok: true, revoked }));
      return;
    }

    // --- SSE REAL-TIME STREAM ---
    if (req.method === 'GET' && url === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      sseClients.add(res);
      res.write(`event: init\ndata: ${JSON.stringify({
        status: getLiveStatus(),
        permissions: pm.getSnapshot(),
        system: sys.lastTelemetry,
        terminal: term.getSnapshot()
      })}\n\n`);
      sys.getTelemetry().then(t => {
        if (sseClients.has(res)) {
          try { res.write(`event: system\ndata: ${JSON.stringify(t)}\n\n`); } catch (e) {}
        }
      }).catch(() => {});
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // --- SYSTEM STATUS & POWER ---
    if (req.method === 'GET' && url === '/api/system/telemetry') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(await sys.getTelemetry()));
      return;
    }

    if (req.method === 'POST' && url === '/api/system/power') {
      if (!requireStepUp(req, res)) return;
      try {
        const body = await readJsonBody(req);
        if (body.action === 'wake') {
          const r = await sys.sendWakeOnLan({ mac: body.mac, broadcastIp: body.broadcastIp, port: body.port });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(r));
        } else {
          const r = sys.triggerPowerAction(body.action);
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(r));
        }
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url === '/api/system/startup') {
      if (!requireStepUp(req, res)) return;
      const r = await sys.installStartupTask();
      res.writeHead(r.ok ? 200 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r));
      return;
    }

    // --- PROMPT LIBRARY ---
    if (req.method === 'GET' && url === '/api/prompts') {
      const params = new URLSearchParams(qs || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, prompts: prompts.list({ q: params.get('q') || '', category: params.get('category') || '' }) }));
      return;
    }

    if (req.method === 'POST' && url === '/api/prompts') {
      try {
        const body = await readJsonBody(req);
        const prompt = prompts.create(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, prompt }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    const pRunMatch = url.match(/^\/api\/prompts\/([^/]+)\/run$/);
    if (req.method === 'POST' && pRunMatch) {
      if (!requireStepUp(req, res)) return;
      const p = prompts.get(decodeURIComponent(pRunMatch[1]));
      if (!p) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Prompt not found' }));
        return;
      }
      prompts.markRun(p.id);
      if (p.targetAgent === 'brain-agent') {
        const st = getLiveStatus();
        const pid = st.alive ? st.pid : spawnAgent();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, agent: 'brain-agent', pid, promptId: p.id }));
      } else {
        const task = term.startTask({
          agent: p.targetAgent,
          cwd: p.projectDir,
          prompt: p.content,
          checkpoint: { promptId: p.id, promptTitle: p.title }
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, task }));
      }
      return;
    }

    const pDupMatch = url.match(/^\/api\/prompts\/([^/]+)\/duplicate$/);
    if (req.method === 'POST' && pDupMatch) {
      try {
        const prompt = prompts.duplicate(decodeURIComponent(pDupMatch[1]));
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, prompt }));
      } catch (err) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    const pIdMatch = url.match(/^\/api\/prompts\/([^/]+)$/);
    if (pIdMatch) {
      const id = decodeURIComponent(pIdMatch[1]);
      if (req.method === 'PUT') {
        try {
          const body = await readJsonBody(req);
          const prompt = prompts.update(id, body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, prompt }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
        return;
      }
      if (req.method === 'DELETE') {
        const ok = prompts.remove(id);
        res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok }));
        return;
      }
    }

    // --- TERMINAL MONITOR & ONE-TAP START ---
    if (req.method === 'GET' && url === '/api/terminal') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(term.getSnapshot()));
      return;
    }

    if (req.method === 'POST' && url === '/api/terminal/run') {
      if (!requireStepUp(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const task = term.startTask(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, task }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    const tStopMatch = url.match(/^\/api\/terminal\/([^/]+)\/stop$/);
    if (req.method === 'POST' && tStopMatch) {
      if (!requireStepUp(req, res)) return;
      const r = term.stopTask(decodeURIComponent(tStopMatch[1]));
      res.writeHead(r.ok ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r));
      return;
    }

    if (req.method === 'POST' && url === '/api/agent/one-tap') {
      if (!requireStepUp(req, res)) return;
      const steps = [];
      const telemetry = await sys.getTelemetry();
      steps.push(`System online (${telemetry.powerState})`);
      const defPrompt = prompts.getDefault();
      steps.push(`Selected prompt: ${defPrompt ? defPrompt.title : 'Default BRAIN Research'}`);
      if (defPrompt) prompts.markRun(defPrompt.id);
      if (!defPrompt || defPrompt.targetAgent === 'brain-agent') {
        const st = getLiveStatus();
        const pid = st.alive ? st.pid : spawnAgent();
        steps.push(`BRAIN agent active (PID ${pid})`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pid, steps }));
      } else {
        const task = term.startTask({
          agent: defPrompt.targetAgent,
          cwd: defPrompt.projectDir,
          prompt: defPrompt.content,
          checkpoint: { promptId: defPrompt.id, promptTitle: defPrompt.title }
        });
        steps.push(`Started ${defPrompt.targetAgent} (PID ${task.pid})`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, task, steps }));
      }
      return;
    }

    if (req.method === 'POST' && url === '/api/agent/start-two') {
      if (!requireStepUp(req, res)) return;
      const workers = [];
      const st = getLiveStatus();
      const pid1 = st.alive ? st.pid : spawnAgent();
      workers.push(`Worker-1 (brain-agent PID ${pid1})`);

      const defPrompt = prompts.list({ category: 'Engineering' })[0] || prompts.getDefault();
      if (fs.existsSync('C:\\Users\\abhay\\.local\\bin\\claude.exe')) {
        const t2 = term.startTask({
          agent: 'claude-cli',
          cwd: __dirname,
          prompt: 'Monitor WorldQuant BRAIN agent logs and alpha_database.json progress; summarize top unsubmitted candidates and avoid duplicate expressions.',
          checkpoint: { promptId: defPrompt?.id || 'worker-2', promptTitle: 'Alpha Worker 2 (Claude CLI)' }
        });
        workers.push(`Worker-2 (claude-cli PID ${t2.pid})`);
      } else {
        const t2 = term.startTask({
          agent: 'powershell-project',
          cwd: __dirname,
          command: 'node agent.js status',
          checkpoint: { promptId: 'worker-2', promptTitle: 'Alpha Worker 2 (Status)' }
        });
        workers.push(`Worker-2 (powershell PID ${t2.pid})`);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, workers }));
      return;
    }

    // --- EXISTING STATUS & AGENT CONTROLS ---
    if (req.method === 'GET' && url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getLiveStatus()));
      return;
    }

    if (req.method === 'GET' && url === '/api/permissions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(pm.getSnapshot()));
      return;
    }

    if (req.method === 'POST' && url === '/api/permissions/request') {
      try {
        const body = await readJsonBody(req);
        const created = pm.createRequest({
          agentName: body.agentName || 'BRAIN-Agent',
          command: body.command,
          cwd: body.cwd || __dirname,
          reason: body.reason || 'Remote command request',
          scope: body.scope || 'command:exec',
          impact: body.impact || 'Executes command in workspace',
          riskLevel: body.riskLevel || 'medium',
          ttlMs: body.ttlMs,
          dedupeKey: body.dedupeKey || null,
          dashboardUrl: opts.publicUrl || null
        });
        created.request.executeOnApprove = body.executeOnApprove !== false;
        if (created.autoApproved && created.request.executeOnApprove) {
          runShellCommand(pm, created.request.requestId).catch(() => {});
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...created }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    const decideMatch = url.match(/^\/api\/permissions\/([^/]+)\/decide$/);
    if (req.method === 'POST' && decideMatch) {
      if (!requireStepUp(req, res)) return;
      try {
        const requestId = decodeURIComponent(decideMatch[1]);
        const body = await readJsonBody(req);
        const result = pm.decideRequest(requestId, body.decision, {
          actor: 'mobile-dashboard',
          expectedCommandHash: body.expectedCommandHash || null
        });
        if (!result.ok) {
          res.writeHead(result.code || 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
          return;
        }
        const rObj = result.request;
        if ((rObj.status === 'APPROVED_ONCE' || rObj.status === 'APPROVED_SESSION') && rObj.executeOnApprove !== false) {
          runShellCommand(pm, rObj.requestId).catch(() => {});
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    const cancelMatch = url.match(/^\/api\/permissions\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const requestId = decodeURIComponent(cancelMatch[1]);
      const result = pm.cancelRequest(requestId, 'mobile-dashboard');
      res.writeHead(result.ok ? 200 : (result.code || 400), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    if (req.method === 'POST' && url === '/api/permissions/sessions/revoke') {
      try {
        const body = await readJsonBody(req);
        const revoked = pm.revokeSession(body.all ? null : body.grantId, 'mobile-dashboard');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, revoked }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url === '/api/start') {
      const st = getLiveStatus();
      if (st.alive) {
        if (fs.existsSync(PAUSE_SIGNAL)) fs.unlinkSync(PAUSE_SIGNAL);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, message: `Already running (PID ${st.pid}). Resumed if paused.` }));
        return;
      }
      const pid = spawnAgent();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid, message: `Started job (PID ${pid})` }));
      return;
    }

    if (req.method === 'POST' && url === '/api/pause') {
      fs.writeFileSync(PAUSE_SIGNAL, new Date().toISOString(), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'Pause requested: current operation will finish, then job will pause.' }));
      return;
    }

    if (req.method === 'POST' && url === '/api/resume') {
      if (fs.existsSync(PAUSE_SIGNAL)) fs.unlinkSync(PAUSE_SIGNAL);
      const st = getLiveStatus();
      if (!st.alive) {
        const pid = spawnAgent();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pid, message: `Resumed from saved state (PID ${pid})` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'Resume signal sent.' }));
      return;
    }

    if (req.method === 'POST' && url === '/api/stop') {
      if (fs.existsSync(PAUSE_SIGNAL)) fs.unlinkSync(PAUSE_SIGNAL);
      fs.writeFileSync(STOP_SIGNAL, new Date().toISOString(), 'utf8');
      for (const r of pm.getSnapshot().requests) {
        if (r.status === 'PENDING') pm.cancelRequest(r.requestId, 'agent-stop');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'Stop signal sent. Saving progress cleanly...' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.on('close', () => {
    clearInterval(statusTimer);
    pm.close();
  });

  return { server, pm, auth, sys, prompts, term };
}

function getLanIps() {
  const ips = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) ips.push(info.address);
    }
  }
  return ips;
}

if (require.main === module) {
  const { server } = createDashboardServer();
  server.listen(PORT, HOST, () => {
    console.log(`================================================================`);
    console.log(`Remote System & AI Agent Control Centre listening on port ${PORT}`);
    for (const ip of getLanIps()) {
      console.log(`  Wi-Fi URL : http://${ip}:${PORT}`);
    }
    console.log(`  Local URL : http://127.0.0.1:${PORT}`);
    console.log(`  Username  : admin`);
    console.log(`  Password  : ${process.env.DASHBOARD_PASSWORD ? '(from DASHBOARD_PASSWORD env)' : DASHBOARD_PASSWORD + ' (saved in dashboard_password.txt)'}`);
    console.log(`================================================================`);

    if (process.argv.includes('--public') || process.env.PUBLIC_TUNNEL === '1') {
      console.log('Opening zero-install public HTTPS tunnel via built-in Windows SSH...');
      const tun = spawn('ssh', ['-T', '-o', 'StrictHostKeyChecking=no', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30', '-R', `80:127.0.0.1:${PORT}`, 'nokey@localhost.run'], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const onData = d => {
        const txt = d.toString();
        const match = txt.match(/https:\/\/[a-zA-Z0-9.-]+\.lhr\.life/);
        if (match) {
          console.log(`\n📱 PHONE MOBILE-DATA URL: ${match[0]}\n`);
        }
      };
      tun.stdout.on('data', onData);
      tun.stderr.on('data', onData);
    }

    if (!process.argv.includes('--no-autostart')) {
      const st = getLiveStatus();
      if (!st.alive) {
        const pid = spawnAgent();
        console.log(`Auto-started Alpha research agent (PID ${pid})`);
      }
    }
  });
}

module.exports = { createDashboardServer, getLiveStatus, isAuthorized };
