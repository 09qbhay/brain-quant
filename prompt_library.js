// ==============================================================================
// PERSISTENT PROMPT LIBRARY (CRUD, Categories, Search, Default, Version History)
// ==============================================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PROMPTS_FILE = path.join(__dirname, 'prompt_library.json');

const SEED_PROMPTS = [
  {
    id: 'prompt-brain-default',
    title: 'BRAIN Alpha Research (VolAdj + Fnd2)',
    category: 'WorldQuant BRAIN',
    targetAgent: 'brain-agent',
    projectDir: __dirname,
    content: 'Run autonomous WorldQuant BRAIN research prioritizing VolAdj_Liquidity_Quality and Fnd2_Anl_Rev candidates with self-correlation < 0.70 and automatic OS submission.',
    isDefault: true,
    version: 1,
    history: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastRunAt: null
  },
  {
    id: 'prompt-claude-health',
    title: 'Claude Code: Project Health & Tests',
    category: 'Engineering',
    targetAgent: 'claude-cli',
    projectDir: __dirname,
    content: 'Inspect the repository status and run node test_permissions.js to verify all dashboard, permission, and security checks pass.',
    isDefault: false,
    version: 1,
    history: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastRunAt: null
  }
];

class PromptLibrary {
  constructor(opts = {}) {
    this.file = opts.file || PROMPTS_FILE;
    this.prompts = [];
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (Array.isArray(raw)) {
          this.prompts = raw;
          return;
        }
      }
    } catch (e) {}
    this.prompts = SEED_PROMPTS.map(p => ({ ...p }));
    this._save();
  }

  _save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.prompts, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  list({ q = '', category = '' } = {}) {
    const query = String(q || '').trim().toLowerCase();
    const cat = String(category || '').trim().toLowerCase();
    return this.prompts.filter(p => {
      if (cat && String(p.category || '').toLowerCase() !== cat) return false;
      if (query) {
        const hay = `${p.title} ${p.category} ${p.content} ${p.targetAgent}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }

  get(id) {
    return this.prompts.find(p => p.id === id) || null;
  }

  getDefault() {
    return this.prompts.find(p => p.isDefault) || this.prompts[0] || null;
  }

  create({ title, category = 'General', targetAgent = 'brain-agent', projectDir = __dirname, content, isDefault = false }) {
    if (!title || !content) throw new Error('Title and prompt content are required');
    if (isDefault) {
      for (const p of this.prompts) p.isDefault = false;
    }
    const now = Date.now();
    const prompt = {
      id: crypto.randomUUID(),
      title: String(title).trim(),
      category: String(category || 'General').trim(),
      targetAgent: ['brain-agent', 'claude-cli'].includes(targetAgent) ? targetAgent : 'brain-agent',
      projectDir: projectDir || __dirname,
      content: String(content),
      isDefault: !!isDefault,
      version: 1,
      history: [],
      createdAt: now,
      updatedAt: now,
      lastRunAt: null
    };
    this.prompts.unshift(prompt);
    this._save();
    return prompt;
  }

  update(id, { title, category, targetAgent, content, isDefault }) {
    const p = this.get(id);
    if (!p) throw new Error('Prompt not found');
    const contentChanged = content !== undefined && content !== p.content;
    if (contentChanged) {
      p.history = Array.isArray(p.history) ? p.history : [];
      p.history.unshift({ version: p.version, content: p.content, updatedAt: p.updatedAt });
      if (p.history.length > 20) p.history = p.history.slice(0, 20);
      p.version += 1;
      p.content = String(content);
    }
    if (title !== undefined) p.title = String(title).trim();
    if (category !== undefined) p.category = String(category).trim();
    if (targetAgent !== undefined && ['brain-agent', 'claude-cli'].includes(targetAgent)) {
      p.targetAgent = targetAgent;
    }
    if (isDefault) {
      for (const item of this.prompts) item.isDefault = false;
      p.isDefault = true;
    }
    p.updatedAt = Date.now();
    this._save();
    return p;
  }

  duplicate(id) {
    const src = this.get(id);
    if (!src) throw new Error('Prompt not found');
    return this.create({
      title: `${src.title} (Copy)`,
      category: src.category,
      targetAgent: src.targetAgent,
      projectDir: src.projectDir,
      content: src.content,
      isDefault: false
    });
  }

  remove(id) {
    const idx = this.prompts.findIndex(p => p.id === id);
    if (idx < 0) return false;
    this.prompts.splice(idx, 1);
    this._save();
    return true;
  }

  markRun(id) {
    const p = this.get(id);
    if (p) {
      p.lastRunAt = Date.now();
      this._save();
    }
  }
}

module.exports = { PromptLibrary };
