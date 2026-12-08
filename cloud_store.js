// ==============================================================================
// CLOUD CONTROL SERVER PERSISTENT STORE (Agents, Saved Commands, Tasks, Audit)
// ==============================================================================
// Zero external dependencies. Atomic JSON persistence in CLOUD_DATA_DIR so state
// survives cloud restarts and remains available while the user's PC is offline.
// ==============================================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (e) {}
  return fallback;
}

const SEED_COMMANDS = [
  {
    id: 'cmd-test-permissions',
    name: 'Run Permission System Tests',
    category: 'Verification',
    agent: 'powershell-project',
    command: 'node test_permissions.js',
    riskLevel: 'LOW',
    scope: 'workspace:read-test',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastRunAt: null
  },
  {
    id: 'cmd-test-control-centre',
    name: 'Run Control Centre E2E Tests',
    category: 'Verification',
    agent: 'powershell-project',
    command: 'node test_control_centre.js',
    riskLevel: 'LOW',
    scope: 'workspace:read-test',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastRunAt: null
  },
  {
    id: 'cmd-git-status',
    name: 'Check Workspace Git Status',
    category: 'Diagnostics',
    agent: 'powershell-project',
    command: 'git status -s',
    riskLevel: 'LOW',
    scope: 'workspace:read',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastRunAt: null
  }
];

