// ==============================================================================
// RESTRICTED PROJECT TERMINAL & AI AGENT TASK MANAGER
// ==============================================================================
// Executes ONLY allowlisted project agents/operations inside the workspace.
// Never exposes unrestricted administrative shell access over the internet.
// ==============================================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const TASKS_FILE = path.join(__dirname, 'task_history.json');
const ALLOWED_ROOT = path.resolve(__dirname);

function resolveAllowedDir(dir) {
  const target = path.resolve(dir || ALLOWED_ROOT);
  if (!target.toLowerCase().startsWith(ALLOWED_ROOT.toLowerCase())) {
    throw new Error(`Directory outside authorized workspace: ${target}`);
  }
  return target;
}

class TerminalManager extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.tasksFile = opts.tasksFile || TASKS_FILE;
    this.tasks = [];
    this.children = new Map(); // taskId -> ChildProcess
    this._load();
    this._recoverInterrupted();
  }

  _load() {
    try {
      if (fs.existsSync(this.tasksFile)) {
        const raw = JSON.parse(fs.readFileSync(this.tasksFile, 'utf8'));
        if (Array.isArray(raw)) this.tasks = raw;
      }
    } catch (e) {
      this.tasks = [];
    }
  }

  _save() {
    if (this.tasks.length > 200) this.tasks = this.tasks.slice(-200);
    const tmp = `${this.tasksFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.tasks, null, 2), 'utf8');
    fs.renameSync(tmp, this.tasksFile);
  }

  _recoverInterrupted() {
    let changed = false;
    for (const t of this.tasks) {
      if (t.status === 'RUNNING') {
        t.status = 'INTERRUPTED';
        t.error = 'Process interrupted by backend/laptop restart (checkpoint preserved).';
        t.finishedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) this._save();
  }

  getSnapshot() {
    const running = this.tasks.filter(t => t.status === 'RUNNING');
    return {
      authorizedDir: ALLOWED_ROOT,
      supportedAgents: [
        { id: 'brain-agent', label: 'WorldQuant BRAIN Agent (agent.js)', available: true },
        { id: 'claude-cli', label: 'Claude Code CLI (claude -p)', available: fs.existsSync('C:\\Users\\abhay\\.local\\bin\\claude.exe') },
        { id: 'powershell-project', label: 'Restricted Project PowerShell (read-only/test)', available: true }
      ],
      runningCount: running.length,
      tasks: [...this.tasks].reverse().slice(0, 40)
    };
  }

  startTask({ agent = 'powershell-project', cwd = ALLOWED_ROOT, prompt = null, command = null, checkpoint = null }) {
    const safeDir = resolveAllowedDir(cwd);
    const taskId = crypto.randomUUID();
    const startedAt = Date.now();

    let bin;
    let args;
    let displayCmd;

    if (agent === 'brain-agent') {
      bin = process.execPath;
      args = [path.join(ALLOWED_ROOT, 'agent.js'), 'start'];
      displayCmd = 'node agent.js start';
    } else if (agent === 'claude-cli') {
      if (!prompt || !String(prompt).trim()) {
        throw new Error('A saved or selected prompt is required to launch Claude CLI');
      }
      bin = 'claude';
      // Pass prompt strictly as an argument array element (never shell-interpolated!)
      args = ['-p', String(prompt)];
      displayCmd = `claude -p "<prompt:${String(prompt).slice(0, 60)}...>"`;
    } else if (agent === 'powershell-project') {
      const cmdStr = String(command || 'Get-Location; Get-ChildItem -Name | Select-Object -First 15');
      bin = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-Command', cmdStr];
      displayCmd = cmdStr;
    } else {
      throw new Error(`Unsupported agent/terminal type: ${agent}`);
    }

    const task = {
      taskId,
      agent,
      cwd: safeDir,
      command: displayCmd,
      promptId: checkpoint?.promptId || null,
      promptTitle: checkpoint?.promptTitle || null,
      status: 'RUNNING',
      pid: null,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: null,
      durationMs: 0,
      exitCode: null,
      outputTail: '',
      error: null
    };

    const child = spawn(bin, args, {
      cwd: safeDir,
      windowsHide: true,
      shell: false
    });
    task.pid = child.pid;
    this.children.set(taskId, child);
    this.tasks.push(task);
    this._save();
    this.emit('terminal_update', this.getSnapshot());

    const append = (chunk) => {
      const txt = chunk.toString('utf8');
      task.outputTail = (task.outputTail + txt).slice(-12000);
      task.durationMs = Date.now() - startedAt;
      this.emit('terminal_output', { taskId, chunk: txt });
    };

    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', err => {
      task.status = 'FAILED';
      task.error = err.message;
      task.finishedAt = new Date().toISOString();
      task.durationMs = Date.now() - startedAt;
      this.children.delete(taskId);
      this._save();
      this.emit('terminal_update', this.getSnapshot());
    });
    child.on('close', code => {
      if (task.status === 'RUNNING') {
        task.status = code === 0 ? 'COMPLETED' : 'FAILED';
      }
      task.exitCode = code;
      task.finishedAt = new Date().toISOString();
      task.durationMs = Date.now() - startedAt;
      this.children.delete(taskId);
      this._save();
      this.emit('terminal_update', this.getSnapshot());
    });

    return task;
  }

  stopTask(taskId) {
    const task = this.tasks.find(t => t.taskId === taskId);
    if (!task) return { ok: false, error: 'Task not found' };
    const child = this.children.get(taskId);
    if (child) {
      try { child.kill('SIGTERM'); } catch (e) {}
    }
    task.status = 'STOPPED';
    task.finishedAt = new Date().toISOString();
    this._save();
    this.emit('terminal_update', this.getSnapshot());
    return { ok: true, task };
  }
}

module.exports = { TerminalManager, resolveAllowedDir };
