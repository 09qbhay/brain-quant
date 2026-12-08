// ==============================================================================
// PERMISSION MANAGER (Cryptographic Binding, Replay Protection, Audit & State)
// ==============================================================================
// Manages project-level command & automation permission requests, scoped session
// grants, persistent history, expiration, audit logging, and real-time events.
// Note: Governs this project's command execution layer only; does NOT bypass or
// intercept native AI agent / OS / IDE sandbox permission prompts.
// ==============================================================================

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const STATE_FILE = path.join(__dirname, 'permissions_state.json');
const AUDIT_LOG_FILE = path.join(__dirname, 'permissions_audit.log');

const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

const CRITICAL_PATTERNS = [
  /\brm\s+-rf\b/i,
  /\bdel\s+\/s\b/i,
  /\brmdir\s+\/s\b/i,
  /\bformat\s+[a-z]:/i,
  /\bshutdown\b/i,
  /\breg\s+delete\b/i,
  /powershell\s+.*-enc/i,
  /\bInvoke-Expression\b|\biex\b/i,
  /\bcurl\b.*\|\s*(sh|bash|powershell)/i,
  /dashboard_password\.txt/i
];

const HIGH_PATTERNS = [
  /\bgit\s+push\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bnpm\s+publish\b/i,
  /\bdocker\s+rm\b/i,
  /\btaskkill\b/i,
  /\bStop-Process\b/i,
  /\bSUBMIT\b/i
];

function computeCommandHash(command, cwd, scope) {
  return crypto
    .createHash('sha256')
    .update(`${String(command || '')}\0${String(cwd || '')}\0${String(scope || 'command:exec')}`)
    .digest('hex');
}

function classifyRisk(command, requestedRisk) {
  const cmd = String(command || '');
  for (const re of CRITICAL_PATTERNS) {
    if (re.test(cmd)) return 'critical';
  }
  for (const re of HIGH_PATTERNS) {
    if (re.test(cmd)) return requestedRisk === 'critical' ? 'critical' : 'high';
  }
  if (['low', 'medium', 'high', 'critical'].includes(requestedRisk)) {
    return requestedRisk;
  }
  return 'medium';
}

function sanitizeForTelegram(req) {
  // Never expose credentials, tokens, or full raw command strings externally
  return [
    `🔐 Permission Request (${req.riskLevel.toUpperCase()})`,
    `ID: ${req.requestId}`,
    `Agent: ${req.agentName}`,
    `Scope: ${req.scope}`,
    `Reason: ${req.reason}`,
    `Expires: ${new Date(req.expiresAt).toLocaleTimeString()}`
  ].join('\n');
}

function sendTelegramNotification(req, dashboardUrl) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;

  const linkLine = dashboardUrl ? `\nOpen: ${dashboardUrl}/?perm=${encodeURIComponent(req.requestId)}#permissions` : '';
  const payload = JSON.stringify({
    chat_id: chatId,
    text: sanitizeForTelegram(req) + linkLine,
    disable_web_page_preview: true
  });

  const options = {
    hostname: 'api.telegram.org',
    path: `/bot${token}/sendMessage`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload)
    }
  };

  const r = https.request(options, () => {});
  r.on('error', () => {});
  r.write(payload);
  r.end();
}

