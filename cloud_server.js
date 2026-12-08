// ==============================================================================
// ALWAYS-AVAILABLE CLOUD CONTROL SERVER (cloud_server.js)
// ==============================================================================
// Runs independently of the user's Windows PC (on Render, Fly.io, Railway,
// Oracle Cloud VM, or Docker). Zero external npm dependencies.
//
// Manages while PC is online OR shut down/sleeping:
// - Dashboard authentication (Password + FIDO2/WebAuthn Biometrics + Step-Up)
// - Registered PC Agent status, telemetry & heartbeat monitoring
// - Persistent Prompt Library (CRUD, categories, search, version history)
// - Persistent Saved Commands Library (CRUD, risk/scope metadata)
// - Task Queue (queues tasks when PC is offline; dispatches in real time)
// - Remote Permission Approval System (SSE push + HMAC-authenticated relay)
// - Notifications & Audit Logs
// ==============================================================================

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { AuthManager } = require('./auth_webauthn.js');
const { PromptLibrary } = require('./prompt_library.js');
const { PermissionManager } = require('./permission_manager.js');
const { CloudStore } = require('./cloud_store.js');
const { AgentAuthVerifier } = require('./agent_auth.js');

function readOrCreateSecret(filePath, envVal, bytes = 18) {
  if (envVal && String(envVal).trim()) return String(envVal).trim();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(filePath)) return fs.readFileSync(filePath, 'utf8').trim();
  const generated = crypto.randomBytes(bytes).toString('base64url');
  fs.writeFileSync(filePath, generated + '\n', { encoding: 'utf8', mode: 0o600 });
  return generated;
}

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
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function isUserAuthorized(req, expectedPassword, authMgr) {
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

function readRawBody(req, maxBytes = 131072) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk.toString('utf8');
      if (raw.length > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

const CLOUD_SW_JS = `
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

const CLOUD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <meta name="theme-color" content="#0b1020" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <title>Cloud AI Agent Control Centre</title>
  <style>
    :root { --bg:#0b1020; --card:#141b33; --text:#eef2ff; --muted:#94a3b8; --green:#10b981; --amber:#f59e0b; --red:#ef4444; --blue:#3b82f6; --purple:#8b5cf6; }
    * { box-sizing:border-box; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    body { margin:0; padding:12px; background:var(--bg); color:var(--text); }
    .wrap { max-width:740px; margin:0 auto; }
    .card { background:var(--card); border-radius:14px; padding:14px; margin-bottom:12px; border:1px solid #222d52; }
    .hdr { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
    h1 { font-size:1.05rem; margin:0; }
    .sec-title { font-size:0.85rem; font-weight:800; letter-spacing:0.04em; color:#93c5fd; text-transform:uppercase; }
    .pill { padding:4px 10px; border-radius:999px; font-weight:700; font-size:0.75rem; text-transform:uppercase; }
    .pc-ONLINE { background:#064e3b; color:#6ee7b7; }
    .pc-OFFLINE, .pc-SLEEPING_OR_OFFLINE { background:#7f1d1d; color:#fecaca; }
    .pc-NONE { background:#334155; color:#cbd5e1; }
    .badge-pending { background:#7f1d1d; color:#fecaca; padding:4px 9px; border-radius:999px; font-size:0.75rem; font-weight:700; text-decoration:none; }
    .badge-clear { background:#064e3b; color:#6ee7b7; padding:4px 9px; border-radius:999px; font-size:0.75rem; font-weight:700; text-decoration:none; }
    .sse-dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:5px; background:#64748b; }
    .sse-live { background:#10b981; box-shadow:0 0 6px #10b981; }
    .btns { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:10px; }
    .btns-4 { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; margin-top:10px; }
    button { border:none; border-radius:10px; padding:11px 12px; font-size:0.86rem; font-weight:700; color:#fff; cursor:pointer; }
    button:disabled { opacity:0.45; cursor:not-allowed; }
    .b-start { background:var(--green); }
    .b-pause { background:var(--amber); color:#111; }
    .b-resume { background:var(--blue); }
    .b-stop { background:var(--red); }
    .b-purple { background:var(--purple); }
    .b-slate { background:#334155; }
    .grid { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; margin-top:10px; }
    .stat { background:#0e1529; padding:10px; border-radius:10px; text-align:center; }
    .stat .v { font-size:1.05rem; font-weight:800; }
    .stat .k { font-size:0.7rem; color:var(--muted); margin-top:2px; }
    .row { background:#0e1529; border-radius:10px; padding:10px; margin-top:8px; font-size:0.8rem; border:1px solid #1e293b; }
    .cmd { font-family:ui-monospace,Consolas,monospace; background:#070b16; border:1px solid #1e293b; border-radius:8px; padding:7px; margin:6px 0; font-size:0.76rem; color:#93c5fd; white-space:pre-wrap; word-break:break-all; }
    input, textarea, select { width:100%; background:#0b1224; color:#eef2ff; border:1px solid #2b3863; border-radius:8px; padding:8px; font-size:0.84rem; margin-top:4px; }
    .muted { color:var(--muted); font-size:0.78rem; }
    .banner-offline { background:#451a03; border:1px solid #b45309; color:#fde68a; border-radius:10px; padding:10px; font-size:0.8rem; margin-top:8px; }
    .risk-CRITICAL, .risk-HIGH { color:#fca5a5; font-weight:800; }
    .risk-MEDIUM { color:#fcd34d; font-weight:800; }
    .risk-LOW { color:#6ee7b7; font-weight:800; }
    .logs { background:#070b16; border-radius:10px; padding:10px; font-family:ui-monospace,Consolas,monospace; font-size:0.72rem; max-height:170px; overflow-y:auto; white-space:pre-wrap; color:#cbd5e1; }
    @media (max-width:540px) { .grid { grid-template-columns:repeat(2,1fr); } .btns-4 { grid-template-columns:repeat(2,1fr); } }
  </style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="hdr">
      <div>
        <h1>Cloud AI Agent Control Centre</h1>
        <div class="muted" style="margin-top:3px;"><span id="sseDot" class="sse-dot"></span><span id="sseText">Connecting...</span></div>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
        <a id="permBadge" href="#permissions" class="badge-clear">0 Pending</a>
        <span id="pcPill" class="pill pc-NONE">PC: Checking</span>
      </div>
    </div>
    <div id="offlineBanner" class="banner-offline" style="display:none;">
      Your Windows PC is currently offline or sleeping. The Cloud Control Server is online: you can still manage Saved Prompts, Saved Commands, inspect History, and queue tasks to run automatically when your PC reconnects.
    </div>
    <div class="grid">
      <div class="stat"><div id="vCpu" class="v">--</div><div class="k">PC CPU</div></div>
      <div class="stat"><div id="vRam" class="v">--</div><div class="k">PC RAM</div></div>
      <div class="stat"><div id="vBat" class="v">--</div><div class="k">Battery</div></div>
      <div class="stat"><div id="vQueued" class="v">0</div><div class="k">Queued Tasks</div></div>
    </div>
  </div>

  <div class="card">
    <div class="hdr">
      <span class="sec-title">Biometric &amp; Device Security</span>
      <span id="stepUpStatus" class="muted">Checking...</span>
    </div>
    <div class="btns" style="margin-top:8px;">
      <button class="b-purple" onclick="registerPasskey()">Register Phone Passkey</button>
      <button class="b-resume" onclick="verifyBiometric()">Biometric Unlock</button>
    </div>
    <div class="btns" style="margin-top:8px;">
      <button class="b-slate" onclick="revokeSessions()">Revoke All Sessions</button>
      <button class="b-slate" onclick="enableBrowserNotifications()">Enable Notifications</button>
    </div>
    <div id="authMsg" class="muted" style="margin-top:6px;"></div>
  </div>

  <div class="card">
    <div class="hdr">
      <span class="sec-title">One-Tap Agent &amp; PC Power</span>
      <span id="brainStatus" class="muted">BRAIN: --</span>
    </div>
    <button class="b-start" style="width:100%;margin-top:8px;" onclick="oneTapStart()">START AGENT (Default Prompt)</button>
    <button class="b-purple" style="width:100%;margin-top:8px;" onclick="brainControl('start_2_workers')">START 2 ALPHA WORKERS (Parallel)</button>
    <div class="btns-4">
      <button class="b-start" onclick="brainControl('start')">Start</button>
      <button class="b-pause" onclick="brainControl('pause')">Pause</button>
      <button class="b-resume" onclick="brainControl('resume')">Resume</button>
      <button class="b-stop" onclick="brainControl('stop')">Stop</button>
    </div>
    <div class="btns-4" style="margin-top:8px;">
      <button class="b-pause" onclick="powerAction('sleep')">Sleep PC</button>
      <button class="b-resume" onclick="powerAction('restart')">Restart PC</button>
      <button class="b-stop" onclick="powerAction('shutdown')">Shutdown PC</button>
      <button class="b-slate" onclick="loadAll()">Refresh</button>
    </div>
    <div id="powerMsg" class="muted" style="margin-top:6px;"></div>
  </div>

  <div class="card" id="permissions">
    <div class="hdr">
      <span class="sec-title">Permission Requests</span>
      <span id="permStats" class="muted">0 total</span>
    </div>
    <div id="permList"></div>
  </div>

  <div class="card">
    <div class="hdr">
      <span class="sec-title">Prompt Library (Cloud-Persisted)</span>
      <button class="b-slate" style="padding:5px 9px;font-size:0.75rem;" onclick="toggleForm('promptForm')">+ New Prompt</button>
    </div>
    <div id="promptForm" style="display:none;margin-top:8px;">
      <input id="pTitle" placeholder="Prompt title" />
      <select id="pAgent">
        <option value="brain-agent">WorldQuant BRAIN Agent</option>
        <option value="claude-cli">Claude Code CLI</option>
        <option value="powershell-project">Project PowerShell</option>
      </select>
      <input id="pCat" placeholder="Category (e.g. WorldQuant BRAIN)" />
      <textarea id="pContent" rows="3" placeholder="Prompt instructions..."></textarea>
      <button class="b-start" style="width:100%;margin-top:6px;" onclick="savePrompt()">Save Prompt to Cloud</button>
    </div>
    <div id="promptList"></div>
  </div>

  <div class="card">
    <div class="hdr">
      <span class="sec-title">Saved Commands (Cloud-Persisted)</span>
      <button class="b-slate" style="padding:5px 9px;font-size:0.75rem;" onclick="toggleForm('cmdForm')">+ New Command</button>
    </div>
    <div id="cmdForm" style="display:none;margin-top:8px;">
      <input id="cName" placeholder="Command name" />
      <input id="cCat" placeholder="Category (e.g. Verification)" />
      <input id="cCmd" placeholder="Allowlisted workspace command (e.g. node test_permissions.js)" />
      <button class="b-start" style="width:100%;margin-top:6px;" onclick="saveCommand()">Save Command to Cloud</button>
    </div>
    <div id="cmdList"></div>
  </div>

  <div class="card">
    <div class="hdr">
      <span class="sec-title">Task Queue &amp; Execution History</span>
      <span id="taskCount" class="muted">0 tasks</span>
    </div>
    <div id="taskList"></div>
  </div>

  <div class="card">
    <div class="hdr">
      <span class="sec-title">Audit Log</span>
    </div>
    <div id="auditLog" class="logs">Loading...</div>
  </div>
</div>

<script>
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function toggleForm(id) { const el = document.getElementById(id); el.style.display = el.style.display === 'none' ? 'block' : 'none'; }
async function api(url, opts = {}) {
  let res = await fetch(url, { credentials:'same-origin', ...opts, headers:{ 'Content-Type':'application/json', ...(opts.headers||{}) } });
  let data = await res.json().catch(() => ({}));
  if (res.status === 403 && data.code === 'STEP_UP_REQUIRED') {
    const ok = await verifyBiometric();
    if (ok) {
      res = await fetch(url, { credentials:'same-origin', ...opts, headers:{ 'Content-Type':'application/json', ...(opts.headers||{}) } });
      data = await res.json().catch(() => ({}));
    }
  }
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

function b64uToBuf(b64u) {
  const b64 = b64u.replace(/-/g,'+').replace(/_/g,'/') + '='.repeat((4 - b64u.length % 4) % 4);
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;
}
function bufToB64u(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
}

async function registerPasskey() {
  try {
    const opts = await api('/api/auth/webauthn/register/options', { method:'POST', body:'{}' });
    opts.challenge = b64uToBuf(opts.challenge);
    opts.user.id = b64uToBuf(opts.user.id);
    const cred = await navigator.credentials.create({ publicKey: opts });
    await api('/api/auth/webauthn/register/verify', {
      method:'POST',
      body: JSON.stringify({
        challengeId: opts.challengeId,
        id: cred.id,
        rawId: bufToB64u(cred.rawId),
        deviceName: navigator.platform || 'Mobile',
        response: {
          clientDataJSON: bufToB64u(cred.response.clientDataJSON),
          attestationObject: bufToB64u(cred.response.attestationObject),
          publicKey: cred.response.getPublicKey ? bufToB64u(cred.response.getPublicKey()) : null,
          publicKeyAlgorithm: cred.response.getPublicKeyAlgorithm ? cred.response.getPublicKeyAlgorithm() : -7
        }
      })
    });
    document.getElementById('authMsg').textContent = 'Passkey registered and session verified.';
    loadAll();
  } catch (e) { document.getElementById('authMsg').textContent = 'Passkey error: ' + e.message; }
}

async function verifyBiometric() {
  try {
    const opts = await api('/api/auth/webauthn/login/options', { method:'POST', body:'{}' });
    opts.challenge = b64uToBuf(opts.challenge);
    if (opts.allowCredentials) opts.allowCredentials = opts.allowCredentials.map(c => ({ ...c, id: b64uToBuf(c.id) }));
    const asrt = await navigator.credentials.get({ publicKey: opts });
    await api('/api/auth/webauthn/login/verify', {
      method:'POST',
      body: JSON.stringify({
        challengeId: opts.challengeId,
        id: asrt.id,
        rawId: bufToB64u(asrt.rawId),
        response: {
          clientDataJSON: bufToB64u(asrt.response.clientDataJSON),
          authenticatorData: bufToB64u(asrt.response.authenticatorData),
          signature: bufToB64u(asrt.response.signature)
        }
      })
    });
    document.getElementById('authMsg').textContent = 'Biometric step-up verified (3 min window).';
    document.getElementById('stepUpStatus').textContent = 'Biometric Verified (3m)';
    return true;
  } catch (e) { document.getElementById('authMsg').textContent = 'Biometric error: ' + e.message; return false; }
}

async function revokeSessions() {
  await api('/api/auth/devices/revoke', { method:'POST', body: JSON.stringify({ all: true }) });
  document.getElementById('authMsg').textContent = 'All device sessions revoked.';
}

async function enableBrowserNotifications() {
  if ('Notification' in window) {
    const perm = await Notification.requestPermission();
    document.getElementById('authMsg').textContent = 'Notification permission: ' + perm;
  }
}

function renderStatus(data) {
  const pc = data.primaryAgent;
  const pill = document.getElementById('pcPill');
  const banner = document.getElementById('offlineBanner');
  if (!pc) {
    pill.className = 'pill pc-NONE';
    pill.textContent = 'PC: Not Paired';
    banner.style.display = 'block';
  } else if (pc.online) {
    pill.className = 'pill pc-ONLINE';
    pill.textContent = 'PC: ONLINE (' + pc.hostname + ')';
    banner.style.display = 'none';
  } else {
    pill.className = 'pill pc-OFFLINE';
    pill.textContent = 'PC: ' + pc.connectionState + ' (' + (pc.lastSeenAgeSec || '?') + 's ago)';
    banner.style.display = 'block';
  }
  const tel = pc && pc.telemetry ? pc.telemetry : null;
  document.getElementById('vCpu').textContent = tel && tel.cpu ? (tel.cpu.usagePct + '%') : '--';
  document.getElementById('vRam').textContent = tel && tel.ram ? (tel.ram.usagePct + '%') : '--';
  document.getElementById('vBat').textContent = tel && tel.battery && tel.battery.percent != null ? (tel.battery.percent + '%') : '--';
  document.getElementById('vQueued').textContent = (data.tasks && data.tasks.queuedCount) || 0;
  document.getElementById('brainStatus').textContent = pc && pc.brainStatus ? ('BRAIN: ' + pc.brainStatus.status) : 'BRAIN: --';
}

function renderPermissions(snap) {
  const badge = document.getElementById('permBadge');
  badge.textContent = (snap.pendingCount || 0) + ' Pending';
  badge.className = snap.pendingCount > 0 ? 'badge-pending' : 'badge-clear';
  document.getElementById('permStats').textContent = snap.stats ? (snap.stats.total + ' total / ' + snap.stats.approved + ' approved') : '';
  const el = document.getElementById('permList');
  if (!snap.requests || snap.requests.length === 0) {
    el.innerHTML = '<div class="muted" style="margin-top:8px;">No permission requests yet.</div>';
    return;
  }
  el.innerHTML = snap.requests.slice(0, 12).map(r => {
    const btns = r.status === 'PENDING' ? \`
      <div class="btns" style="margin-top:6px;">
        <button class="b-start" onclick="decidePerm('\${r.requestId}','allow_once')">Allow Once</button>
        <button class="b-resume" onclick="decidePerm('\${r.requestId}','allow_session')">Allow Session</button>
      </div>
      <button class="b-stop" style="width:100%;margin-top:6px;" onclick="decidePerm('\${r.requestId}','deny')">Deny</button>\` : '';
    return \`<div class="row">
      <div class="hdr"><strong>\${esc(r.agentName)}</strong><span class="risk-\${esc(r.riskLevel)}">\${esc(r.riskLevel)} | \${esc(r.status)}</span></div>
      <div class="cmd">\${esc(r.command)}</div>
      <div class="muted">Scope: \${esc(r.scope)} | Impact: \${esc(r.impact)}</div>
      \${btns}
    </div>\`;
  }).join('');
}

function renderPrompts(list) {
  document.getElementById('promptList').innerHTML = list.map(p => \`<div class="row">
    <div class="hdr"><strong>\${esc(p.title)}</strong><span class="muted">\${esc(p.targetAgent)} v\${p.version}</span></div>
    <div class="muted" style="margin-top:4px;">\${esc(p.content)}</div>
    <div class="btns" style="margin-top:6px;">
      <button class="b-start" onclick="runPrompt('\${p.id}')">Run / Queue</button>
      <button class="b-stop" onclick="delPrompt('\${p.id}')">Delete</button>
    </div>
  </div>\`).join('');
}

function renderCommands(list) {
  document.getElementById('cmdList').innerHTML = list.map(c => \`<div class="row">
    <div class="hdr"><strong>\${esc(c.name)}</strong><span class="muted">\${esc(c.category)} | \${esc(c.riskLevel)}</span></div>
    <div class="cmd">\${esc(c.command)}</div>
    <div class="btns" style="margin-top:6px;">
      <button class="b-start" onclick="runCommand('\${c.id}')">Run / Queue</button>
      <button class="b-stop" onclick="delCommand('\${c.id}')">Delete</button>
    </div>
  </div>\`).join('');
}

function renderTasks(snap) {
  document.getElementById('taskCount').textContent = (snap.tasks ? snap.tasks.length : 0) + ' recent';
  document.getElementById('taskList').innerHTML = (snap.tasks || []).slice(0, 15).map(t => \`<div class="row">
    <div class="hdr"><strong>\${esc(t.kind)} (\${esc(t.agent)})</strong><span class="muted">\${esc(t.status)}</span></div>
    \${t.command ? '<div class="cmd">' + esc(t.command) + '</div>' : ''}
    \${t.outputTail && t.outputTail.length ? '<div class="logs" style="margin-top:6px;">' + esc(t.outputTail.slice(-8).join('\\n')) + '</div>' : ''}
    \${['QUEUED','DISPATCHED','RUNNING'].includes(t.status) ? '<button class="b-stop" style="width:100%;margin-top:6px;" onclick="cancelTask(\\'' + t.id + '\\')">Cancel / Stop</button>' : ''}
  </div>\`).join('') || '<div class="muted" style="margin-top:8px;">No tasks yet.</div>';
}

async function oneTapStart() {
  try {
    const r = await api('/api/agent/one-tap-start', { method:'POST', body:'{}' });
    document.getElementById('powerMsg').textContent = r.message || 'Task queued!';
    loadAll();
  } catch (e) { document.getElementById('powerMsg').textContent = e.message; }
}
async function brainControl(action) {
  try {
    const r = await api('/api/brain/' + action, { method:'POST', body:'{}' });
    document.getElementById('powerMsg').textContent = r.message || ('Queued ' + action);
    loadAll();
  } catch (e) { document.getElementById('powerMsg').textContent = e.message; }
}
async function powerAction(action) {
  try {
    const r = await api('/api/system/power', { method:'POST', body: JSON.stringify({ action }) });
    document.getElementById('powerMsg').textContent = r.message || ('Power action queued: ' + action);
    loadAll();
  } catch (e) { document.getElementById('powerMsg').textContent = e.message; }
}
async function decidePerm(id, decision) {
  try {
    await api('/api/permissions/' + id + '/decide', { method:'POST', body: JSON.stringify({ decision }) });
    loadAll();
  } catch (e) { alert(e.message); }
}
async function savePrompt() {
  await api('/api/prompts', { method:'POST', body: JSON.stringify({
    title: document.getElementById('pTitle').value,
    targetAgent: document.getElementById('pAgent').value,
    category: document.getElementById('pCat').value || 'General',
    content: document.getElementById('pContent').value
  })});
  toggleForm('promptForm');
  loadAll();
}
async function runPrompt(id) {
  const r = await api('/api/prompts/' + id + '/run', { method:'POST', body:'{}' });
  document.getElementById('powerMsg').textContent = r.message || 'Queued!';
  loadAll();
}
async function delPrompt(id) { await api('/api/prompts/' + id, { method:'DELETE' }); loadAll(); }
async function saveCommand() {
  await api('/api/commands', { method:'POST', body: JSON.stringify({
    name: document.getElementById('cName').value,
    category: document.getElementById('cCat').value || 'General',
    command: document.getElementById('cCmd').value
  })});
  toggleForm('cmdForm');
  loadAll();
}
async function runCommand(id) {
  const r = await api('/api/commands/' + id + '/run', { method:'POST', body:'{}' });
  document.getElementById('powerMsg').textContent = r.message || 'Command queued!';
  loadAll();
}
async function delCommand(id) { await api('/api/commands/' + id, { method:'DELETE' }); loadAll(); }
async function cancelTask(id) { await api('/api/tasks/' + id + '/cancel', { method:'POST', body:'{}' }); loadAll(); }

async function loadAll() {
  try {
    const [st, pr, cm, au] = await Promise.all([
      api('/api/status'),
      api('/api/prompts'),
      api('/api/commands'),
      api('/api/audit')
    ]);
    renderStatus(st);
    renderPermissions(st.permissions);
    renderTasks(st.tasks);
    renderPrompts(pr.prompts || []);
    renderCommands(cm.commands || []);
    document.getElementById('auditLog').textContent = (au.entries || []).map(e => e.ts + ' ' + e.event + ' ' + JSON.stringify(e)).join('\\n');
  } catch (e) {}
}

function connectSse() {
  const es = new EventSource('/api/events');
  es.onopen = () => {
    document.getElementById('sseDot').classList.add('sse-live');
    document.getElementById('sseText').textContent = 'Live Cloud SSE Connected';
  };
  es.onerror = () => {
    document.getElementById('sseDot').classList.remove('sse-live');
    document.getElementById('sseText').textContent = 'Reconnecting Cloud SSE...';
  };
  es.addEventListener('status', e => renderStatus(JSON.parse(e.data)));
  es.addEventListener('permissions', e => renderPermissions(JSON.parse(e.data)));
  es.addEventListener('tasks', e => renderTasks(JSON.parse(e.data)));
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
loadAll();
connectSse();
setInterval(loadAll, 15000);
</script>
</body>
</html>`;

function createCloudServer(opts = {}) {
  const dataDir = opts.dataDir || process.env.CLOUD_DATA_DIR || path.join(__dirname, 'cloud_data');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  const password = readOrCreateSecret(path.join(dataDir, 'dashboard_password.txt'), opts.password || process.env.DASHBOARD_PASSWORD, 12);
  const agentToken = readOrCreateSecret(path.join(dataDir, 'agent_token.txt'), opts.agentToken || process.env.AGENT_TOKEN, 24);
  const requireStepUpForSensitive = opts.requireStepUp !== undefined
    ? opts.requireStepUp
    : process.env.DISABLE_STEP_UP !== '1';

  const auth = new AuthManager({
    devicesFile: path.join(dataDir, 'trusted_devices.json'),
    auditFile: path.join(dataDir, 'auth_audit.log')
  });
  const prompts = new PromptLibrary({ file: path.join(dataDir, 'prompt_library.json') });
  const pm = new PermissionManager({
    storeFile: path.join(dataDir, 'permission_history.json'),
    auditFile: path.join(dataDir, 'permission_audit.log')
  });
  const store = new CloudStore({ dataDir, onlineThresholdMs: opts.onlineThresholdMs || 30000 });
  const agentVerifier = new AgentAuthVerifier(agentToken);

  const sseClients = new Set();
  const agentWaiters = new Map(); // agentId -> Set<res>

  function broadcastSse(event, payload) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try { res.write(msg); } catch (e) { sseClients.delete(res); }
    }
  }

  function wakeAgentPollers(agentId) {
    const waiters = agentWaiters.get(agentId);
    if (!waiters || waiters.size === 0) return;
    const tasks = store.claimPendingTasks(agentId);
    if (tasks.length === 0) return;
    for (const waiterRes of waiters) {
      try {
        waiterRes.writeHead(200, { 'Content-Type': 'application/json' });
        waiterRes.end(JSON.stringify({ ok: true, tasks }));
      } catch (e) {}
    }
    waiters.clear();
  }

  function enqueueAndWake(spec) {
    const task = store.enqueueTask(spec);
    wakeAgentPollers(task.targetAgentId);
    broadcastSse('tasks', store.getTasksSnapshot());
    return task;
  }

  function buildStatusPayload() {
    return {
      mode: 'cloud-control-server',
      primaryAgent: store.getPrimaryAgent(),
      agents: store.listAgents(),
      permissions: pm.getSnapshot(),
      tasks: store.getTasksSnapshot()
    };
  }

  pm.on('request_created', () => broadcastSse('permissions', pm.getSnapshot()));
  pm.on('request_updated', () => broadcastSse('permissions', pm.getSnapshot()));
  const statusTimer = setInterval(() => broadcastSse('status', buildStatusPayload()), 5000);

  function requireStepUp(req, res) {
    if (!requireStepUpForSensitive || !auth.hasRegisteredDevices()) return true;
    const cookies = parseCookies(req);
    const tok = req.headers['x-session-token'] || cookies.brain_sess;
    if (!tok || !auth.hasFreshStepUp(tok)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'STEP_UP_REQUIRED', error: 'Fresh biometric verification required' }));
      return false;
    }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const [url, qs] = (req.url || '/').split('?');

    // Health check for Render / Fly.io / Railway / Docker
    if (req.method === 'GET' && url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode: 'cloud-control-server', uptimeSec: Math.round(process.uptime()) }));
      return;
    }

    // --- AGENT RELAY ENDPOINTS (HMAC-SHA256 authenticated) ---
    if (url.startsWith('/api/agent/') && !url.startsWith('/api/agent/one-tap-start')) {
      const rawBody = req.method === 'POST' ? await readRawBody(req).catch(() => '') : '';
      const v = agentVerifier.verify(req, url, rawBody);
      if (!v.ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: v.error }));
        return;
      }

      let body = {};
      if (rawBody) {
        try { body = JSON.parse(rawBody); } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
          return;
        }
      }

      if (req.method === 'POST' && url === '/api/agent/register') {
        const agent = store.registerAgent({ ...body, agentId: v.agentId });
        broadcastSse('status', buildStatusPayload());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, agent }));
        return;
      }

      if (req.method === 'POST' && url === '/api/agent/heartbeat') {
        const agent = store.heartbeatAgent(v.agentId, body);
        const pendingTasks = store.claimPendingTasks(v.agentId);
        broadcastSse('status', buildStatusPayload());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, agent, tasks: pendingTasks }));
        return;
      }

      if (req.method === 'GET' && url === '/api/agent/poll') {
        store.heartbeatAgent(v.agentId, {});
        const immediate = store.claimPendingTasks(v.agentId);
        if (immediate.length > 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, tasks: immediate }));
          return;
        }
        if (!agentWaiters.has(v.agentId)) agentWaiters.set(v.agentId, new Set());
        const waiters = agentWaiters.get(v.agentId);
        waiters.add(res);
        const timer = setTimeout(() => {
          if (waiters.has(res)) {
            waiters.delete(res);
            try {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, tasks: [] }));
            } catch (e) {}
          }
        }, 20000);
        req.on('close', () => {
          clearTimeout(timer);
          waiters.delete(res);
        });
        return;
      }

      if (req.method === 'POST' && url === '/api/agent/task-update') {
        const updated = store.updateTaskFromAgent(body.taskId, body);
        broadcastSse('tasks', store.getTasksSnapshot());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, task: updated }));
        return;
      }

      if (req.method === 'POST' && url === '/api/agent/permission-request') {
        const created = pm.createRequest({
          agentName: body.agentName || v.agentId,
          command: body.command,
          cwd: body.cwd || '',
          reason: body.reason || 'Remote agent permission check',
          scope: body.scope || 'command:execute',
          impact: body.impact || 'Executes workspace operation',
          riskLevel: String(body.riskLevel || 'medium').toLowerCase(),
          ttlMs: body.ttlMs || 300000
        });
        const reqObj = created.request || created;
        store.addNotification({
          type: 'permission',
          title: 'Permission Requested',
          message: `${reqObj.agentName}: ${reqObj.command}`,
          targetUrl: '/#permissions',
          agentId: v.agentId
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, request: reqObj }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unknown agent endpoint' }));
      return;
    }

    // --- USER / PHONE DASHBOARD ENDPOINTS ---
    const ip = req.socket?.remoteAddress || 'unknown';
    if (!auth.checkRateLimit(ip, 200)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
      return;
    }

    if (!isUserAuthorized(req, password, auth)) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="Cloud Control Centre"',
        'Content-Type': 'application/json'
      });
      res.end(JSON.stringify({ error: 'Authentication required' }));
      return;
    }

    const hostHeader = req.headers.host || '127.0.0.1:3000';
    const rpId = hostHeader.split(':')[0];
    const isHttps = req.headers['x-forwarded-proto'] === 'https' || /\.(onrender\.com|fly\.dev|up\.railway\.app|lhr\.life)$/i.test(rpId);
    const origin = `${isHttps ? 'https' : 'http'}://${hostHeader}`;

    if (req.method === 'GET' && url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(CLOUD_HTML);
      return;
    }

    if (req.method === 'GET' && url === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(CLOUD_SW_JS);
      return;
    }

    if (req.method === 'GET' && url === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      sseClients.add(res);
      res.write(`event: status\ndata: ${JSON.stringify(buildStatusPayload())}\n\n`);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'GET' && url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(buildStatusPayload()));
      return;
    }

    if (req.method === 'GET' && url === '/api/audit') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entries: store.readAudit(40) }));
      return;
    }

    // --- WEBAUTHN ---
    if (req.method === 'POST' && url === '/api/auth/webauthn/register/options') {
      const o = auth.createRegistrationOptions({ rpId, origin });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(o));
      return;
    }
    if (req.method === 'POST' && url === '/api/auth/webauthn/register/verify') {
      try {
        const body = JSON.parse(await readRawBody(req) || '{}');
        const out = auth.verifyRegistration({ ...body, expectedRpId: rpId, expectedOrigin: origin });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': `brain_sess=${encodeURIComponent(out.session.token)}; HttpOnly; Path=/; SameSite=Lax`
        });
        res.end(JSON.stringify({ ok: true, device: out.device, session: out.session }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }
    if (req.method === 'POST' && url === '/api/auth/webauthn/login/options') {
      try {
        const o = auth.createAuthenticationOptions(rpId, origin);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(o));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }
    if (req.method === 'POST' && url === '/api/auth/webauthn/login/verify') {
      try {
        const body = JSON.parse(await readRawBody(req) || '{}');
        const out = auth.verifyAuthentication({ ...body, expectedRpId: rpId, expectedOrigin: origin });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': `brain_sess=${encodeURIComponent(out.session.token)}; HttpOnly; Path=/; SameSite=Lax`
        });
        res.end(JSON.stringify({ ok: true, session: out.session, freshStepUp: true }));
      } catch (e) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }
    if (req.method === 'POST' && url === '/api/auth/devices/revoke') {
      const body = JSON.parse(await readRawBody(req) || '{}');
      const revoked = auth.revokeDeviceOrSessions(body.all ? null : body.deviceId);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'brain_sess=; HttpOnly; Path=/; Max-Age=0' });
      res.end(JSON.stringify({ ok: true, revoked }));
      return;
    }

    // --- PROMPTS ---
    if (req.method === 'GET' && url === '/api/prompts') {
      const params = new URLSearchParams(qs || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, prompts: prompts.list({ q: params.get('q') || '', category: params.get('category') || '' }) }));
      return;
    }
    if (req.method === 'POST' && url === '/api/prompts') {
      try {
        const body = JSON.parse(await readRawBody(req) || '{}');
        const created = prompts.create(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, prompt: created }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }
    const prRunMatch = url.match(/^\/api\/prompts\/([^/]+)\/run$/);
    if (req.method === 'POST' && prRunMatch) {
      if (!requireStepUp(req, res)) return;
      const p = prompts.getById(prRunMatch[1]);
      if (!p) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Prompt not found' }));
        return;
      }
      prompts.markRun(p.id);
      const task = enqueueAndWake({
        kind: 'run_task',
        agent: p.targetAgent || 'brain-agent',
        prompt: p.content,
        cwd: p.projectDir || null
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, task, message: `Task queued/dispatched for ${p.title}` }));
      return;
    }
    const prIdMatch = url.match(/^\/api\/prompts\/([^/]+)$/);
    if (req.method === 'DELETE' && prIdMatch) {
      try {
        prompts.delete(prIdMatch[1]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }

    // --- SAVED COMMANDS ---
    if (req.method === 'GET' && url === '/api/commands') {
      const params = new URLSearchParams(qs || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, commands: store.listCommands({ q: params.get('q') || '', category: params.get('category') || '' }) }));
      return;
    }
    if (req.method === 'POST' && url === '/api/commands') {
      try {
        const body = JSON.parse(await readRawBody(req) || '{}');
        const created = store.createCommand(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, command: created }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }
    const cmdRunMatch = url.match(/^\/api\/commands\/([^/]+)\/run$/);
    if (req.method === 'POST' && cmdRunMatch) {
      if (!requireStepUp(req, res)) return;
      const cmd = store.listCommands().find(c => c.id === cmdRunMatch[1]);
      if (!cmd) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Saved command not found' }));
        return;
      }
      store.updateCommand(cmd.id, {});
      const task = enqueueAndWake({
        kind: 'run_task',
        agent: cmd.agent || 'powershell-project',
        command: cmd.command
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, task, message: `Command "${cmd.name}" queued/dispatched` }));
      return;
    }
    const cmdIdMatch = url.match(/^\/api\/commands\/([^/]+)$/);
    if (req.method === 'DELETE' && cmdIdMatch) {
      try {
        store.deleteCommand(cmdIdMatch[1]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }

    // --- ONE-TAP START, BRAIN CONTROL & POWER ---
    if (req.method === 'POST' && url === '/api/agent/one-tap-start') {
      if (!requireStepUp(req, res)) return;
      const def = prompts.getDefault();
      if (!def) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'No default prompt configured' }));
        return;
      }
      const task = enqueueAndWake({
        kind: 'run_task',
        agent: def.targetAgent || 'brain-agent',
        prompt: def.content
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, task, message: `Queued/dispatched default prompt: ${def.title}` }));
      return;
    }

    const brainMatch = url.match(/^\/api\/brain\/(start|pause|resume|stop|start_2_workers)$/);
    if (req.method === 'POST' && brainMatch) {
      if (!requireStepUp(req, res)) return;
      const action = brainMatch[1];
      const task = enqueueAndWake({ kind: 'brain_control', agent: 'brain-agent', payload: { action } });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, task, message: `BRAIN action "${action}" queued/dispatched` }));
      return;
    }

    if (req.method === 'POST' && url === '/api/system/power') {
      if (!requireStepUp(req, res)) return;
      const body = JSON.parse(await readRawBody(req) || '{}');
      const action = String(body.action || '').toLowerCase();
      if (!['sleep', 'restart', 'shutdown', 'wake'].includes(action)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unsupported power action' }));
        return;
      }
      const primary = store.getPrimaryAgent();
      if (primary) store.markAgentPowerAction(primary.agentId, action);
      const task = enqueueAndWake({ kind: 'power', agent: 'system-power', payload: { action } });
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, task, message: `Power action "${action}" queued for PC` }));
      return;
    }

    // --- TASKS & PERMISSIONS ---
    const cancelMatch = url.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      try {
        const task = store.cancelTask(cancelMatch[1]);
        broadcastSse('tasks', store.getTasksSnapshot());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, task }));
      } catch (e) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }

    const permDecideMatch = url.match(/^\/api\/permissions\/([^/]+)\/decide$/);
    if (req.method === 'POST' && permDecideMatch) {
      if (!requireStepUp(req, res)) return;
      try {
        const body = JSON.parse(await readRawBody(req) || '{}');
        const decision = String(body.decision || '').toLowerCase();
        const result = pm.decideRequest(permDecideMatch[1], decision, { actor: 'phone-cloud-user' });
        if (!result.ok) {
          res.writeHead(result.code || 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: result.error }));
          return;
        }
        const updated = result.request;
        enqueueAndWake({
          kind: 'permission_decision',
          agent: 'permission-relay',
          payload: {
            requestId: updated.requestId,
            decision,
            status: updated.status,
            command: updated.command,
            scope: updated.scope
          }
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, request: updated }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.on('close', () => {
    clearInterval(statusTimer);
    pm.close();
  });

  return { server, store, pm, auth, prompts, agentToken, password };
}

if (require.main === module) {
  const port = parseInt(process.env.PORT || '3000', 10);
  const host = process.env.HOST || '0.0.0.0';
  const { server, password, agentToken } = createCloudServer();
  server.listen(port, host, () => {
    console.log('================================================================');
    console.log(`Always-Available Cloud Control Server listening on ${host}:${port}`);
    console.log(`Dashboard Password : ${process.env.DASHBOARD_PASSWORD ? '(from env)' : password}`);
    console.log(`Windows Agent Token: ${process.env.AGENT_TOKEN ? '(from env)' : agentToken}`);
    console.log('================================================================');
  });
}

module.exports = { createCloudServer };
