// ==============================================================================
// PERSISTENT ALPHA DATABASE (alpha_database.json)
// ==============================================================================
// Categories:
//   GENERATED | VALIDATED | SIMULATING | SIMULATED | REJECTED | QUALIFIED | SUBMITTED
// ==============================================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DB_FILE = path.join(__dirname, 'alpha_database.json');
const LEDGER_FILE = path.join(__dirname, 'submission_ledger.json');
const DASHBOARD_FILE = path.join(__dirname, 'dashboard.md');

const CATEGORIES = [
  'GENERATED',
  'VALIDATED',
  'SIMULATING',
  'SIMULATED',
  'REJECTED',
  'QUALIFIED',
  'SUBMITTED'
];

function normalizeExpr(expr) {
  return String(expr || '').replace(/\s+/g, ' ').trim();
}

function makeUid(expr, settings = {}) {
  const key = JSON.stringify({
    expr: normalizeExpr(expr),
    region: settings.region || 'USA',
    universe: settings.universe || 'TOP3000',
    neutralization: settings.neutralization || 'INDUSTRY',
    decay: Number(settings.decay ?? 5),
    delay: Number(settings.delay ?? 1)
  });
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
}

class AlphaDB {
  constructor(dbPath = DB_FILE) {
    this.dbPath = dbPath;
    this.data = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.dbPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.dbPath, 'utf8'));
        if (parsed && Array.isArray(parsed.alphas)) {
          return parsed;
        }
      }
    } catch (e) {
      console.error('[AlphaDB] Failed to load existing DB, initializing backup:', e.message);
    }

    const fresh = {
      version: 1,
      lastUpdated: new Date().toISOString(),
      sessionStats: { runs: 0, lastStart: null, lastStop: null },
      alphas: []
    };

    // Bootstrap from legacy submission_ledger.json if present
    try {
      if (fs.existsSync(LEDGER_FILE)) {
        const legacy = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
        if (Array.isArray(legacy)) {
          const seen = new Set();
          for (const item of legacy) {
            if (!item || !item.code) continue;
            const settings = {
              region: 'USA',
              universe: 'TOP3000',
              neutralization: 'SUBINDUSTRY',
              decay: 4,
              delay: 1
            };
            const uid = makeUid(item.code, settings);
            if (seen.has(uid)) continue;
            seen.add(uid);
            const st = String(item.status || '').toUpperCase();
            const cat = st === 'SUBMITTED' ? 'SUBMITTED' : (st === 'QUALIFIED' ? 'QUALIFIED' : 'REJECTED');
            fresh.alphas.push({
              uid,
              alphaId: item.id || null,
              expr: normalizeExpr(item.code),
              hypothesis: item.theme || 'Legacy ledger entry',
              theme: item.theme || 'Legacy',
              fields: [],
              operators: [],
              settings,
              category: cat,
              generation: 0,
              parentUid: null,
              simLocation: null,
              metrics: item.metrics || {},
              reasons: item.reasons || [],
              submission: {
                status: cat === 'SUBMITTED' ? 'ACTIVE' : null,
                date: cat === 'SUBMITTED' ? (item.timestamp || null) : null,
                submissionId: cat === 'SUBMITTED' ? (item.id || null) : null
              },
              errorLogs: [],
              createdAt: item.timestamp || new Date().toISOString(),
              updatedAt: item.timestamp || new Date().toISOString()
            });
          }
        }
      }
    } catch (e) {}

    this._writeAtomic(fresh);
    return fresh;
  }

  _writeAtomic(payload) {
    payload.lastUpdated = new Date().toISOString();
    const tmp = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, this.dbPath);
  }

  save() {
    this._writeAtomic(this.data);
  }

  findByUid(uid) {
    return this.data.alphas.find(a => a.uid === uid) || null;
  }

  findByAlphaId(alphaId) {
    if (!alphaId) return null;
    return this.data.alphas.find(a => a.alphaId === alphaId) || null;
  }

  hasExpression(expr, settings = {}) {
    const uid = makeUid(expr, settings);
    if (this.findByUid(uid)) return true;
    const norm = normalizeExpr(expr);
    // Also prevent exact same normalized expression across same neutralization
    return this.data.alphas.some(a =>
      normalizeExpr(a.expr) === norm &&
      (a.settings?.neutralization || 'INDUSTRY') === (settings.neutralization || 'INDUSTRY')
    );
  }

  upsertAlpha(entry) {
    const settings = Object.assign({
      region: 'USA',
      universe: 'TOP3000',
      neutralization: 'INDUSTRY',
      decay: 5,
      delay: 1
    }, entry.settings || {});
    const expr = normalizeExpr(entry.expr);
    const uid = entry.uid || makeUid(expr, settings);
    const now = new Date().toISOString();

    let existing = this.findByUid(uid) || (entry.alphaId ? this.findByAlphaId(entry.alphaId) : null);
    if (existing) {
      Object.assign(existing, {
        alphaId: entry.alphaId ?? existing.alphaId,
        expr,
        hypothesis: entry.hypothesis || existing.hypothesis,
        theme: entry.theme || existing.theme,
        fields: entry.fields || existing.fields,
        operators: entry.operators || existing.operators,
        settings,
        category: entry.category || existing.category,
        simLocation: entry.simLocation !== undefined ? entry.simLocation : existing.simLocation,
        metrics: Object.assign({}, existing.metrics || {}, entry.metrics || {}),
        reasons: entry.reasons || existing.reasons,
        submission: Object.assign({}, existing.submission || {}, entry.submission || {}),
        updatedAt: now
      });
      this.save();
      return existing;
    }

    const record = {
      uid,
      alphaId: entry.alphaId || null,
      expr,
      hypothesis: entry.hypothesis || '',
      theme: entry.theme || 'Research',
      fields: entry.fields || [],
      operators: entry.operators || [],
      settings,
      category: CATEGORIES.includes(entry.category) ? entry.category : 'GENERATED',
      generation: entry.generation || 0,
      parentUid: entry.parentUid || null,
      improved: Boolean(entry.improved),
      simLocation: entry.simLocation || null,
      metrics: entry.metrics || {},
      reasons: entry.reasons || [],
      submission: entry.submission || { status: null, date: null, submissionId: null },
      errorLogs: entry.errorLogs || [],
      createdAt: now,
      updatedAt: now
    };
    this.data.alphas.push(record);
    this.save();
    return record;
  }

  setCategory(uid, category, extra = {}) {
    if (!CATEGORIES.includes(category)) {
      throw new Error(`Invalid category: ${category}`);
    }
    const rec = this.findByUid(uid);
    if (!rec) return null;
    rec.category = category;
    if (extra.alphaId !== undefined) rec.alphaId = extra.alphaId;
    if (extra.simLocation !== undefined) rec.simLocation = extra.simLocation;
    if (extra.metrics) rec.metrics = Object.assign({}, rec.metrics || {}, extra.metrics);
    if (extra.reasons !== undefined) rec.reasons = extra.reasons;
    if (extra.submission) rec.submission = Object.assign({}, rec.submission || {}, extra.submission);
    if (extra.improved !== undefined) rec.improved = extra.improved;
    rec.updatedAt = new Date().toISOString();
    this.save();
    return rec;
  }

  logError(uid, stage, message) {
    const rec = this.findByUid(uid);
    if (!rec) return;
    rec.errorLogs = rec.errorLogs || [];
    rec.errorLogs.push({
      timestamp: new Date().toISOString(),
      stage,
      message: String(message).slice(0, 500)
    });
    rec.updatedAt = new Date().toISOString();
    this.save();
  }

  syncRemoteAlphas(remoteAlphas = []) {
    let added = 0;
    let updated = 0;
    for (const ra of remoteAlphas) {
      const expr = ra.regular?.code;
      if (!expr) continue;
      const settings = {
        region: ra.settings?.region || 'USA',
        universe: ra.settings?.universe || 'TOP3000',
        neutralization: ra.settings?.neutralization || 'INDUSTRY',
        decay: ra.settings?.decay ?? 5,
        delay: ra.settings?.delay ?? 1
      };
      const st = String(ra.status || '').toUpperCase();
      const stage = String(ra.stage || '').toUpperCase();
      const isSubmitted = st === 'ACTIVE' || st === 'SUBMITTED' || stage === 'OS';
      const checks = ra.is?.checks || [];
      const selfCheck = checks.find(c => c.name === 'SELF_CORRELATION');
      const prodCheck = checks.find(c => c.name === 'PROD_CORRELATION');
      const subCheck = checks.find(c => c.name === 'LOW_SUB_UNIVERSE_SHARPE');

      const metrics = {
        sharpe: ra.is?.sharpe,
        fitness: ra.is?.fitness,
        turnover: ra.is?.turnover,
        returns: ra.is?.returns,
        drawdown: ra.is?.drawdown,
        margin: ra.is?.margin,
        subUniverseSharpe: subCheck?.value,
        selfCorr: ra.is?.selfCorrelation ?? selfCheck?.value,
        prodCorr: ra.is?.prodCorrelation ?? prodCheck?.value
      };

      const existing = this.findByAlphaId(ra.id) || this.findByUid(makeUid(expr, settings));
      if (!existing) {
        this.upsertAlpha({
          alphaId: ra.id,
          expr,
          hypothesis: ra.regular?.description || 'Synced from WorldQuant BRAIN account',
          theme: isSubmitted ? 'OS_Portfolio' : 'IS_Portfolio',
          settings,
          category: isSubmitted ? 'SUBMITTED' : 'SIMULATED',
          metrics,
          submission: {
            status: isSubmitted ? st : null,
            date: ra.dateSubmitted || null,
            submissionId: isSubmitted ? ra.id : null
          }
        });
        added++;
      } else {
        existing.alphaId = ra.id;
        existing.metrics = Object.assign({}, existing.metrics || {}, metrics);
        if (isSubmitted && existing.category !== 'SUBMITTED') {
          existing.category = 'SUBMITTED';
          existing.submission = {
            status: st,
            date: ra.dateSubmitted || new Date().toISOString(),
            submissionId: ra.id
          };
          updated++;
        }
      }
    }
    if (added > 0 || updated > 0) this.save();
    return { added, updated };
  }

  getByCategory(category) {
    return this.data.alphas.filter(a => a.category === category);
  }

  getCounts() {
    const counts = {};
    for (const c of CATEGORIES) counts[c] = 0;
    for (const a of this.data.alphas) {
      counts[a.category] = (counts[a.category] || 0) + 1;
    }
    counts.TOTAL = this.data.alphas.length;
    return counts;
  }

  writeDashboard() {
    const counts = this.getCounts();
    const submitted = this.getByCategory('SUBMITTED')
      .sort((a, b) => String(b.submission?.date || b.updatedAt).localeCompare(String(a.submission?.date || a.updatedAt)))
      .slice(0, 15);
    const qualified = this.getByCategory('QUALIFIED');
    const simulating = this.getByCategory('SIMULATING');
    const recentRejected = this.getByCategory('REJECTED')
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, 10);

    const lines = [
      `# WorldQuant BRAIN Autonomous Research Dashboard`,
      ``,
      `Last Updated: ${new Date().toISOString()}`,
      ``,
      `## Pipeline Summary`,
      `| Category | Count |`,
      `| :--- | ---: |`,
      ...CATEGORIES.map(c => `| ${c} | ${counts[c]} |`),
      `| **TOTAL** | **${counts.TOTAL}** |`,
      ``,
      `## Active Queue`,
      `- Simulating: ${simulating.length}`,
      `- Qualified (awaiting submission): ${qualified.length}`,
      `- Validated (ready to simulate): ${counts.VALIDATED}`,
      `- Generated (awaiting validation): ${counts.GENERATED}`,
      ``,
      `## Recent Submitted / Active Alphas (Top 15)`,
      `| Alpha ID | Sharpe | Fitness | Turnover | Self Corr | Expression |`,
      `| :--- | ---: | ---: | ---: | ---: | :--- |`,
      ...submitted.map(a =>
        `| ${a.alphaId || '-'} | ${a.metrics?.sharpe ?? '-'} | ${a.metrics?.fitness ?? '-'} | ${a.metrics?.turnover !== undefined ? (a.metrics.turnover * 100).toFixed(1) + '%' : '-'} | ${a.metrics?.selfCorr ?? '-'} | \`${a.expr}\` |`
      ),
      ``,
      `## Recent Rejected Alphas (Last 10)`,
      `| Alpha ID | Sharpe | Fitness | Reasons | Expression |`,
      `| :--- | ---: | ---: | :--- | :--- |`,
      ...recentRejected.map(a =>
        `| ${a.alphaId || '-'} | ${a.metrics?.sharpe ?? '-'} | ${a.metrics?.fitness ?? '-'} | ${(a.reasons || []).join('; ').slice(0, 80)} | \`${a.expr}\` |`
      )
    ];

    fs.writeFileSync(DASHBOARD_FILE, lines.join('\n'), 'utf8');
  }
}

module.exports = {
  AlphaDB,
  CATEGORIES,
  makeUid,
  normalizeExpr,
  DB_FILE,
  DASHBOARD_FILE
};