class PermissionManager extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.stateFile = opts.stateFile || STATE_FILE;
    this.auditFile = opts.auditFile || AUDIT_LOG_FILE;
    this.state = { requests: [], sessionGrants: [] };
    this._load();
    this._recoverInterrupted();
    this._expiryTimer = setInterval(() => this.expireStaleRequests(), 2000);
    if (this._expiryTimer.unref) this._expiryTimer.unref();
  }

  _load() {
    try {
      if (fs.existsSync(this.stateFile)) {
        const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        this.state = {
          requests: Array.isArray(raw.requests) ? raw.requests : [],
          sessionGrants: Array.isArray(raw.sessionGrants) ? raw.sessionGrants : []
        };
      }
    } catch (e) {
      this.state = { requests: [], sessionGrants: [] };
    }
  }

  _save() {
    // Keep last 500 requests to bound file size cleanly
    if (this.state.requests.length > 500) {
      this.state.requests = this.state.requests.slice(-500);
    }
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFile);
  }

  _audit(eventType, details = {}) {
    const entry = {
      ts: new Date().toISOString(),
      eventType,
      ...details
    };
    try {
      fs.appendFileSync(this.auditFile, JSON.stringify(entry) + '\n', 'utf8');
    } catch (e) {}
  }

  _recoverInterrupted() {
    // On restart, any request stuck in EXECUTING cannot safely auto-re-run without
    // risking duplicate execution; mark as FAILED_INTERRUPTED so user sees exact state.
    let changed = false;
    for (const r of this.state.requests) {
      if (r.status === 'EXECUTING') {
        r.status = 'FAILED';
        r.execution = r.execution || {};
        r.execution.error = 'Interrupted by server/process restart before completion (not re-executed to prevent duplicates).';
        r.execution.finishedAt = new Date().toISOString();
        this._audit('EXECUTION_INTERRUPTED_ON_RESTART', { requestId: r.requestId });
        changed = true;
      }
    }
    if (changed) this._save();
  }

  reloadFromDisk() {
    this._load();
  }

  getStats() {
    const stats = { total: 0, pending: 0, approved: 0, denied: 0, expired: 0, cancelled: 0, executing: 0, completed: 0, failed: 0 };
    for (const r of this.state.requests) {
      stats.total++;
      if (r.status === 'PENDING') stats.pending++;
      else if (r.status === 'APPROVED_ONCE' || r.status === 'APPROVED_SESSION') stats.approved++;
      else if (r.status === 'DENIED') stats.denied++;
      else if (r.status === 'EXPIRED') stats.expired++;
      else if (r.status === 'CANCELLED') stats.cancelled++;
      else if (r.status === 'EXECUTING') { stats.approved++; stats.executing++; }
      else if (r.status === 'COMPLETED') { stats.approved++; stats.completed++; }
      else if (r.status === 'FAILED') { stats.approved++; stats.failed++; }
    }
    return stats;
  }

  getSnapshot(auditLimit = 30) {
    this.expireStaleRequests();
    let auditTail = [];
    try {
      if (fs.existsSync(this.auditFile)) {
        const lines = fs.readFileSync(this.auditFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
        auditTail = lines.slice(-auditLimit).map(l => {
          try { return JSON.parse(l); } catch (e) { return { raw: l }; }
        }).reverse();
      }
    } catch (e) {}

    const now = Date.now();
    const activeGrants = this.state.sessionGrants.filter(g => !g.revoked && g.expiresAt > now);

    return {
      stats: this.getStats(),
      requests: [...this.state.requests].reverse(),
      sessionGrants: activeGrants,
      auditTail,
      nativeCompatibility: {
        supported: false,
        layer: 'Project Command & Automation Layer (command_runner.js / /api/permissions)',
        note: 'Native AI IDE/OS host terminal permission prompts cannot be intercepted or bypassed remotely; this system governs project-level automation and dashboard command execution.'
      }
    };
  }

  findActiveSessionGrant(commandHash, scope, agentName) {
    const now = Date.now();
    return this.state.sessionGrants.find(g =>
      !g.revoked &&
      g.expiresAt > now &&
      g.commandHash === commandHash &&
      g.scope === scope &&
      g.agentName === agentName
    ) || null;
  }

  createRequest({
    agentName = 'BRAIN-Agent',
    command,
    cwd = process.cwd(),
    reason = 'Execute project operation',
    scope = 'command:exec',
    impact = 'Executes a scoped command inside the project workspace',
    riskLevel = 'medium',
    ttlMs = DEFAULT_TTL_MS,
    dedupeKey = null,
    dashboardUrl = null
  }) {
    if (!command || typeof command !== 'string' || !command.trim()) {
      throw new Error('Exact terminal command is required');
    }

    this.expireStaleRequests();

    if (dedupeKey) {
      const existing = this.state.requests.find(r =>
        r.dedupeKey === dedupeKey && (r.status === 'PENDING' || r.status === 'EXECUTING')
      );
      if (existing) {
        return { request: existing, deduplicated: true };
      }
    }

    const effectiveRisk = classifyRisk(command, riskLevel);
    const commandHash = computeCommandHash(command, cwd, scope);
    const now = Date.now();

    // Check if an explicit scoped session grant already covers this exact (commandHash, scope, agentName)
    if (effectiveRisk !== 'critical') {
      const grant = this.findActiveSessionGrant(commandHash, scope, agentName);
      if (grant) {
        const autoReq = {
          requestId: crypto.randomUUID(),
          agentName,
          command,
          commandHash,
          cwd,
          reason,
          scope,
          impact,
          riskLevel: effectiveRisk,
          createdAt: now,
          expiresAt: now + ttlMs,
          decidedAt: now,
          decidedBy: `session_grant:${grant.grantId}`,
          status: 'APPROVED_SESSION',
          sessionGrantId: grant.grantId,
          decisionToken: crypto.randomBytes(16).toString('hex'),
          executedOnce: false,
          dedupeKey,
          execution: null
        };
        this.state.requests.push(autoReq);
        this._save();
        this._audit('AUTO_APPROVED_BY_SCOPED_SESSION', {
          requestId: autoReq.requestId,
          grantId: grant.grantId,
          agentName,
          scope,
          commandHash
        });
        this.emit('request_created', autoReq);
        return { request: autoReq, autoApproved: true };
      }
    }

    const req = {
      requestId: crypto.randomUUID(),
      agentName,
      command,
      commandHash,
      cwd,
      reason,
      scope,
      impact,
      riskLevel: effectiveRisk,
      createdAt: now,
      expiresAt: now + Math.max(5000, Number(ttlMs) || DEFAULT_TTL_MS),
      decidedAt: null,
      decidedBy: null,
      status: 'PENDING',
      sessionGrantId: null,
      decisionToken: null,
      executedOnce: false,
      dedupeKey,
      execution: null
    };

    this.state.requests.push(req);
    this._save();
    this._audit('REQUEST_CREATED', {
      requestId: req.requestId,
      agentName,
      scope,
      riskLevel: effectiveRisk,
      commandHash
    });

    sendTelegramNotification(req, dashboardUrl);
    this.emit('request_created', req);
    return { request: req, autoApproved: false };
  }

  getRequest(requestId) {
    return this.state.requests.find(r => r.requestId === requestId) || null;
  }

  decideRequest(requestId, decision, { actor = 'mobile-dashboard', expectedCommandHash = null } = {}) {
    this.expireStaleRequests();
    const req = this.getRequest(requestId);
    if (!req) {
      return { ok: false, code: 404, error: 'Permission request not found' };
    }

    // Command & scope cryptographic binding check
    const recomputedHash = computeCommandHash(req.command, req.cwd, req.scope);
    if (recomputedHash !== req.commandHash || (expectedCommandHash && expectedCommandHash !== req.commandHash)) {
      this._audit('HASH_MISMATCH_BLOCKED', { requestId, actor });
      return { ok: false, code: 409, error: 'Command or scope changed since request creation; new approval required.' };
    }

    if (req.status !== 'PENDING') {
      this._audit('REPLAY_BLOCKED', { requestId, currentStatus: req.status, attemptedDecision: decision, actor });
      return { ok: false, code: 409, error: `Request already finalized (${req.status}). Duplicate/replay decision rejected.` };
    }

    if (Date.now() > req.expiresAt) {
      req.status = 'EXPIRED';
      this._save();
      this._audit('REQUEST_EXPIRED', { requestId });
      this.emit('request_updated', req);
      return { ok: false, code: 410, error: 'Permission request has expired' };
    }

    if (!['allow_once', 'allow_session', 'deny'].includes(decision)) {
      return { ok: false, code: 400, error: 'Invalid decision; expected allow_once, allow_session, or deny' };
    }

    if (decision === 'allow_session' && req.riskLevel === 'critical') {
      return { ok: false, code: 403, error: 'Session-level approval is forbidden for critical-risk commands; use Allow Once.' };
    }

    req.decidedAt = Date.now();
    req.decidedBy = actor;
    req.decisionToken = crypto.randomBytes(16).toString('hex');

    if (decision === 'deny') {
      req.status = 'DENIED';
      this._save();
      this._audit('REQUEST_DENIED', { requestId, actor, commandHash: req.commandHash });
      this.emit('request_updated', req);
      return { ok: true, request: req };
    }

    if (decision === 'allow_session') {
      const grant = {
        grantId: crypto.randomUUID(),
        agentName: req.agentName,
        scope: req.scope,
        commandHash: req.commandHash,
        commandPreview: req.command.slice(0, 80),
        createdAt: Date.now(),
        expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
        revoked: false
      };
      this.state.sessionGrants.push(grant);
      req.sessionGrantId = grant.grantId;
      req.status = 'APPROVED_SESSION';
      this._save();
      this._audit('REQUEST_APPROVED_SESSION', { requestId, grantId: grant.grantId, actor, scope: req.scope });
      this.emit('request_updated', req);
      return { ok: true, request: req, grant };
    }

    req.status = 'APPROVED_ONCE';
    this._save();
    this._audit('REQUEST_APPROVED_ONCE', { requestId, actor, commandHash: req.commandHash });
    this.emit('request_updated', req);
    return { ok: true, request: req };
  }

  cancelRequest(requestId, actor = 'system') {
    const req = this.getRequest(requestId);
    if (!req) return { ok: false, code: 404, error: 'Not found' };
    if (req.status !== 'PENDING') {
      return { ok: false, code: 409, error: `Cannot cancel request in status ${req.status}` };
    }
    req.status = 'CANCELLED';
    req.decidedAt = Date.now();
    req.decidedBy = actor;
    this._save();
    this._audit('REQUEST_CANCELLED', { requestId, actor });
    this.emit('request_updated', req);
    return { ok: true, request: req };
  }

  markExecuting(requestId) {
    const req = this.getRequest(requestId);
    if (!req) throw new Error('Request not found');
    if (req.executedOnce) {
      this._audit('DUPLICATE_EXECUTION_BLOCKED', { requestId });
      throw new Error('Duplicate execution blocked: request already executed');
    }
    if (req.status !== 'APPROVED_ONCE' && req.status !== 'APPROVED_SESSION') {
      throw new Error(`Unauthorized execution attempt in status ${req.status}`);
    }
    // Re-verify cryptographic command binding before spawning
    if (computeCommandHash(req.command, req.cwd, req.scope) !== req.commandHash) {
      this._audit('HASH_MISMATCH_BEFORE_EXEC', { requestId });
      throw new Error('Command integrity check failed before execution');
    }
    req.executedOnce = true;
    req.status = 'EXECUTING';
    req.execution = {
      startedAt: new Date().toISOString(),
      finishedAt: null,
      exitCode: null,
      stdout: '',
      stderr: '',
      error: null
    };
    this._save();
    this._audit('EXECUTION_STARTED', { requestId, commandHash: req.commandHash });
    this.emit('request_updated', req);
    return req;
  }

  appendOutput(requestId, stream, chunk) {
    const req = this.getRequest(requestId);
    if (!req || !req.execution) return;
    const text = String(chunk || '');
    const key = stream === 'stderr' ? 'stderr' : 'stdout';
    req.execution[key] = (req.execution[key] + text).slice(-16000);
    this.emit('execution_output', { requestId, stream: key, chunk: text });
  }

  markFinished(requestId, { exitCode, error = null }) {
    const req = this.getRequest(requestId);
    if (!req) return null;
    req.status = (exitCode === 0 && !error) ? 'COMPLETED' : 'FAILED';
    req.execution = req.execution || {};
    req.execution.finishedAt = new Date().toISOString();
    req.execution.exitCode = exitCode;
    req.execution.error = error;
    this._save();
    this._audit(req.status === 'COMPLETED' ? 'EXECUTION_COMPLETED' : 'EXECUTION_FAILED', {
      requestId,
      exitCode,
      error
    });
    this.emit('request_updated', req);
    return req;
  }

  revokeSession(grantId, actor = 'mobile-dashboard') {
    let count = 0;
    for (const g of this.state.sessionGrants) {
      if (!g.revoked && (!grantId || g.grantId === grantId)) {
        g.revoked = true;
        g.revokedAt = Date.now();
        count++;
      }
    }
    if (count > 0) {
      this._save();
      this._audit('SESSION_REVOKED', { grantId: grantId || 'ALL', count, actor });
      this.emit('session_revoked', { grantId: grantId || 'ALL', count });
    }
    return count;
  }

  expireStaleRequests() {
    const now = Date.now();
    let changed = false;
    for (const r of this.state.requests) {
      if (r.status === 'PENDING' && now > r.expiresAt) {
        r.status = 'EXPIRED';
        this._audit('REQUEST_EXPIRED', { requestId: r.requestId });
        this.emit('request_updated', r);
        changed = true;
      }
    }
    if (changed) this._save();
  }

  close() {
    if (this._expiryTimer) clearInterval(this._expiryTimer);
  }
}

module.exports = {
  PermissionManager,
  computeCommandHash,
  classifyRisk,
  STATE_FILE,
  AUDIT_LOG_FILE
};
