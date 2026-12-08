// ==============================================================================
// WORLDQUANT BRAIN AUTONOMOUS QUANT RESEARCH & SUBMISSION AGENT
// ==============================================================================
// Interface:
//   node agent.js start [--max-cycles=N]   -> Start / resume autonomous research
//   node agent.js stop                     -> Gracefully stop & save all progress
//   node agent.js status                   -> Show dashboard & category counts
// ==============================================================================

const fs = require('fs');
const path = require('path');
const { getClient } = require('./brain_bridge.js');
const { AlphaDB, CATEGORIES } = require('./alpha_db.js');
const { refreshMetadata, validateAlpha } = require('./alpha_validator.js');
const { generateCandidateBatch, diagnoseAndImprove } = require('./alpha_engine.js');
const { analyzeAndBuildKB, classifyFailure } = require('./research_kb.js');

const PID_FILE = path.join(__dirname, 'agent.pid');
const STOP_SIGNAL = path.join(__dirname, 'stop.signal');
const PAUSE_SIGNAL = path.join(__dirname, 'pause.signal');
const STATE_FILE = path.join(__dirname, 'agent_state.json');
const LOG_FILE = path.join(__dirname, 'agent.log');
const MAX_CONCURRENT_SIMS = 3;

let isSubmitting = false;

function setAgentState(state, extra = {}) {
  try {
    const payload = { state, updatedAt: new Date().toISOString(), ...extra };
    fs.writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2), 'utf8');
  } catch (e) {}
}

function getAgentState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch (e) {}
  return { state: 'Idle', updatedAt: null };
}

function isPauseRequested() {
  return fs.existsSync(PAUSE_SIGNAL);
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch (e) {}
}

function isStopRequested() {
  return fs.existsSync(STOP_SIGNAL);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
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

async function ensureConnected(clientRef) {
  try {
    const me = await clientRef.client.evaluate('window.ME()');
    if (me && me !== 'LOGGED_OUT' && me !== 'ERROR') return clientRef;
  } catch (e) {}

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      log(`Reconnecting to Chrome CDP (attempt ${attempt}/3)...`);
      const next = await getClient();
      return next;
    } catch (err) {
      if (String(err.message).includes('NOT logged in')) {
        throw err; // Do not loop infinitely on auth expiration
      }
      await sleep(3000 * attempt);
    }
  }
  throw new Error('Unable to connect to Chrome CDP session');
}

async function auditWithRetry(clientRef, alphaId) {
  let audit = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    clientRef = await ensureConnected(clientRef);
    audit = await clientRef.client.evaluate(`await window.AUDIT_ALPHA('${alphaId}')`);
    const reasonsStr = (audit.reasons || []).join(' ');
    if (!reasonsStr.includes('CHK checks pending or timed out') || attempt === 2) {
      break;
    }
    log(`CHK pending for ${alphaId}, retrying audit in 10s (attempt ${attempt}/2)...`);
    await sleep(10000);
  }
  return { audit, clientRef };
}

function extractFullMetrics(audit) {
  const a = audit.alpha || {};
  const checks = audit.checks || a.is?.checks || [];
  const subCheck = checks.find(c => c.name === 'LOW_SUB_UNIVERSE_SHARPE');
  return {
    sharpe: audit.metrics?.sharpe ?? a.is?.sharpe,
    fitness: audit.metrics?.fitness ?? a.is?.fitness,
    turnover: audit.metrics?.turnover ?? a.is?.turnover,
    returns: a.is?.returns,
    drawdown: a.is?.drawdown,
    margin: a.is?.margin,
    subUniverseSharpe: subCheck?.value,
    prodCorr: audit.metrics?.prodCorr ?? a.is?.prodCorrelation,
    selfCorr: audit.metrics?.selfCorr ?? a.is?.selfCorrelation,
    investabilityRatio: audit.metrics?.investabilityRatio
  };
}

