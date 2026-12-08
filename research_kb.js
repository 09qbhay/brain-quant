// ==============================================================================
// RESEARCH KNOWLEDGE BASE & HISTORICAL ALPHA ANALYZER (research_kb.json)
// ==============================================================================
// Phase 1 & 2: Inspect all historical alphas, extract winning/failing patterns,
// classify failures (PERFORMANCE | CORRELATION | TECHNICAL | PLATFORM),
// and guide future Alpha generation & improvement.
// ==============================================================================

const fs = require('fs');
const path = require('path');

const KB_FILE = path.join(__dirname, 'research_kb.json');

function classifyPattern(expr) {
  const e = String(expr || '');
  if (/implied_volatility_call_\d+\s*\/\s*\(?implied_volatility_put_\d+/.test(e)) {
    if (/snt_/.test(e)) return 'IV_Ratio_Social';
    if (/anl4_|sales_estimate/.test(e)) return 'IV_Ratio_Analyst';
    if (/fnd6_|cashflow_op/.test(e)) return 'IV_Ratio_Fnd';
    return 'IV_Ratio_Other';
  }
  if (/implied_volatility_call_\d+\s*-\s*implied_volatility_put_\d+/.test(e)) {
    if (/fnd6_|cashflow_op/.test(e)) return 'IV_Skew_Fnd';
    if (/snt_/.test(e)) return 'IV_Skew_Social';
    return 'IV_Skew_Other';
  }
  if (/implied_volatility_(call|put)_\d+\s*\/\s*\(?(implied_volatility_|parkinson_volatility_|historical_volatility_)/.test(e)) {
    return 'IV_Term_VRP';
  }
  if (/(scl12_buzz|snt_buzz|snt_social_volume).*returns/.test(e)) {
    return 'Buzz_Reversal_Fnd';
  }
  if (/(fnd6_|cashflow_op|enterprise_value)/.test(e) && /(anl4_|sales_estimate)/.test(e)) {
    return 'Fnd_Anl_Rev';
  }
  if (/(fnd6_|cashflow_op)/.test(e) && /(snt_|scl12_)/.test(e)) {
    return 'Fnd_Social_Rev';
  }
  if (/mean_.*sentiment/.test(e)) {
    return 'News_Sentiment';
  }
  if (/pv13_/.test(e)) {
    return 'SupplyChain_Network';
  }
  if (/group_rank\(/.test(e)) {
    return 'CrossSection_GroupRank';
  }
  if (/ts_std_dev\(returns/.test(e)) {
    return 'VolAdj_Liquidity_Quality';
  }
  if (/ts_delta\(vwap/.test(e)) {
    return 'Momentum_Reversal_Quality';
  }
  if (/ebit\s*\/|operating_income\s*\/|cashflow_op\s*\/|\(sales\s*-\s*cogs\)/.test(e)) {
    return 'CoreRatio_Quality_Rev';
  }
  if (/unsystematic_risk|beta_last|correlation_last/.test(e)) {
    return 'Risk_Beta_Factor';
  }
  return 'Other_Factor';
}

function classifyFailure(reasons = [], errorLogs = []) {
  const text = [...(reasons || []), ...(errorLogs || []).map(e => e.message || '')].join(' | ');
  if (/SELF_CORRELATION|PROD_CORRELATION|Self corr|Prod corr/i.test(text)) {
    return {
      failureClass: 'CORRELATION',
      component: 'Signal uniqueness / dataset saturation',
      strategy: 'Shift neutralization (INDUSTRY->SUBINDUSTRY/SECTOR) or pair with unsaturated dataset'
    };
  }
  if (/Unsupported|Unavailable|Unbalanced|Invalid|No data fields|Empty|FAIL\s*$/i.test(text)) {
    return {
      failureClass: 'TECHNICAL',
      component: 'Syntax / Field / Operator compatibility',
      strategy: 'Validate field coverage and operator compatibility before re-queueing'
    };
  }
  if (/LIMIT_EXCEEDED|429|HTTP 5\d\d|NOT logged in|timeout|timed out/i.test(text)) {
    return {
      failureClass: 'PLATFORM',
      component: 'API quota / Auth / Network',
      strategy: 'Backoff and retry without penalizing financial hypothesis'
    };
  }
  return {
    failureClass: 'PERFORMANCE',
    component: /Fitness/i.test(text) ? 'Signal stability / Turnover / Margin' : 'Signal predictive power (Sharpe)',
    strategy: 'Enhance with orthogonal quality/reversal leg, adjust decay, or deprioritize weak factor'
  };
}

function extractOperators(expr) {
  return [...new Set((String(expr || '').match(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g) || []).map(s => s.replace(/\s*\($/, '')))];
}

function extractWindows(expr) {
  return [...new Set((String(expr || '').match(/,\s*(\d+)\s*\)/g) || []).map(s => parseInt(s.replace(/[^0-9]/g, ''), 10)))];
}

function initStatBucket() {
  return {
    total: 0,
    submitted: 0,
    rejected: 0,
    sharpeSum: 0,
    sharpeCount: 0,
    fitnessSum: 0,
    fitnessCount: 0,
    turnoverSum: 0,
    turnoverCount: 0,
    selfCorrSum: 0,
    selfCorrCount: 0,
    maxSharpe: null,
    failures: { PERFORMANCE: 0, CORRELATION: 0, TECHNICAL: 0, PLATFORM: 0 }
  };
}

function finalizeBucket(b) {
  return {
    total: b.total,
    submitted: b.submitted,
    rejected: b.rejected,
    winRate: b.total > 0 ? Number((b.submitted / b.total).toFixed(3)) : 0,
    avgSharpe: b.sharpeCount > 0 ? Number((b.sharpeSum / b.sharpeCount).toFixed(3)) : null,
    avgFitness: b.fitnessCount > 0 ? Number((b.fitnessSum / b.fitnessCount).toFixed(3)) : null,
    avgTurnover: b.turnoverCount > 0 ? Number((b.turnoverSum / b.turnoverCount).toFixed(3)) : null,
    avgSelfCorr: b.selfCorrCount > 0 ? Number((b.selfCorrSum / b.selfCorrCount).toFixed(3)) : null,
    maxSharpe: b.maxSharpe,
    failures: b.failures
  };
}

function addSample(bucket, alpha, isSubmitted, isRejected, failClass) {
  bucket.total++;
  if (isSubmitted) bucket.submitted++;
  if (isRejected) bucket.rejected++;
  if (failClass && bucket.failures[failClass] !== undefined) bucket.failures[failClass]++;

  const m = alpha.metrics || {};
  if (typeof m.sharpe === 'number' && !Number.isNaN(m.sharpe)) {
    bucket.sharpeSum += m.sharpe;
    bucket.sharpeCount++;
    bucket.maxSharpe = bucket.maxSharpe === null ? m.sharpe : Math.max(bucket.maxSharpe, m.sharpe);
  }
  if (typeof m.fitness === 'number' && !Number.isNaN(m.fitness)) {
    bucket.fitnessSum += m.fitness;
    bucket.fitnessCount++;
  }
  if (typeof m.turnover === 'number' && !Number.isNaN(m.turnover)) {
    bucket.turnoverSum += m.turnover;
    bucket.turnoverCount++;
  }
  if (typeof m.selfCorr === 'number' && !Number.isNaN(m.selfCorr)) {
    bucket.selfCorrSum += m.selfCorr;
    bucket.selfCorrCount++;
  }
}

function analyzeAndBuildKB(db) {
  const alphas = db.data.alphas || [];
  const patterns = {};
  const fields = {};
  const operators = {};
  const neutralizations = {};
  const decays = {};
  const windows = {};

  for (const a of alphas) {
    if (!['SUBMITTED', 'QUALIFIED', 'SIMULATED', 'REJECTED'].includes(a.category)) continue;

    const isSubmitted = a.category === 'SUBMITTED' || a.category === 'QUALIFIED';
    const isRejected = a.category === 'REJECTED';
    const failInfo = isRejected ? classifyFailure(a.reasons, a.errorLogs) : null;
    const failClass = failInfo ? failInfo.failureClass : null;

    if (isRejected && !a.failureAnalysis) {
      a.failureAnalysis = failInfo;
    }

    const pat = classifyPattern(a.expr);
    if (!patterns[pat]) patterns[pat] = initStatBucket();
    addSample(patterns[pat], a, isSubmitted, isRejected, failClass);

    const neut = a.settings?.neutralization || 'INDUSTRY';
    if (!neutralizations[neut]) neutralizations[neut] = initStatBucket();
    addSample(neutralizations[neut], a, isSubmitted, isRejected, failClass);

    const dec = String(a.settings?.decay ?? 5);
    if (!decays[dec]) decays[dec] = initStatBucket();
    addSample(decays[dec], a, isSubmitted, isRejected, failClass);

    const ops = extractOperators(a.expr);
    for (const op of ops) {
      if (!operators[op]) operators[op] = initStatBucket();
      addSample(operators[op], a, isSubmitted, isRejected, failClass);
    }

    const wins = extractWindows(a.expr);
    for (const w of wins) {
      const wk = String(w);
      if (!windows[wk]) windows[wk] = initStatBucket();
      addSample(windows[wk], a, isSubmitted, isRejected, failClass);
    }

    const fList = (a.fields && a.fields.length)
      ? a.fields
      : [...new Set((String(a.expr || '').match(/\b[a-zA-Z_][a-zA-Z0-9_]*\b/g) || []).filter(t => !ops.includes(t) && !['subindustry', 'industry', 'sector', 'market'].includes(t.toLowerCase())))];
    for (const f of fList) {
      if (!fields[f]) fields[f] = initStatBucket();
      addSample(fields[f], a, isSubmitted, isRejected, failClass);
    }
  }

  const finalizedPatterns = {};
  const avoidedPatterns = [];
  const preferredPatterns = [];

  for (const [k, v] of Object.entries(patterns)) {
    const fin = finalizeBucket(v);
    finalizedPatterns[k] = fin;
    const corrFailRate = fin.rejected > 0 ? fin.failures.CORRELATION / fin.rejected : 0;
    // Also detect saturation if a pattern has >= 5 correlation rejections in total and >= 50% recent corr fails
    if (fin.total >= 3 && fin.submitted === 0 && (fin.avgSharpe !== null && fin.avgSharpe < 0.50)) {
      avoidedPatterns.push({ pattern: k, reason: `Consistently weak performance (avgSharpe=${fin.avgSharpe}, 0/${fin.total} submitted)` });
    } else if ((fin.rejected >= 3 && corrFailRate >= 0.65 && fin.submitted === 0) || (fin.failures.CORRELATION >= 6 && corrFailRate >= 0.55)) {
      avoidedPatterns.push({ pattern: k, reason: `High self-correlation saturation (${fin.failures.CORRELATION}/${fin.rejected} correlation rejections)` });
    } else if (fin.submitted > 0 || (fin.avgSharpe !== null && fin.avgSharpe >= 1.1)) {
      preferredPatterns.push({ pattern: k, winRate: fin.winRate, avgSharpe: fin.avgSharpe, submitted: fin.submitted });
    }
  }

  preferredPatterns.sort((a, b) => (b.submitted - a.submitted) || ((b.avgSharpe || 0) - (a.avgSharpe || 0)));

  const kb = {
    updatedAt: new Date().toISOString(),
    summary: {
      analyzedAlphas: alphas.length,
      submittedCount: alphas.filter(a => a.category === 'SUBMITTED').length,
      rejectedCount: alphas.filter(a => a.category === 'REJECTED').length,
      preferredPatterns,
      avoidedPatterns
    },
    patterns: finalizedPatterns,
    neutralizations: Object.fromEntries(Object.entries(neutralizations).map(([k, v]) => [k, finalizeBucket(v)])),
    decays: Object.fromEntries(Object.entries(decays).map(([k, v]) => [k, finalizeBucket(v)])),
    operators: Object.fromEntries(Object.entries(operators).map(([k, v]) => [k, finalizeBucket(v)])),
    windows: Object.fromEntries(Object.entries(windows).map(([k, v]) => [k, finalizeBucket(v)])),
    fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, finalizeBucket(v)]))
  };

  fs.writeFileSync(KB_FILE, JSON.stringify(kb, null, 2), 'utf8');
  db.save();
  return kb;
}

function loadKB() {
  try {
    if (fs.existsSync(KB_FILE)) {
      return JSON.parse(fs.readFileSync(KB_FILE, 'utf8'));
    }
  } catch (e) {}
  return null;
}

module.exports = {
  analyzeAndBuildKB,
  loadKB,
  classifyPattern,
  classifyFailure,
  KB_FILE
};
