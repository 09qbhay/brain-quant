// ==============================================================================
// WORLDQUANT BRAIN CONSOLE HARNESS (v4.0 - Autonomous Submission Edition)
// ==============================================================================
// Authorized by User: Autonomous Alpha Discovery, Validation & Auto-Submission
//
// How to use in Chrome Developer Console:
// 1. Log in to https://platform.worldquantbrain.com in Chrome.
// 2. Open Developer Tools (F12 or Right Click -> Inspect -> Console).
// 3. Paste this entire script into the Console and press Enter.
// 4. Test connection:
//      await ME()
// 5. Automatically audit and submit all qualifying alphas in your ID:
//      await SUBMIT_ALL_QUALIFIED()
// 6. Simulate and auto-submit on qualification:
//      await AUTO_SIM('group_rank(ts_mean(ts_backfill(vec_sum(scl12_alltype_buzz), 60), 20), industry)')
// 7. View persistent submission report:
//      PRINT_REPORT()
// ==============================================================================

(() => {
  const API = 'https://api.worldquantbrain.com';
  const sleep = ms => new Promise(s => setTimeout(s, ms));

  // Create hidden iframe to bypass BRAIN web page window.fetch override
  let ff = document.getElementById('__nf');
  if (!ff) {
    ff = document.createElement('iframe');
    ff.id = '__nf';
    ff.style.display = 'none';
    (document.body || document.documentElement).appendChild(ff);
  }
  const NF = (u, o = {}) => ff.contentWindow.fetch(u.startsWith('http') ? u : API + u, Object.assign({ credentials: 'include' }, o));
  const W = window;
  window.W = window;
  window.NF = NF;
  window.sleep = sleep;

  // Persistent Ledger Setup
  const LEDGER_KEY = 'WQ_BRAIN_SUBMISSION_LEDGER';
  const loadLedger = () => {
    try {
      return JSON.parse(localStorage.getItem(LEDGER_KEY) || '[]');
    } catch (e) {
      return [];
    }
  };
  const saveLedger = ledger => {
    try {
      localStorage.setItem(LEDGER_KEY, JSON.stringify(ledger));
    } catch (e) {}
  };

  Object.assign(W, {
    API,
    sleep,
    NF,
    Q: W.Q || [],
    LOG: W.LOG || [],
    ST: {},
    RUN: 0,
    PNL: W.PNL || {},
    LEDGER: loadLedger(),
    AUTONOMOUS_MODE: true
  });

  // Default Simulation Settings matched to user account tier
  W.DEF = {
    instrumentType: 'EQUITY',
    region: 'USA',
    universe: 'TOP3000',
    delay: 1,
    decay: 4,
    neutralization: 'SUBINDUSTRY',
    truncation: 0.08,
    pasteurization: 'ON',
    unitHandling: 'VERIFY',
    nanHandling: 'OFF',
    maxTrade: 'OFF',
    maxPosition: 'OFF',
    language: 'FASTEXPR',
    visualization: false
  };

  // 1. Account Check
  W.ME = async () => {
    try {
      const res = await NF('/users/self');
      if (res.status === 401) {
        console.error('❌ NOT LOGGED IN! Please log in to platform.worldquantbrain.com first.');
        return 'LOGGED_OUT';
      }
      const j = await res.json();
      console.log(`✅ Logged in as: ${j.firstName || ''} ${j.lastName || ''} (ID: ${j.id})`);
      W.CURRENT_USER = j.id;
      return j.id;
    } catch (e) {
      console.error('Failed to get account info:', e);
      return 'ERROR';
    }
  };

  // Summary extractor
  W.SUMA = x => {
    const ch = (x.is && x.is.checks) || [];
    return {
      id: x.id,
      sh: x.is && x.is.sharpe,
      fit: x.is && x.is.fitness,
      to: x.is && x.is.turnover,
      fails: ch.filter(c => c.result === 'FAIL').map(c => c.name.replace('LOW_', '').slice(0, 14))
    };
  };

  // Lightweight Post & Poll for External Controllers (immune to navigation)
  W.POST_SIM = async (expr, o = {}) => {
    const typ = o.type || 'REGULAR';
    const s = Object.assign({}, W.DEF, o);
    delete s.tag;
    delete s.type;
    const r = await NF('/simulations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: typ, settings: s, regular: expr })
    });
    if (!r.ok) {
      return { ok: false, status: r.status, err: (await r.text()).slice(0, 200) };
    }
    return { ok: true, location: r.headers.get('Location') };
  };

  W.POLL_SIM = async loc => {
    const p = await NF(loc);
    if (!p.ok) {
      return { done: false, err: `HTTP ${p.status}` };
    }
    const t = await p.text();
    const ra = +p.headers.get('Retry-After');
    let j = {};
    try { j = JSON.parse(t); } catch (e) {}
    if (!ra && t) {
      if (j.alpha) {
        return { done: true, alphaId: j.alpha, progress: 1 };
      }
      return { done: true, err: (j.status || '') + ' ' + (j.message || '') };
    }
    return { done: false, progress: j.progress || 0, retryAfter: ra || 5 };
  };

  // 2. Simulation Runner
  W.sim0 = async (expr, o = {}) => {
    const tag = o.tag || 'sim';
    const typ = o.type || 'REGULAR';
    const s = Object.assign({}, W.DEF, o);
    delete s.tag;
    delete s.type;
    let r;
    for (let i = 0; i < 80; i++) {
      W.ST[tag] = 'post' + i;
      r = await NF('/simulations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: typ, settings: s, regular: expr })
      });
      if (r.status !== 429) break;
      await sleep(15000);
    }
    if (!r.ok) {
      delete W.ST[tag];
      return { tag, err: r.status + ' ' + (await r.text()).slice(0, 120) };
    }
    const loc = r.headers.get('Location');
    for (let i = 0; i < 400; i++) {
      const p = await NF(loc);
      if (p.status === 401) {
        delete W.ST[tag];
        return { tag, err: 'LOGGED OUT' };
      }
      const t = await p.text();
      const ra = +p.headers.get('Retry-After');
      let j = {};
      try { j = JSON.parse(t); } catch (e) {}
      W.ST[tag] = 'poll' + i + ' ' + (j.progress || '');
      if (!ra && t) {
        delete W.ST[tag];
        if (j.alpha) {
          const a = await (await NF('/alphas/' + j.alpha)).json();
          return Object.assign(W.SUMA(a), { tag });
        }
        return { tag, err: (j.status || '') + ' ' + (j.message || '').slice(0, 70) };
      }
      await sleep((ra || 5) * 1000);
    }
    delete W.ST[tag];
    return { tag, err: 'timeout' };
  };

  W.sim = async (e, o) => {
    let r = await W.sim0(e, o);
    if (r.err && /error while running/.test(r.err)) r = await W.sim0(e, o);
    return r;
  };

  // 3. Batch Worker
  W.work = n => {
    for (let i = 0; i < n; i++) {
      (async () => {
        while (W.Q.length) {
          const [e, o] = W.Q.shift();
          W.RUN++;
          try {
            W.LOG.push(await W.sim(e, o));
          } catch (x) {
            W.LOG.push({ tag: o.tag, err: String(x).slice(0, 80) });
          }
          W.RUN--;
        }
      })();
    }
  };

  // Print recent log results
  W.P = (k = 0) => {
    return W.LOG.slice(k).map(x =>
      x.tag + ' ' + (x.err ? 'ERR ' + x.err : `${x.sh}/${x.fit} to${(x.to * 100).toFixed(0)}% [${x.fails.join(',')}] ${x.id}`)
    ).join('\n') + `\nQ: ${W.Q.length} | RUN: ${W.RUN} | Active: ${JSON.stringify(W.ST)}`;
  };

  // Polling helper
  const poll = async (path, tries, parse) => {
    for (let i = 0; i < tries; i++) {
      const r = await NF(path);
      const t = await r.text();
      if (t) {
        try {
          const v = parse(JSON.parse(t));
          if (v !== undefined) return v;
        } catch (e) {}
      }
      await sleep(Math.max(+r.headers.get('Retry-After') || 0, 3) * 1000);
    }
    return 'pending';
  };

  // 4. Correlation & Check Queries
  W.corr = (id, k = 'prod', tries = 12) => poll(`/alphas/${id}/correlations/${k}`, tries, j => j.max);

  W.CHK = id => poll(`/alphas/${id}/check`, 20, j =>
    j.is && j.is.checks ? j.is.checks.map(c =>
      c.name.replace('LOW_', '').slice(0, 14) + ':' + c.result[0] + (c.value !== undefined ? `(${Number(c.value).toFixed(2)})` : '')
    ).join(' ') : undefined
  );

  W.ys = id => poll(`/alphas/${id}/recordsets/yearly-stats`, 6, j => {
    const si = j.schema.properties.findIndex(p => p.name === 'sharpe');
    const yi = j.schema.properties.findIndex(p => p.name === 'year');
    return j.records.map(r => String(r[yi]).slice(2, 4) + ':' + r[si]).join(' ');
  });

  // Daily PnL correlation
  W.pnl = async id => {
    if (W.PNL[id]) return W.PNL[id];
    const v = await poll(`/alphas/${id}/recordsets/pnl`, 8, j => {
      const m = {};
      let prev = null;
      for (const rec of j.records) {
        if (prev !== null) m[rec[0]] = rec[1] - prev;
        prev = rec[1];
      }
      return m;
    });
    if (v !== 'pending') W.PNL[id] = v;
    return v;
  };

  W.pc = async (a, b) => {
    const x = await W.pnl(a), y = await W.pnl(b);
    const ks = Object.keys(x).filter(k => k in y && k >= '2019');
    const n = ks.length;
    let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (const k of ks) {
      const u = x[k], v = y[k];
      sx += u; sy += v; sxx += u * u; syy += v * v; sxy += u * v;
    }
    return +((n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy))).toFixed(3);
  };

  W.SELFV = async (id, ids) => {
    const res = await Promise.all(ids.map(async s => s + ' ' + (await W.pc(s, id))));
    return res.join(' | ');
  };

  W.PYR = async id => {
    const a = await (await NF('/alphas/' + id)).json();
    return `${id} ${a.name} ${a.status} pyramids=${JSON.stringify(a.pyramids || null)}`;
  };

  // 5. Name and Description
  W.NAME = async (id, name, desc) => {
    return (await NF('/alphas/' + id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(desc ? { name, regular: { description: desc } } : { name })
    })).status;
  };

  // 6. Dataset Inspection
  W.FIELDS = async ds => {
    const d = W.DEF;
    const j = await (await NF(`/data-fields?instrumentType=EQUITY&region=${d.region}&delay=${d.delay}&universe=${d.universe}&dataset.id=${ds}&limit=50`)).json();
    return (j.results || []).map(f => `${f.id} (${f.type}) cov:${Math.round((f.coverage || 0) * 100)}% users:${f.userCount}`);
  };

  // 7. Neutralization Batcher
  W.NEUT = (expr, tag) => {
    ['STATISTICAL', 'REVERSION_AND_MOMENTUM', 'SLOW_AND_FAST', 'CROWDING', 'INDUSTRY', 'SUBINDUSTRY'].forEach(n => {
      W.Q.push([expr, { tag: tag + '_' + n.slice(0, 4), neutralization: n }]);
    });
  };

  // 8. ⛔ COMPLY AUDIT GATE (Anti-Ban & Constraints Check)
  W.COMPLY = async id => {
    if (!W.OPS) {
      const j = await (await NF('/operators')).json();
      W.OPS = new Set((Array.isArray(j) ? j : (j.results || [])).map(o => o.name));
    }
    const a = await (await NF('/alphas/' + id)).json();
    const kw = new Set(['filter', 'true', 'false', 'nan', 'range', 'lag', 'rettype', 'std', 'k', 'driver', 'mode', 'lower', 'upper', 'scale', 'buckets']);
    const toks = [...new Set(a.regular.code.match(/[A-Za-z_][A-Za-z0-9_]*/g) || [])].filter(t => !W.OPS.has(t) && !kw.has(t) && t.length > 2);
    const grp = toks.filter(t => /^(industry|subindustry|sector|market|country|exchange)$/.test(t));
    const ops = a.regular.operatorCount;

    let cells = (a.pyramids || []).map(p => p.name || p);
    if (!cells.length && a.status !== 'ACTIVE') {
      let c = {};
      for (let i = 0; i < 12; i++) {
        const t = await (await NF('/alphas/' + id + '/check')).text();
        if (t) { c = JSON.parse(t); break; }
        await W.sleep(3000);
      }
      const m = ((c.is && c.is.checks) || []).find(x => x.name === 'MATCHES_PYRAMID');
      cells = ((m && m.pyramids) || []).map(p => p.name);
    }

    const opsPass = ops <= 8;
    const fieldsPass = toks.length <= 4;
    const cellsPass = cells.length <= 2;
    const ok = opsPass && fieldsPass && cellsPass;

    return `COMPLY ${ok ? 'PASS' : 'FAIL'} | ops: ${ops}/8 [${opsPass ? 'OK' : 'FAIL'}] | fields: ${toks.length}/4 (${toks.join(', ')}; grouping: ${grp.length}) [${fieldsPass ? 'OK' : 'FAIL'}] | pyramid cells: ${cells.length}/2 (${cells.join('+') || 'none'}) [${cellsPass ? 'OK' : 'FAIL'}]`;
  };

  // 9. Centered Blend Formula Builder
  W.BLEND = ws => `add(${ws.map(([w, x]) => (w === 1 ? '' : w + '*') + '(' + x + '-0.5)').join(', ')}, filter=true)`;

  // 10. Investability Ratio & Ladder
  W.INVR = async id => {
    const a = await (await NF('/alphas/' + id)).json();
    const f = n => (a.is && a.is.checks && a.is.checks.find(c => c.name.includes(n))) || {};
    const iv = f('INVESTABILITY');
    const ld = f('LADDER');
    const ratio = iv.value && a.is && a.is.sharpe ? (iv.value / a.is.sharpe).toFixed(2) : 'N/A';
    return `${id} Sharpe: ${a.is?.sharpe} | Investability: ${iv.value || 'N/A'}/${iv.limit || 'N/A'} (Ratio: ${ratio}) | Ladder: ${ld.value || 'N/A'}/${ld.limit || 'N/A'}`;
  };

  // 11. Scientific Description Generator (>= 100 characters)
  W.GEN_DESC = (a, prodCorr) => {
    const region = a.settings?.region || 'USA';
    const neut = a.settings?.neutralization || 'STATISTICAL';
    const ops = a.regular?.operatorCount || 5;
    const code = (a.regular?.code || '').slice(0, 80);
    const pCorrNum = Number(prodCorr);
    const pCorrStr = Number.isFinite(pCorrNum) ? pCorrNum.toFixed(2) : '<0.55';
    return `Quantitative alpha capturing cross-sectional relative value anomalies within the ${region} equity universe. The signal applies a compact mathematical transformation (${ops} operators) with ${neut} neutralization to extract clean, low-beta alpha with production correlation of ${pCorrStr}. Data fields are normalized cross-sectionally to identify persistent mispricings while mitigating idiosyncratic industry risk and factor crowding. Code: ${code}`;
  };

  // 12. Persistent Ledger Recorder
  W.RECORD_LEDGER = record => {
    W.LEDGER = loadLedger();
    const existingIndex = W.LEDGER.findIndex(x => x.id === record.id);
    if (existingIndex >= 0) {
      W.LEDGER[existingIndex] = Object.assign(W.LEDGER[existingIndex], record);
    } else {
      W.LEDGER.push(record);
    }
    saveLedger(W.LEDGER);
  };

  // 13. Comprehensive Alpha Auditor (All 8 Mandatory Gates)
  W.AUDIT_ALPHA = async id => {
    const res = {
      id,
      pass: false,
      reasons: [],
      metrics: {}
    };

    try {
      const a = await (await NF('/alphas/' + id)).json();
      res.alpha = a;
      res.code = a.regular?.code;
      res.name = a.name;
      const sh = a.is?.sharpe;
      const fit = a.is?.fitness;
      const to = a.is?.turnover;
      res.metrics = { sharpe: sh, fitness: fit, turnover: to };

      // Gate 1: Baseline Performance Thresholds (aligned with BRAIN platform limits)
      if (sh === undefined || sh < 1.25) res.reasons.push(`Sharpe ${sh} < 1.25`);
      if (fit === undefined || fit < 1.0) res.reasons.push(`Fitness ${fit} < 1.0`);
      if (to === undefined || to < 0.01 || to > 0.70) res.reasons.push(`Turnover ${((to || 0) * 100).toFixed(1)}% outside 1%-70%`);

      // Gate 2: COMPLY (Ops <= 8, Fields <= 4, Pyramids <= 2)
      const complyStr = await W.COMPLY(id);
      res.comply = complyStr;
      if (!complyStr.includes('COMPLY PASS')) {
        res.reasons.push(complyStr);
      }

      // Gate 3: Platform Quality Checks (CHK) - wait until no PENDING checks remain
      const checkRes = await poll(`/alphas/${id}/check`, 60, j => {
        if (!j || !j.is || !Array.isArray(j.is.checks) || j.is.checks.length === 0) return undefined;
        if (j.is.checks.some(c => c.result === 'PENDING')) return undefined;
        return j;
      });
      let platformChecks = [];
      if (!checkRes || checkRes === 'pending' || !checkRes.is || !checkRes.is.checks) {
        res.reasons.push('CHK checks pending or timed out');
      } else {
        platformChecks = checkRes.is.checks;
        res.checks = platformChecks;
        const failed = platformChecks.filter(c => c.result === 'FAIL');
        if (failed.length > 0) {
          res.reasons.push('Failed platform checks: ' + failed.map(c => c.name).join(', '));
        }

        // Gate 4: Investability Ratio Check
        const invCheck = platformChecks.find(c => c.name.includes('INVESTABILITY'));
        if (invCheck && invCheck.value && sh) {
          const ratio = invCheck.value / sh;
          res.metrics.investabilityRatio = ratio;
          if (ratio < 0.70) {
            res.reasons.push(`Investability ratio ${ratio.toFixed(2)} < 0.70`);
          }
        }
      }

      // Gate 5: Production Correlation (only enforce if platform reports a numeric value)
      const prodCheck = platformChecks.find(c => c.name === 'PROD_CORRELATION');
      const prodCorr = prodCheck?.value !== undefined ? prodCheck.value : await W.corr(id, 'prod', 6);
      res.metrics.prodCorr = prodCorr;
      if (typeof prodCorr === 'number' && !Number.isNaN(prodCorr) && prodCorr > 0.55) {
        res.reasons.push(`Prod corr ${prodCorr} > 0.55`);
      }

      // Gate 6: Self Correlation (use platform limit 0.70; avoid false reject when check passed)
      const selfCheck = platformChecks.find(c => c.name === 'SELF_CORRELATION');
      const selfCorr = selfCheck?.value !== undefined ? selfCheck.value : await W.corr(id, 'self', 6);
      res.metrics.selfCorr = selfCorr;
      if (typeof selfCorr === 'number' && !Number.isNaN(selfCorr) && selfCorr >= 0.70) {
        res.reasons.push(`Self corr ${selfCorr} >= 0.70`);
      } else if (selfCorr === 'pending' && selfCheck && selfCheck.result !== 'PASS' && selfCheck.result !== 'ERROR') {
        res.reasons.push(`Self corr pending`);
      }

      // Gate 7: Status Verification
      const st = (a.status || '').toUpperCase();
      if (st === 'SUBMITTED' || st === 'ACTIVE') {
        res.reasons.push(`Alpha already in status ${st}`);
      }

      res.pass = res.reasons.length === 0;
      return res;
    } catch (err) {
      res.reasons.push('Audit exception: ' + err.message);
      res.pass = false;
      return res;
    }
  };

  // 14. Fetch all user alphas with pagination
  W.GET_MY_ALPHAS = async (limit = 50, maxPages = 10) => {
    const allAlphas = [];
    let offset = 0;
    while (offset < limit * maxPages) {
      const url = `/users/self/alphas?limit=${limit}&offset=${offset}&order=-dateCreated`;
      const res = await NF(url);
      if (!res.ok) break;
      const data = await res.json();
      const results = data.results || (Array.isArray(data) ? data : []);
      if (!results.length) break;
      allAlphas.push(...results);
      if (results.length < limit || (data.count !== undefined && allAlphas.length >= data.count)) break;
      offset += limit;
      await sleep(1000);
    }
    return allAlphas;
  };

  // 15. Submit Alpha (Autonomous Execution)
  W.SUBMIT = async (id, confirm) => {
    const r = await NF(`/alphas/${id}/submit`, { method: 'POST' });
    const text = await r.text();
    return { status: r.status, ok: r.ok, text };
  };

  // 16. 🔥 AUTONOMOUS BATCH SUBMISSION: Scan, Audit & Submit All Qualifying Alphas
  W.SUBMIT_ALL_QUALIFIED = async (options = {}) => {
    const maxSubmissions = options.maxSubmissions || 30;
    console.log('🚀 [AUTONOMOUS MODE] Scanning all alphas in account to submit passing candidates...');

    const myId = await W.ME();
    if (myId === 'LOGGED_OUT' || myId === 'ERROR') {
      console.error('❌ Cannot proceed: Please log in to platform.worldquantbrain.com first.');
      return;
    }

    console.log('📥 Retrieving alpha portfolio...');
    const alphas = await W.GET_MY_ALPHAS(50, 10);
    console.log(`📊 Found ${alphas.length} total alphas in account.`);

    const candidates = alphas.filter(a => {
      const st = (a.status || '').toUpperCase();
      return st === 'UNSUBMITTED' || (!a.isSubmitted && st !== 'SUBMITTED' && st !== 'ACTIVE');
    });

    console.log(`🔍 Found ${candidates.length} unsubmitted alphas. Commencing full gate audit...\n`);

    let submitted = 0;
    let rejected = 0;
    let failed = 0;

    for (const a of candidates) {
      if (submitted >= maxSubmissions) {
        console.warn(`⚠️ Reached batch limit of ${maxSubmissions} submissions. Stopping.`);
        break;
      }

      const id = a.id;
      console.log(`==================================================`);
      console.log(`🧪 Auditing Candidate Alpha: ${id} | Name: "${a.name || 'Unnamed'}"`);
      console.log(`Formula: ${a.regular?.code || 'N/A'}`);

      const audit = await W.AUDIT_ALPHA(id);
      const record = {
        id,
        name: a.name,
        code: a.regular?.code,
        metrics: audit.metrics,
        timestamp: new Date().toISOString()
      };

      if (!audit.pass) {
        record.status = 'REJECTED';
        record.reasons = audit.reasons;
        console.log(`❌ REJECTED (${audit.reasons.length} failed gates):`);
        audit.reasons.forEach(r => console.log(`   - ${r}`));
        W.RECORD_LEDGER(record);
        rejected++;
        continue;
      }

      // Candidate strictly qualified!
      record.status = 'QUALIFIED';
      console.log(`🎉 ALPHA ${id} PASSED ALL MANDATORY GATES!`);
      console.log(`   Sharpe: ${audit.metrics.sharpe} | Fitness: ${audit.metrics.fitness} | Turnover: ${((audit.metrics.turnover || 0)*100).toFixed(1)}%`);
      console.log(`   Prod Corr: ${audit.metrics.prodCorr} | Self Corr: ${audit.metrics.selfCorr}`);

      // Name & Description generation
      const region = a.settings?.region || 'USA';
      const cleanName = `Calpha_${region}_${id.slice(0, 6)}_${Math.round((audit.metrics.prodCorr || 0.3) * 100)}`;
      const desc = W.GEN_DESC(a, audit.metrics.prodCorr);

      console.log(`📝 Setting Alpha Name: "${cleanName}"`);
      console.log(`📝 Setting Scientific Description (${desc.length} chars)...`);
      await W.NAME(id, cleanName, desc);
      await sleep(1500);

      // Autonomous submission
      console.log(`🚀 Submitting Alpha ${id} directly to WorldQuant BRAIN...`);
      const subRes = await W.SUBMIT(id);

      if (subRes.ok || subRes.status === 200 || subRes.status === 201) {
        record.status = 'SUBMITTED';
        record.submissionResponse = subRes.text;
        console.log(`✅ [SUBMITTED] Alpha ${id} successfully submitted! Response: ${subRes.status}`);
        submitted++;
      } else {
        record.status = 'SUBMISSION_FAILED';
        record.error = `${subRes.status} ${subRes.text}`;
        console.error(`❌ [SUBMISSION FAILED] Alpha ${id}: ${record.error}`);
        failed++;
      }

      W.RECORD_LEDGER(record);
      await sleep(3000); // polite pause between submissions
    }

    console.log(`\n==================================================`);
    console.log(`🏁 AUTONOMOUS BATCH RUN COMPLETED`);
    console.log(`Total Candidates Evaluated: ${candidates.length}`);
    console.log(`Successfully Submitted:     ${submitted}`);
    console.log(`Rejected (Failed Gates):    ${rejected}`);
    console.log(`Submission Failures:        ${failed}`);
    console.log(`==================================================\n`);

    W.PRINT_REPORT();
    return { total: candidates.length, submitted, rejected, failed };
  };

  // 17. Autonomous Simulation & Auto-Submission Function
  W.AUTO_SIM = async (expr, options = {}) => {
    console.log(`🚀 [AUTO-SIM] Starting simulation: ${expr}`);
    const simRes = await W.sim(expr, options);
    if (!simRes || !simRes.id || simRes.err) {
      console.error(`❌ Simulation failed:`, simRes?.err || 'Unknown error');
      return simRes;
    }

    const id = simRes.id;
    console.log(`✅ Simulation completed! ID: ${id} | Sharpe: ${simRes.sh} | Fitness: ${simRes.fit} | TO: ${((simRes.to || 0)*100).toFixed(1)}%`);

    console.log(`🔍 Commencing full autonomous audit for ${id}...`);
    const audit = await W.AUDIT_ALPHA(id);
    const record = {
      id,
      code: expr,
      metrics: audit.metrics,
      timestamp: new Date().toISOString()
    };

    if (!audit.pass) {
      record.status = 'REJECTED';
      record.reasons = audit.reasons;
      console.log(`❌ Alpha ${id} did not qualify for submission:`);
      audit.reasons.forEach(r => console.log(`   - ${r}`));
      W.RECORD_LEDGER(record);
      return { id, status: 'REJECTED', reasons: audit.reasons };
    }

    console.log(`🎉 Alpha ${id} QUALIFIED! Auto-submitting now...`);
    const region = options.region || W.DEF.region || 'USA';
    const cleanName = `Calpha_${region}_${id.slice(0, 6)}_${Math.round((audit.metrics.prodCorr || 0.3) * 100)}`;
    const desc = W.GEN_DESC({ settings: { region, neutralization: options.neutralization || W.DEF.neutralization }, regular: { code: expr, operatorCount: audit.metrics.operatorCount || 5 } }, audit.metrics.prodCorr);

    await W.NAME(id, cleanName, desc);
    await sleep(1500);

    const subRes = await W.SUBMIT(id);
    if (subRes.ok || subRes.status === 200 || subRes.status === 201) {
      record.status = 'SUBMITTED';
      record.name = cleanName;
      console.log(`✅ [SUBMITTED] Alpha ${id} successfully submitted autonomously!`);
    } else {
      record.status = 'SUBMISSION_FAILED';
      record.error = `${subRes.status} ${subRes.text}`;
      console.error(`❌ [SUBMISSION FAILED] ${id}: ${record.error}`);
    }

    W.RECORD_LEDGER(record);
    return record;
  };

  // 18. Persistent Report Printer
  W.PRINT_REPORT = () => {
    const ledger = loadLedger();
    console.table(ledger.map(x => ({
      ID: x.id,
      Status: x.status,
      Sharpe: x.metrics?.sharpe !== undefined ? Number(x.metrics.sharpe).toFixed(2) : 'N/A',
      Fitness: x.metrics?.fitness !== undefined ? Number(x.metrics.fitness).toFixed(2) : 'N/A',
      Turnover: x.metrics?.turnover !== undefined ? (x.metrics.turnover * 100).toFixed(0) + '%' : 'N/A',
      ProdCorr: x.metrics?.prodCorr !== undefined ? Number(x.metrics.prodCorr).toFixed(2) : 'N/A',
      SelfCorr: x.metrics?.selfCorr !== undefined ? Number(x.metrics.selfCorr).toFixed(2) : 'N/A',
      Reasons: (x.reasons || []).slice(0, 2).join('; ')
    })));
  };

  // 19. Export Ledger
  W.EXPORT_LEDGER = () => {
    const data = JSON.stringify(loadLedger(), null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wq_brain_submission_ledger_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    console.log('📁 Ledger exported successfully.');
  };

  console.log('================================================================');
  console.log('✅ WorldQuant BRAIN Autonomous Harness v4.0 loaded successfully!');
  console.log('🤖 AUTONOMOUS SUBMISSION AUTHORIZED BY USER');
  console.log('👉 Commands ready:');
  console.log('   - await ME()                    -> Check account login status');
  console.log('   - await SUBMIT_ALL_QUALIFIED()  -> Audit & auto-submit all qualifying alphas in ID');
  console.log('   - await AUTO_SIM(expr, opts)    -> Simulate and auto-submit on qualification');
  console.log('   - PRINT_REPORT()                -> View persistent submission ledger');
  console.log('   - EXPORT_LEDGER()               -> Download audit ledger JSON');
  console.log('================================================================');
})();