async function submitQualifiedAlpha(clientRef, db, rec, audit) {
  const alphaId = rec.alphaId;
  if (!alphaId) return false;
  if (rec.category === 'SUBMITTED') return true;

  // Double-check remote status before submitting
  clientRef = await ensureConnected(clientRef);
  const remote = await clientRef.client.evaluate(`(async () => {
    const r = await window.NF('/alphas/${alphaId}');
    return r.ok ? await r.json() : null;
  })()`);
  if (remote && (remote.status === 'ACTIVE' || remote.status === 'SUBMITTED' || remote.stage === 'OS')) {
    db.setCategory(rec.uid, 'SUBMITTED', {
      submission: { status: remote.status, date: remote.dateSubmitted || new Date().toISOString(), submissionId: alphaId }
    });
    log(`Alpha ${alphaId} is already ${remote.status} in OS.`);
    return true;
  }

  isSubmitting = true;
  try {
    const region = rec.settings?.region || 'USA';
    const neut = rec.settings?.neutralization || 'INDUSTRY';
    const cleanName = `Auto_${region}_${neut.slice(0, 3)}_${alphaId.slice(0, 5)}`;
    const desc = await clientRef.client.evaluate(`window.GEN_DESC(${JSON.stringify({
      settings: { region, neutralization: neut },
      regular: { code: rec.expr, operatorCount: audit?.alpha?.regular?.operatorCount || 6 }
    })}, ${JSON.stringify(rec.metrics?.prodCorr ?? 'low')})`);

    log(`Naming & describing qualified alpha ${alphaId} as "${cleanName}"...`);
    await clientRef.client.evaluate(`await window.NAME('${alphaId}', ${JSON.stringify(cleanName)}, ${JSON.stringify(desc)})`);
    await sleep(1500);

    log(`Submitting qualified alpha ${alphaId} to WorldQuant BRAIN...`);
    const subRes = await clientRef.client.evaluate(`await window.SUBMIT('${alphaId}')`);
    if (subRes && (subRes.ok || subRes.status === 200 || subRes.status === 201)) {
      let verify = null;
      let verifiedStatus = 'UNSUBMITTED';
      let verifiedStage = 'IS';
      for (let vAttempt = 0; vAttempt < 8; vAttempt++) {
        await sleep(5000);
        verify = await clientRef.client.evaluate(`(async () => {
          const r = await window.NF('/alphas/${alphaId}');
          return r.ok ? await r.json() : null;
        })()`);
        verifiedStatus = verify?.status || 'UNSUBMITTED';
        verifiedStage = verify?.stage || 'IS';
        if (verifiedStatus === 'ACTIVE' || verifiedStatus === 'SUBMITTED' || verifiedStage === 'OS') {
          break;
        }
      }
      if (verifiedStatus === 'ACTIVE' || verifiedStatus === 'SUBMITTED' || verifiedStage === 'OS') {
        db.setCategory(rec.uid, 'SUBMITTED', {
          submission: {
            status: verifiedStatus,
            date: verify?.dateSubmitted || new Date().toISOString(),
            submissionId: alphaId
          }
        });
        log(`SUCCESS: Alpha ${alphaId} submitted and verified (${verifiedStatus} / ${verifiedStage}).`);
        return true;
      }
      db.logError(rec.uid, 'SUBMIT_VERIFY', `POST returned ${subRes.status} but stage=${verifiedStage}, status=${verifiedStatus} after 40s`);
      log(`Submission of ${alphaId} returned ${subRes.status} but verification shows ${verifiedStatus}/${verifiedStage} after 40s.`);
      return false;
    } else {
      const errMsg = `HTTP ${subRes?.status}: ${subRes?.text || 'Unknown submission error'}`;
      db.logError(rec.uid, 'SUBMIT', errMsg);
      log(`Submission failed for ${alphaId}: ${errMsg}`);
      return false;
    }
  } finally {
    isSubmitting = false;
  }
}

