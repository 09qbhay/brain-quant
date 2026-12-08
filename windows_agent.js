// ==============================================================================
// LIGHTWEIGHT LOCAL WINDOWS AGENT (windows_agent.js)
// ==============================================================================
// Runs on the user's Windows PC and connects outbound over HTTPS/HTTP to the
// Always-Available Cloud Control Server (cloud_server.js).
// - Zero inbound firewall ports required on the laptop.
// - Auto-reconnects with exponential backoff after PC sleep, restart, or Wi-Fi drop.
// - All requests signed with HMAC-SHA256 + timestamp + nonce (agent_auth.js).
// - Strictly enforces workspace-scoped TerminalManager allowlists.
// ==============================================================================

const http = require('http');
const https = require('https');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { signAgentRequest } = require('./agent_auth.js');
const { SystemMonitor } = require('./system_monitor.js');
const { TerminalManager } = require('./terminal_manager.js');
const { getLiveStatus } = require('./server.js');

const STOP_SIGNAL = path.join(__dirname, 'stop.signal');
const PAUSE_SIGNAL = path.join(__dirname, 'pause.signal');

function loadConfig(opts = {}) {
  const cfgPath = path.join(__dirname, 'cloud_config.json');
  let fileCfg = {};
  try {
    if (fs.existsSync(cfgPath)) fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {}

  let defaultToken = '';
  const tokFile = path.join(__dirname, 'cloud_data', 'agent_token.txt');
  if (fs.existsSync(tokFile)) defaultToken = fs.readFileSync(tokFile, 'utf8').trim();

  const argCloudIdx = process.argv.indexOf('--cloud');
  const argTokIdx = process.argv.indexOf('--token');

  return {
    cloudUrl: opts.cloudUrl || (argCloudIdx >= 0 ? process.argv[argCloudIdx + 1] : null) || process.env.CLOUD_URL || fileCfg.cloudUrl || 'http://127.0.0.1:3000',
    agentToken: opts.agentToken || (argTokIdx >= 0 ? process.argv[argTokIdx + 1] : null) || process.env.AGENT_TOKEN || fileCfg.agentToken || defaultToken,
    agentId: opts.agentId || process.env.AGENT_ID || fileCfg.agentId || os.hostname()
  };
}

class WindowsAgent {
  constructor(opts = {}) {
    const cfg = loadConfig(opts);
    this.cloudUrl = cfg.cloudUrl.replace(/\/+$/, '');
    this.agentToken = cfg.agentToken;
    this.agentId = cfg.agentId;
    this.heartbeatMs = opts.heartbeatMs || 8000;
    this.sys = new SystemMonitor();
    this.term = new TerminalManager();
    this.stopped = false;
    this.hbTimer = null;
    this.activePollReq = null;
  }

  _request(method, pathOnly, bodyObj = null, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const target = new URL(this.cloudUrl + pathOnly);
      const isHttps = target.protocol === 'https:';
      const mod = isHttps ? https : http;
      const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
      const authHeaders = signAgentRequest({
        agentId: this.agentId,
        token: this.agentToken,
        method,
        path: pathOnly,
        bodyStr
      });

      const req = mod.request({
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        method,
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
          ...authHeaders
        }
      }, res => {
        let raw = '';
        res.on('data', c => raw += c.toString('utf8'));
        res.on('end', () => {
          let parsed = {};
          try { parsed = JSON.parse(raw || '{}'); } catch (e) {}
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
          else reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
        });
      });
      if (method === 'GET' && pathOnly === '/api/agent/poll') this.activePollReq = req;
      req.on('timeout', () => { req.destroy(new Error('Request timeout')); });
      req.on('error', reject);
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  }

  async register() {
    const caps = await this.sys.getCapabilities().catch(() => null);
    const snap = this.term.getSnapshot();
    return this._request('POST', '/api/agent/register', {
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()}`,
      authorizedDir: snap.authorizedDir,
      supportedAgents: snap.supportedAgents,
      capabilities: caps
    });
  }

  async sendHeartbeat() {
    const [telemetry, caps] = await Promise.all([
      this.sys.getTelemetry().catch(() => null),
      this.sys.getCapabilities().catch(() => null)
    ]);
    const brainStatus = getLiveStatus();
    const res = await this._request('POST', '/api/agent/heartbeat', {
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()}`,
      telemetry,
      capabilities: caps,
      brainStatus: {
        status: brainStatus.status,
        alive: brainStatus.alive,
        pid: brainStatus.pid,
        counts: brainStatus.counts,
        activity: brainStatus.activity
      }
    });
    if (Array.isArray(res.tasks) && res.tasks.length > 0) {
      for (const t of res.tasks) this.handleTask(t).catch(() => {});
    }
    return res;
  }

  async _updateTask(taskId, patch) {
    try {
      await this._request('POST', '/api/agent/task-update', { taskId, ...patch });
    } catch (e) {}
  }

  async handleTask(task) {
    if (!task || !task.id) return;
    await this._updateTask(task.id, { status: 'RUNNING', outputLines: [`[PC ${os.hostname()}] Executing ${task.kind}...`] });

    try {
      if (task.kind === 'run_task') {
        const localTask = this.term.startTask({
          agent: task.agent || 'powershell-project',
          cwd: task.cwd || __dirname,
          prompt: task.prompt,
          command: task.command
        });
        let lastLen = 0;
        const syncLoop = setInterval(async () => {
          const cur = this.term.tasks.find(x => x.taskId === localTask.taskId);
          if (!cur) return;
          const tailStr = String(cur.outputTail || '');
          const chunk = tailStr.slice(lastLen);
          lastLen = tailStr.length;
          const newLines = chunk ? chunk.split(/\r?\n/).filter(Boolean) : [];
          if (newLines.length > 0 || cur.status !== 'RUNNING') {
            await this._updateTask(task.id, {
              status: cur.status === 'COMPLETED' ? 'DONE' : cur.status,
              exitCode: cur.exitCode,
              error: cur.error,
              finishedAt: cur.finishedAt,
              outputLines: newLines
            });
          }
          if (cur.status !== 'RUNNING') clearInterval(syncLoop);
        }, 500);
        return;
      }

      if (task.kind === 'brain_control') {
        const action = task.payload?.action;
        if (action === 'pause') {
          fs.writeFileSync(PAUSE_SIGNAL, new Date().toISOString(), 'utf8');
        } else if (action === 'resume' || action === 'start') {
          if (fs.existsSync(PAUSE_SIGNAL)) fs.unlinkSync(PAUSE_SIGNAL);
          if (fs.existsSync(STOP_SIGNAL)) fs.unlinkSync(STOP_SIGNAL);
          const st = getLiveStatus();
          if (!st.alive) {
            const c = spawn(process.execPath, [path.join(__dirname, 'agent.js'), 'start'], {
              cwd: __dirname, detached: true, windowsHide: true, stdio: 'ignore'
            });
            c.unref();
          }
        } else if (action === 'stop') {
          if (fs.existsSync(PAUSE_SIGNAL)) fs.unlinkSync(PAUSE_SIGNAL);
          fs.writeFileSync(STOP_SIGNAL, new Date().toISOString(), 'utf8');
          const st = getLiveStatus();
          if (st.alive && st.pid) {
            try { process.kill(st.pid, 'SIGTERM'); } catch (e) {}
          }
        } else if (action === 'start_2_workers') {
          if (fs.existsSync(PAUSE_SIGNAL)) fs.unlinkSync(PAUSE_SIGNAL);
          const st = getLiveStatus();
          if (!st.alive) {
            const c1 = spawn(process.execPath, [path.join(__dirname, 'agent.js'), 'start'], { cwd: __dirname, detached: true, windowsHide: true, stdio: 'ignore' });
            c1.unref();
          }
          const c2 = spawn(process.execPath, [path.join(__dirname, 'test_batch.js')], { cwd: __dirname, detached: true, windowsHide: true, stdio: 'ignore' });
          c2.unref();
        }
        await this._updateTask(task.id, {
          status: 'DONE',
          exitCode: 0,
          finishedAt: new Date().toISOString(),
          outputLines: [`Executed BRAIN control: ${action}`]
        });
        return;
      }

      if (task.kind === 'power') {
        const action = task.payload?.action;
        const r = action === 'wake'
          ? await this.sys.sendWakeOnLan({})
          : this.sys.triggerPowerAction(action);
        await this._updateTask(task.id, {
          status: 'DONE',
          exitCode: 0,
          finishedAt: new Date().toISOString(),
          outputLines: [JSON.stringify(r)]
        });
        return;
      }

      if (task.kind === 'permission_decision') {
        await this._updateTask(task.id, {
          status: 'DONE',
          exitCode: 0,
          finishedAt: new Date().toISOString(),
          outputLines: [`Permission decision received: ${task.payload?.decision} for ${task.payload?.requestId}`]
        });
        return;
      }

      await this._updateTask(task.id, { status: 'FAILED', error: `Unknown task kind: ${task.kind}`, finishedAt: new Date().toISOString() });
    } catch (err) {
      await this._updateTask(task.id, {
        status: 'FAILED',
        error: err.message,
        finishedAt: new Date().toISOString(),
        outputLines: [`Error: ${err.message}`]
      });
    }
  }

  async start() {
    this.stopped = false;
    let backoffMs = 1000;
    while (!this.stopped) {
      try {
        await this.register();
        await this.sendHeartbeat();
        backoffMs = 1000;
        break;
      } catch (err) {
        console.error(`[WindowsAgent] Cloud connect failed (${err.message}). Retrying in ${backoffMs}ms...`);
        await new Promise(r => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 15000);
      }
    }
    if (this.stopped) return;

    this.hbTimer = setInterval(() => {
      this.sendHeartbeat().catch(() => {});
    }, this.heartbeatMs);

    // Real-time long-poll loop
    (async () => {
      let pollBackoff = 1000;
      while (!this.stopped) {
        try {
          const res = await this._request('GET', '/api/agent/poll', null, 25000);
          pollBackoff = 1000;
          if (Array.isArray(res.tasks) && res.tasks.length > 0) {
            for (const t of res.tasks) this.handleTask(t).catch(() => {});
          }
        } catch (err) {
          if (this.stopped) break;
          await new Promise(r => setTimeout(r, pollBackoff));
          pollBackoff = Math.min(pollBackoff * 2, 15000);
        }
      }
    })();
  }

  stop() {
    this.stopped = true;
    if (this.hbTimer) clearInterval(this.hbTimer);
    if (this.activePollReq) {
      try { this.activePollReq.destroy(); } catch (e) {}
    }
  }
}

if (require.main === module) {
  const agent = new WindowsAgent();
  console.log(`[WindowsAgent] Connecting to ${agent.cloudUrl} as ${agent.agentId}...`);
  agent.start();
}

module.exports = { WindowsAgent };