class CloudStore {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir || process.env.CLOUD_DATA_DIR || path.join(__dirname, 'cloud_data');
    if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });

    this.agentsFile = path.join(this.dataDir, 'agents.json');
    this.commandsFile = path.join(this.dataDir, 'commands.json');
    this.tasksFile = path.join(this.dataDir, 'tasks.json');
    this.notificationsFile = path.join(this.dataDir, 'notifications.json');
    this.auditFile = path.join(this.dataDir, 'cloud_audit.log');

    this.onlineThresholdMs = opts.onlineThresholdMs || 30000;

    this.agents = readJsonSafe(this.agentsFile, {});
    this.commands = readJsonSafe(this.commandsFile, null);
    if (!Array.isArray(this.commands)) {
      this.commands = SEED_COMMANDS.map(c => ({ ...c }));
      atomicWriteJson(this.commandsFile, this.commands);
    }
    this.tasks = readJsonSafe(this.tasksFile, []);
    if (!Array.isArray(this.tasks)) this.tasks = [];

    this.notifications = readJsonSafe(this.notificationsFile, []);
    if (!Array.isArray(this.notifications)) this.notifications = [];
  }

  audit(event, details = {}) {
    const line = JSON.stringify({ ts: new Date().toISOString(), event, ...details }) + '\n';
    try { fs.appendFileSync(this.auditFile, line, 'utf8'); } catch (e) {}
  }

  readAudit(limit = 50) {
    try {
      if (!fs.existsSync(this.auditFile)) return [];
      const lines = fs.readFileSync(this.auditFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      return lines.slice(-limit).reverse().map(l => {
        try { return JSON.parse(l); } catch (e) { return { raw: l }; }
      });
    } catch (e) {
      return [];
    }
  }

  addNotification({ type = 'info', title, message, targetUrl = '/', agentId = null }) {
    const item = {
      id: crypto.randomUUID(),
      ts: Date.now(),
      type,
      title: String(title || 'Notification'),
      message: String(message || ''),
      targetUrl,
      agentId,
      read: false
    };
    this.notifications.push(item);
    if (this.notifications.length > 100) this.notifications = this.notifications.slice(-100);
    atomicWriteJson(this.notificationsFile, this.notifications);
    return item;
  }

  // --- AGENT REGISTRATION & TELEMETRY ---
  registerAgent(payload) {
    const agentId = String(payload.agentId || payload.hostname || 'windows-pc-1');
    const existing = this.agents[agentId] || {};
    const now = Date.now();
    this.agents[agentId] = {
      ...existing,
      agentId,
      hostname: payload.hostname || existing.hostname || agentId,
      platform: payload.platform || existing.platform || 'Windows',
      authorizedDir: payload.authorizedDir || existing.authorizedDir || '',
      supportedAgents: payload.supportedAgents || existing.supportedAgents || [],
      capabilities: payload.capabilities || existing.capabilities || null,
      registeredAt: existing.registeredAt || now,
      lastSeenAt: now,
      lastStatus: 'ONLINE'
    };
    atomicWriteJson(this.agentsFile, this.agents);
    this.audit('AGENT_REGISTERED', { agentId, hostname: this.agents[agentId].hostname });
    return this.getAgentView(agentId);
  }

  heartbeatAgent(agentId, payload = {}) {
    const id = String(agentId || 'windows-pc-1');
    const existing = this.agents[id] || { agentId: id, registeredAt: Date.now() };
    const wasOffline = existing.lastSeenAt && (Date.now() - existing.lastSeenAt > this.onlineThresholdMs);
    this.agents[id] = {
      ...existing,
      agentId: id,
      hostname: payload.hostname || existing.hostname || id,
      platform: payload.platform || existing.platform || 'Windows',
      authorizedDir: payload.authorizedDir || existing.authorizedDir || '',
      capabilities: payload.capabilities || existing.capabilities || null,
      telemetry: payload.telemetry || existing.telemetry || null,
      brainStatus: payload.brainStatus || existing.brainStatus || null,
      lastSeenAt: Date.now(),
      lastStatus: 'ONLINE'
    };
    atomicWriteJson(this.agentsFile, this.agents);
    if (wasOffline) {
      this.audit('AGENT_RECONNECTED', { agentId: id });
      this.addNotification({
        type: 'info',
        title: 'PC Reconnected',
        message: `${this.agents[id].hostname} is back online.`,
        agentId: id
      });
    }
    return this.getAgentView(id);
  }

  getAgentView(agentId) {
    const a = this.agents[agentId];
    if (!a) return null;
    const ageMs = a.lastSeenAt ? (Date.now() - a.lastSeenAt) : Infinity;
    const online = ageMs <= this.onlineThresholdMs;
    return {
      ...a,
      online,
      connectionState: online ? 'ONLINE' : (a.lastPowerAction === 'sleep' ? 'SLEEPING_OR_OFFLINE' : 'OFFLINE'),
      lastSeenAgeSec: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null
    };
  }

  listAgents() {
    return Object.keys(this.agents).map(id => this.getAgentView(id));
  }

  getPrimaryAgent() {
    const list = this.listAgents().sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    return list[0] || null;
  }

  markAgentPowerAction(agentId, action) {
    if (this.agents[agentId]) {
      this.agents[agentId].lastPowerAction = action;
      this.agents[agentId].lastPowerActionAt = Date.now();
      atomicWriteJson(this.agentsFile, this.agents);
    }
  }

  // --- SAVED COMMANDS CRUD ---
  listCommands({ q = '', category = '' } = {}) {
    let out = [...this.commands];
    if (category) {
      out = out.filter(c => String(c.category || '').toLowerCase() === String(category).toLowerCase());
    }
    if (q) {
      const needle = String(q).toLowerCase();
      out = out.filter(c =>
        String(c.name || '').toLowerCase().includes(needle) ||
        String(c.command || '').toLowerCase().includes(needle)
      );
    }
    return out;
  }

  createCommand({ name, category = 'General', agent = 'powershell-project', command, riskLevel = 'MEDIUM', scope = 'workspace:execute' }) {
    if (!name || !command) throw new Error('Command name and command text are required');
    const item = {
      id: crypto.randomUUID(),
      name: String(name).trim(),
      category: String(category).trim() || 'General',
      agent: String(agent),
      command: String(command).trim(),
      riskLevel: String(riskLevel).toUpperCase(),
      scope: String(scope),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastRunAt: null
    };
    this.commands.push(item);
    atomicWriteJson(this.commandsFile, this.commands);
    this.audit('COMMAND_CREATED', { id: item.id, name: item.name });
    return item;
  }

  updateCommand(id, patch = {}) {
    const idx = this.commands.findIndex(c => c.id === id);
    if (idx < 0) throw new Error('Saved command not found');
    const cur = this.commands[idx];
    this.commands[idx] = {
      ...cur,
      name: patch.name !== undefined ? String(patch.name).trim() : cur.name,
      category: patch.category !== undefined ? String(patch.category).trim() : cur.category,
      agent: patch.agent !== undefined ? String(patch.agent) : cur.agent,
      command: patch.command !== undefined ? String(patch.command).trim() : cur.command,
      riskLevel: patch.riskLevel !== undefined ? String(patch.riskLevel).toUpperCase() : cur.riskLevel,
      updatedAt: Date.now()
    };
    atomicWriteJson(this.commandsFile, this.commands);
    return this.commands[idx];
  }

  deleteCommand(id) {
    const before = this.commands.length;
    this.commands = this.commands.filter(c => c.id !== id);
    if (this.commands.length === before) throw new Error('Saved command not found');
    atomicWriteJson(this.commandsFile, this.commands);
    return true;
  }

  // --- CLOUD TASK QUEUE & HISTORY ---
  enqueueTask({ kind = 'run_task', agentId = null, agent = 'powershell-project', prompt = null, command = null, cwd = null, payload = {} }) {
    const targetAgent = agentId || this.getPrimaryAgent()?.agentId || null;
    const task = {
      id: crypto.randomUUID(),
      kind, // 'run_task' | 'brain_control' | 'power' | 'permission_decision'
      targetAgentId: targetAgent,
      agent,
      prompt,
      command,
      cwd,
      payload,
      status: 'QUEUED', // QUEUED -> DISPATCHED -> RUNNING -> DONE/FAILED/STOPPED/CANCELLED
      createdAt: new Date().toISOString(),
      dispatchedAt: null,
      finishedAt: null,
      exitCode: null,
      outputTail: [],
      error: null
    };
    this.tasks.push(task);
    if (this.tasks.length > 300) this.tasks = this.tasks.slice(-300);
    atomicWriteJson(this.tasksFile, this.tasks);
    this.audit('TASK_ENQUEUED', { taskId: task.id, kind, targetAgent, agent });
    return task;
  }

  claimPendingTasks(agentId) {
    const pending = this.tasks.filter(t =>
      t.status === 'QUEUED' && (!t.targetAgentId || t.targetAgentId === agentId)
    );
    if (pending.length > 0) {
      const now = new Date().toISOString();
      for (const t of pending) {
        t.status = 'DISPATCHED';
        t.dispatchedAt = now;
      }
      atomicWriteJson(this.tasksFile, this.tasks);
    }
    return pending;
  }

  updateTaskFromAgent(taskId, patch = {}) {
    const task = this.tasks.find(t => t.id === taskId);
    if (!task) return null;
    if (patch.status) task.status = patch.status;
    if (patch.exitCode !== undefined) task.exitCode = patch.exitCode;
    if (patch.error !== undefined) task.error = patch.error;
    if (patch.finishedAt) task.finishedAt = patch.finishedAt;
    if (Array.isArray(patch.outputLines) && patch.outputLines.length > 0) {
      task.outputTail = [...(task.outputTail || []), ...patch.outputLines].slice(-120);
    } else if (Array.isArray(patch.outputTail)) {
      task.outputTail = patch.outputTail.slice(-120);
    }
    atomicWriteJson(this.tasksFile, this.tasks);
    return task;
  }

  cancelTask(taskId) {
    const task = this.tasks.find(t => t.id === taskId);
    if (!task) throw new Error('Task not found');
    if (['DONE', 'FAILED', 'STOPPED', 'CANCELLED'].includes(task.status)) {
      return task;
    }
    task.status = 'CANCELLED';
    task.finishedAt = new Date().toISOString();
    task.error = 'Cancelled from dashboard';
    atomicWriteJson(this.tasksFile, this.tasks);
    this.audit('TASK_CANCELLED', { taskId });
    return task;
  }

  getTasksSnapshot() {
    const queuedCount = this.tasks.filter(t => t.status === 'QUEUED' || t.status === 'DISPATCHED').length;
    const runningCount = this.tasks.filter(t => t.status === 'RUNNING').length;
    return {
      queuedCount,
      runningCount,
      tasks: [...this.tasks].reverse().slice(0, 50)
    };
  }
}

module.exports = { CloudStore };