async function processCompletedAlpha(clientRef, db, metadata, rec, alphaId) {
  db.setCategory(rec.uid, 'SIMULATED', { alphaId, simLocation: null });

  // Fast pre-check (0.3s): skip 14-minute /check polling if baseline metrics already fail
  clientRef = await ensureConnected(clientRef);
  const fastAlpha = await clientRef.client.evaluate(`(async () => {
    const r = await window.NF('/alphas/${alphaId}');
    return r.ok ? await r.json() : null;
  })()`);

  if (fastAlpha && fastAlpha.is) {
    const sh = fastAlpha.is.sharpe;
    const fit = fastAlpha.is.fitness;
    const to = fastAlpha.is.turnover;
    const fastReasons = [];
    if (sh === undefined || sh < 1.25) fastReasons.push(`Sharpe ${sh} < 1.25`);
    if (fit === undefined || fit < 1.0) fastReasons.push(`Fitness ${fit} < 1.0`);
    if (to === undefined || to < 0.01 || to > 0.70) fastReasons.push(`Turnover ${((to || 0) * 100).toFixed(1)}% outside 1%-70%`);

    if (fastReasons.length > 0) {
      const fastMetrics = {
        sharpe: sh,
        fitness: fit,
        turnover: to,
        returns: fastAlpha.is.returns,
        drawdown: fastAlpha.is.drawdown,
        margin: fastAlpha.is.margin
      };
      db.setCategory(rec.uid, 'REJECTED', { alphaId, metrics: fastMetrics, reasons: fastReasons });
      log(`FAST-REJECTED: ${alphaId} | Sharpe ${sh} | Fitness ${fit} | Reasons: ${fastReasons.join('; ')}`);

      const improvements = diagnoseAndImprove(db.findByUid(rec.uid), db, metadata);
      if (improvements.length > 0) {
        db.setCategory(rec.uid, 'REJECTED', { improved: true });
        for (const child of improvements) {
          const saved = db.upsertAlpha({ ...child, category: 'GENERATED' });
          db.setCategory(saved.uid, 'VALIDATED');
          log(`IMPROVE: Generated child ${saved.uid} (gen ${saved.generation}) from ${alphaId}`);
        }
      }
      db.writeDashboard();
      return clientRef;
    }
  }

  log(`Fast-check PASSED for ${alphaId} (Sharpe ${fastAlpha?.is?.sharpe}, Fit ${fastAlpha?.is?.fitness}). Running full 8-gate audit...`);
  const audited = await auditWithRetry(clientRef, alphaId);
  clientRef = audited.clientRef;
  const audit = audited.audit;
  const metrics = extractFullMetrics(audit);

  if (audit.pass) {
    db.setCategory(rec.uid, 'QUALIFIED', { alphaId, metrics, reasons: [] });
    log(`QUALIFIED: ${alphaId} | Sharpe ${metrics.sharpe} | Fitness ${metrics.fitness} | TO ${(metrics.turnover * 100).toFixed(1)}%`);
    await submitQualifiedAlpha(clientRef, db, db.findByUid(rec.uid), audit);
  } else {
    const failInfo = classifyFailure(audit.reasons || [], rec.errorLogs || []);
    db.setCategory(rec.uid, 'REJECTED', { alphaId, metrics, reasons: audit.reasons || [] });
    const rejectedRec = db.findByUid(rec.uid);
    if (rejectedRec) rejectedRec.failureAnalysis = failInfo;
    log(`REJECTED [${failInfo.failureClass}]: ${alphaId} | Sharpe ${metrics.sharpe} | Fitness ${metrics.fitness} | ${failInfo.component} | Reasons: ${(audit.reasons || []).join('; ')}`);

    // Automated Improvement Loop
    const improvements = diagnoseAndImprove(rejectedRec, db, metadata);
    if (improvements.length > 0) {
      db.setCategory(rec.uid, 'REJECTED', { improved: true });
      for (const child of improvements) {
        const saved = db.upsertAlpha({ ...child, category: 'GENERATED' });
        db.setCategory(saved.uid, 'VALIDATED');
        log(`IMPROVE: Generated child ${saved.uid} (gen ${saved.generation}) from ${alphaId}: ${saved.hypothesis}`);
      }
    }
  }
  analyzeAndBuildKB(db);
  db.writeDashboard();
  return clientRef;
}

async function startAgent(options = {}) {
  const maxCycles = options.maxCycles || Infinity;

  if (fs.existsSync(PID_FILE)) {
    const existingPid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
    if (isPidAlive(existingPid) && existingPid !== process.pid) {
      console.log(`Agent is already running (PID ${existingPid}). Use "node agent.js status" or "node agent.js stop".`);
      process.exit(0);
    }
  }

  if (fs.existsSync(STOP_SIGNAL)) {
    try { fs.unlinkSync(STOP_SIGNAL); } catch (e) {}
  }
  if (fs.existsSync(PAUSE_SIGNAL)) {
    try { fs.unlinkSync(PAUSE_SIGNAL); } catch (e) {}
  }
  fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  setAgentState('Running', { pid: process.pid });

  const cleanupPid = () => {
    try { if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE); } catch (e) {}
  };

  log('================================================================');
  log('RESEARCH STARTED - WorldQuant BRAIN Autonomous Alpha Agent');
  log('================================================================');

  const db = new AlphaDB();
  db.data.sessionStats.runs = (db.data.sessionStats.runs || 0) + 1;
  db.data.sessionStats.lastStart = new Date().toISOString();
  db.save();

  let clientRef;
  try {
    clientRef = await getClient();
    log(`Authenticated as: ${clientRef.me}`);
  } catch (err) {
    log(`AUTHENTICATION REQUIRED: ${err.message}`);
    cleanupPid();
    process.exit(1);
  }

  let metadata;
  try {
    log('Loading accessible BRAIN datasets, fields, and operators...');
    metadata = await refreshMetadata(clientRef.client, false);
    log(`Loaded ${metadata.operators.length} operators and ${Object.keys(metadata.fieldsByDataset).length} datasets.`);
  } catch (err) {
    log(`Metadata load warning (using cache): ${err.message}`);
    metadata = require('./alpha_validator.js').loadCachedMetadata();
  }

  try {
    log('Syncing existing BRAIN account alphas (OS & IS) into local database...');
    const remoteAlphas = await clientRef.client.evaluate('await window.GET_MY_ALPHAS(50, 10)');
    const syncStats = db.syncRemoteAlphas(remoteAlphas || []);
    log(`Synced account alphas: +${syncStats.added} new, ${syncStats.updated} updated.`);
  } catch (err) {
    log(`Account sync warning: ${err.message}`);
  }

  // PHASE 1 & 2: Historical Alpha Analysis BEFORE generating new Alphas
  log('PHASE 1-2: Analyzing historical submitted and rejected alphas...');
  let kb = analyzeAndBuildKB(db);
  const topPats = (kb.summary.preferredPatterns || []).slice(0, 4).map(p => `${p.pattern}(win=${p.submitted},sh=${p.avgSharpe})`).join(', ');
  const avoidPats = (kb.summary.avoidedPatterns || []).map(p => p.pattern).join(', ') || 'none';
  log(`Research KB updated (${kb.summary.analyzedAlphas} alphas). Top patterns: [${topPats}] | Avoided: [${avoidPats}]`);

  db.writeDashboard();

  // Resume any QUALIFIED alphas awaiting submission
  for (const q of db.getByCategory('QUALIFIED')) {
    if (isStopRequested()) break;
    if (q.alphaId) {
      try {
        const audited = await auditWithRetry(clientRef, q.alphaId);
        clientRef = audited.clientRef;
        if (audited.audit.pass) {
          await submitQualifiedAlpha(clientRef, db, q, audited.audit);
        } else {
          db.setCategory(q.uid, 'REJECTED', { reasons: audited.audit.reasons || [] });
        }
      } catch (e) {
        db.logError(q.uid, 'RESUME_QUALIFIED', e.message);
      }
    }
  }

  // Resume any SIMULATING jobs from prior session
  const activeSims = [];
  for (const s of db.getByCategory('SIMULATING')) {
    if (s.simLocation) {
      activeSims.push({ uid: s.uid, location: s.simLocation, startedAt: Date.now() });
    } else {
      db.setCategory(s.uid, 'VALIDATED');
    }
  }

  let cycles = 0;
  while (!isStopRequested() && cycles < maxCycles) {
    cycles++;

    // Handle Pause: wait for active simulations/submissions to finish, then pause before picking up next Alpha
    if (isPauseRequested()) {
      if (activeSims.length === 0 && !isSubmitting) {
        setAgentState('Paused', { pid: process.pid });
        log('PAUSED - Current operation finished. Waiting for Resume...');
        while (isPauseRequested() && !isStopRequested()) {
          await sleep(1500);
        }
        if (isStopRequested()) break;
        setAgentState('Running', { pid: process.pid });
        log('RESUMED - Continuing Alpha research from saved state.');
      }
    }

    // Generate new batch if VALIDATED queue is low and stop/pause is not requested
    if (!isStopRequested() && !isPauseRequested() && db.getByCategory('VALIDATED').length === 0 && activeSims.length < MAX_CONCURRENT_SIMS) {
      kb = analyzeAndBuildKB(db);
      log('PHASE 3-4: Generating knowledge-guided batch of 100+ Alpha candidates...');
      const batch = generateCandidateBatch(db, metadata, 100, kb);
      let addedCount = 0;
      for (const cand of batch) {
        const rec = db.upsertAlpha({ ...cand, category: 'GENERATED' });
        const v = validateAlpha(rec.expr, rec.settings, metadata, null);
        if (v.valid) {
          db.setCategory(rec.uid, 'VALIDATED');
          addedCount++;
        } else {
          db.setCategory(rec.uid, 'REJECTED', { reasons: v.errors });
        }
      }
      log(`Generated and validated ${addedCount} new Alpha candidates.`);
      db.writeDashboard();
      if (addedCount === 0 && activeSims.length === 0) {
        log('No fresh unsimulated candidates remaining in current hypothesis pool. Waiting 30s...');
        await sleep(30000);
      }
    }

    // Fill free simulation slots (up to 3) unless stop or pause requested
    while (!isStopRequested() && !isPauseRequested() && activeSims.length < MAX_CONCURRENT_SIMS) {
      const next = db.getByCategory('VALIDATED')[0];
      if (!next) break;

      try {
        clientRef = await ensureConnected(clientRef);
        const postRes = await clientRef.client.evaluate(
          `await window.POST_SIM(${JSON.stringify(next.expr)}, ${JSON.stringify(next.settings)})`
        );
        if (postRes && postRes.ok && postRes.location) {
          db.setCategory(next.uid, 'SIMULATING', { simLocation: postRes.location });
          activeSims.push({ uid: next.uid, location: postRes.location, startedAt: Date.now() });
          log(`SIMULATING [${activeSims.length}/${MAX_CONCURRENT_SIMS}] ${next.uid} (${next.theme}): ${next.expr}`);
        } else {
          const errStr = String(postRes?.err || 'Unknown POST_SIM error');
          if (errStr.includes('CONCURRENT_SIMULATION_LIMIT_EXCEEDED')) {
            log('BRAIN concurrent simulation limit reached; backing off 15s...');
            await sleep(15000);
            break;
          } else {
            db.logError(next.uid, 'POST_SIM', errStr);
            db.setCategory(next.uid, 'REJECTED', { reasons: [errStr] });
            log(`Simulation rejected at submit for ${next.uid}: ${errStr}`);
          }
        }
      } catch (err) {
        db.logError(next.uid, 'POST_SIM_EXCEPTION', err.message);
        log(`Error queueing ${next.uid}: ${err.message}`);
        if (String(err.message).includes('NOT logged in')) {
          log('Authentication expired. Stopping gracefully so user can re-login.');
          fs.writeFileSync(STOP_SIGNAL, 'AUTH_EXPIRED', 'utf8');
          break;
        }
        await sleep(5000);
        break;
      }
    }

    if (activeSims.length === 0) {
      if (isStopRequested()) break;
      await sleep(3000);
      continue;
    }

    // Poll active simulations
    await sleep(5000);
    for (let i = activeSims.length - 1; i >= 0; i--) {
      const job = activeSims[i];
      const rec = db.findByUid(job.uid);
      if (!rec) {
        activeSims.splice(i, 1);
        continue;
      }

      if (Date.now() - job.startedAt > 12 * 60 * 1000) {
        db.logError(rec.uid, 'SIM_TIMEOUT', 'Simulation timed out after 12 minutes');
        db.setCategory(rec.uid, 'REJECTED', { reasons: ['Simulation timeout'], simLocation: null });
        activeSims.splice(i, 1);
        continue;
      }

      try {
        clientRef = await ensureConnected(clientRef);
        const pollRes = await clientRef.client.evaluate(`await window.POLL_SIM('${job.location}')`);
        if (pollRes && pollRes.done) {
          activeSims.splice(i, 1);
          if (pollRes.alphaId) {
            clientRef = await processCompletedAlpha(clientRef, db, metadata, rec, pollRes.alphaId);
          } else {
            const errMsg = pollRes.err || 'Simulation failed on server';
            db.logError(rec.uid, 'POLL_SIM', errMsg);
            db.setCategory(rec.uid, 'REJECTED', { reasons: [errMsg], simLocation: null });
            log(`Simulation failed for ${rec.uid}: ${errMsg}`);
          }
        }
      } catch (err) {
        db.logError(rec.uid, 'POLL_EXCEPTION', err.message);
      }
    }
  }

  // Graceful shutdown: never interrupt an active submission
  while (isSubmitting) {
    await sleep(500);
  }

  db.data.sessionStats.lastStop = new Date().toISOString();
  db.save();
  db.writeDashboard();
  try { await clientRef.client.close(); } catch (e) {}
  try { if (fs.existsSync(STOP_SIGNAL)) fs.unlinkSync(STOP_SIGNAL); } catch (e) {}
  try { if (fs.existsSync(PAUSE_SIGNAL)) fs.unlinkSync(PAUSE_SIGNAL); } catch (e) {}
  setAgentState('Finished', { pid: null });
  cleanupPid();

  const counts = db.getCounts();
  log('================================================================');
  log('RESEARCH STOPPED - Progress and logs saved.');
  log(`Counts: ${CATEGORIES.map(c => `${c}=${counts[c]}`).join(' | ')}`);
  log(`Pending simulations preserved for resume: ${activeSims.length}`);
  log('================================================================');
  process.exit(0);
}

async function stopAgent() {
  if (!fs.existsSync(PID_FILE)) {
    console.log('Agent is not currently running.');
    return showStatus();
  }
  const pid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
  fs.writeFileSync(STOP_SIGNAL, new Date().toISOString(), 'utf8');
  console.log(`Stop signal sent to agent (PID ${pid}). Waiting for safe checkpoint...`);

  for (let i = 0; i < 60; i++) {
    if (!fs.existsSync(PID_FILE) || !isPidAlive(pid)) {
      if (fs.existsSync(PID_FILE)) {
        try { fs.unlinkSync(PID_FILE); } catch (e) {}
      }
      console.log('Research stopped cleanly. All progress saved.');
      return showStatus();
    }
    await sleep(500);
  }
  console.log('Agent is finishing an active submission or audit; stop.signal remains active.');
  return showStatus();
}

function showStatus() {
  const db = new AlphaDB();
  db.writeDashboard();
  const counts = db.getCounts();
  const running = fs.existsSync(PID_FILE) && isPidAlive(parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10));

  console.log('================================================================');
  console.log(`WORLDQUANT BRAIN AUTONOMOUS AGENT | Status: ${running ? 'RUNNING' : 'STOPPED'}`);
  console.log('================================================================');
  for (const c of CATEGORIES) {
    console.log(`  ${c.padEnd(12)}: ${counts[c]}`);
  }
  console.log(`  TOTAL       : ${counts.TOTAL}`);
  console.log('----------------------------------------------------------------');
  const recentSub = db.getByCategory('SUBMITTED').slice(-5);
  if (recentSub.length > 0) {
    console.log('Recent Submitted/OS Alphas:');
    for (const a of recentSub) {
      console.log(`  • ${a.alphaId} | Sharpe:${a.metrics?.sharpe ?? '-'} | Fit:${a.metrics?.fitness ?? '-'} | ${a.expr}`);
    }
  }
  console.log(`Dashboard written to: ${path.join(__dirname, 'dashboard.md')}`);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = (args[0] || 'status').toLowerCase();
  const maxArg = args.find(a => a.startsWith('--max-cycles='));
  const maxCycles = maxArg ? parseInt(maxArg.split('=')[1], 10) : Infinity;

  if (cmd === 'start') {
    await startAgent({ maxCycles });
  } else if (cmd === 'stop') {
    await stopAgent();
  } else if (cmd === 'pause') {
    fs.writeFileSync(PAUSE_SIGNAL, new Date().toISOString(), 'utf8');
    console.log('Pause signal sent. Agent will finish current operation and pause.');
  } else if (cmd === 'resume') {
    if (fs.existsSync(PAUSE_SIGNAL)) fs.unlinkSync(PAUSE_SIGNAL);
    console.log('Resume signal sent.');
  } else if (cmd === 'status' || cmd === 'dashboard') {
    showStatus();
  } else {
    console.log('Usage: node agent.js [start|pause|resume|stop|status]');
  }
}

main().catch(err => {
  console.error('Agent fatal error:', err);
  process.exit(1);
});
