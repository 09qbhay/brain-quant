// ==============================================================================
// CLOSED-LOOP ALPHA GENERATION & AUTOMATED IMPROVEMENT ENGINE (100+ / BATCH)
// ==============================================================================

const { validateAlpha } = require('./alpha_validator.js');
const { classifyPattern, classifyFailure, loadKB } = require('./research_kb.js');

function getSaturatedFieldCounts(db) {
  const counts = {};
  const osAlphas = db.getByCategory('SUBMITTED');
  for (const a of osAlphas) {
    const tokens = String(a.expr || '').match(/\b[a-zA-Z_][a-zA-Z0-9_]*\b/g) || [];
    for (const t of tokens) {
      counts[t] = (counts[t] || 0) + 1;
    }
  }
  return counts;
}

function generateCandidateBatch(db, metadata, batchSize = 100, kbArg = null) {
  const kb = kbArg || loadKB();
  const avoidedSet = new Set((kb?.summary?.avoidedPatterns || []).map(x => x.pattern));
  const sat = getSaturatedFieldCounts(db);
  const fTypes = metadata?.fieldTypes || {};

  const isCleanMatrix = f =>
    (!fTypes[f] || fTypes[f] === 'MATRIX') &&
    !/_curcd$|_datadate$|_fyr$/i.test(f);

  const f6Fields = (metadata?.fieldsByDataset?.fundamental6 || []).filter(f =>
    /^fnd6_/.test(f) &&
    isCleanMatrix(f) &&
    !sat[f] &&
    !(kb?.fields?.[f]?.total >= 3 && kb.fields[f].submitted === 0 && (kb.fields[f].avgSharpe ?? 0) < 0.5)
  );
  const f2Fields = (metadata?.fieldsByDataset?.fundamental2 || []).filter(f =>
    isCleanMatrix(f) && !sat[f]
  );
  const anlList = (metadata?.fieldsByDataset?.analyst4 || []).filter(f =>
    /_flag$|_count/.test(f) && isCleanMatrix(f)
  );

  const preferredAnl = [...new Set(['anl4_ptpr_flag', 'anl4_bvps_flag', 'anl4_gric_flag', 'anl4_netdebt_flag', 'anl4_ffo_flag', ...anlList])];
  const f6Pool = f6Fields.length ? f6Fields : [
    'fnd6_newqv1300_dpactq', 'fnd6_drlt', 'fnd6_ivaco', 'fnd6_acdo', 'fnd6_itci',
    'fnd6_dlto', 'fnd6_cptmfmq_dlttq', 'fnd6_newqv1300_msaq', 'fnd6_txw', 'fnd6_cshtr'
  ];

  const pool = [];

  // 1. Fundamental6 + Analyst Flag + Price/VWAP Reversal (different structures & neutralizations)
  const revLegs = [
    { op: '- rank(ts_zscore(close, 20))', label: '20d price z-score reversal' },
    { op: '+ rank(vwap / close)', label: 'intraday VWAP/close mean reversion' },
    { op: '- rank(ts_rank(vwap, 60))', label: '60d VWAP rank reversal' },
    { op: '- rank(ts_delta(close, 3) / close)', label: '3d short-term return reversal' },
    { op: '- rank(ts_sum(returns, 5))', label: '5d cumulative return reversal' }
  ];
  for (let i = 0; i < f6Pool.length; i++) {
    const f = f6Pool[i];
    const anl = preferredAnl[i % preferredAnl.length];
    const rev = revLegs[i % revLegs.length];
    const neut = i % 3 === 0 ? 'INDUSTRY' : (i % 3 === 1 ? 'SUBINDUSTRY' : 'SECTOR');
    pool.push({
      theme: 'Fnd_Anl_Rev',
      expr: `rank(${f} / close) + rank(${anl}) ${rev.op}`,
      hypothesis: `Unsaturated fundamental (${f} / close) + analyst revision (${anl}) + ${rev.label} under ${neut}.`,
      settings: { region: 'USA', universe: 'TOP3000', neutralization: neut, decay: 5, delay: 1 }
    });
  }

  // 2. Fundamental2 (Assets/EV scaled) + Analyst + Reversal
  for (let i = 0; i < f2Fields.length; i++) {
    const f = f2Fields[i];
    const anl = preferredAnl[(i + 2) % preferredAnl.length];
    const rev = revLegs[(i + 1) % revLegs.length];
    const neut = i % 2 === 0 ? 'SUBINDUSTRY' : 'INDUSTRY';
    pool.push({
      theme: 'Fnd2_Anl_Rev',
      expr: `ts_decay_linear(rank(${f} / (assets + 0.01)) + rank(${anl}) ${rev.op}, 5)`,
      hypothesis: `Asset-scaled fundamental2 (${f} / assets) + analyst (${anl}) + ${rev.label}.`,
      settings: { region: 'USA', universe: 'TOP3000', neutralization: neut, decay: 5, delay: 1 }
    });
  }

  // 3. Social Sentiment & Buzz + Fundamental + Reversal
  const socialFields = ['snt_social_value_fast_d1', 'snt_social_value', 'snt_social_volume_fast_d1', 'snt_buzz', 'snt_buzz_bfl', 'snt_buzz_ret', 'snt_value', 'scl12_sentiment'];
  for (let i = 0; i < Math.min(80, f6Pool.length); i++) {
    const f = f6Pool[i];
    const sf = socialFields[i % socialFields.length];
    const rev = revLegs[(i + 1) % revLegs.length];
    const neut = i % 2 === 0 ? 'INDUSTRY' : 'SUBINDUSTRY';
    pool.push({
      theme: 'Fnd_Social_Rev',
      expr: `rank(${f} / close) + rank(ts_mean(${sf}, 10)) ${rev.op}`,
      hypothesis: `Fundamental (${f} / close) + social signal (${sf}) + ${rev.label}.`,
      settings: { region: 'USA', universe: 'TOP3000', neutralization: neut, decay: 5, delay: 1 }
    });
  }

  // 4. Buzz-Weighted Liquidity Reversal + Fundamental Anchor
  const buzzOps = ['snt_buzz_bfl', 'snt_buzz_ret', 'snt_social_volume_fast_d1', 'scl12_buzz', 'snt_buzz'];
  for (let i = 0; i < Math.min(80, f6Pool.length); i++) {
    const b = buzzOps[i % buzzOps.length];
    const f = f6Pool[i];
    const neut = i % 2 === 0 ? 'INDUSTRY' : 'SUBINDUSTRY';
    pool.push({
      theme: 'Buzz_Reversal_Fnd',
      expr: `ts_decay_linear(rank(ts_mean(${b}, 10) * (-1 * returns)) + rank(${f} / close), 5)`,
      hypothesis: `High-attention (${b}) short-term reversal anchored by fundamental quality (${f} / close).`,
      settings: { region: 'USA', universe: 'TOP3000', neutralization: neut, decay: 5, delay: 1 }
    });
  }

  // 5. Cross-Sectional Group-Rank Relative Value (group_rank vs subindustry/sector)
  for (let i = 0; i < 15; i++) {
    const f = f6Pool[(i + 15) % f6Pool.length];
    const anl = preferredAnl[i % preferredAnl.length];
    const grp = i % 2 === 0 ? 'subindustry' : 'sector';
    pool.push({
      theme: 'CrossSection_GroupRank',
      expr: `ts_decay_linear(group_rank(${f} / (enterprise_value + 0.01), ${grp}) + rank(${anl}) - rank(ts_zscore(close, 20)), 5)`,
      hypothesis: `Intra-${grp} fundamental relative value (${f} / EV) combined with analyst revision (${anl}) and 20d pullback.`,
      settings: { region: 'USA', universe: 'TOP3000', neutralization: 'MARKET', decay: 5, delay: 1 }
    });
  }

  // 6. News18 Sentiment + Fundamental + Reversal
  const newsFields = ['mean_composite_sentiment_score', 'mean_earnings_evaluation_sentiment', 'mean_merger_acquisition_sentiment', 'mean_corporate_action_sentiment', 'mean_equity_sentiment_score'];
  for (let i = 0; i < 15; i++) {
    const nf = newsFields[i % newsFields.length];
    const f = f6Pool[(i + 20) % f6Pool.length];
    const rev = revLegs[(i + 2) % revLegs.length];
    pool.push({
      theme: 'News_Quality_Reversion',
      expr: `ts_decay_linear(rank(ts_mean(${nf}, 10)) + rank(${f} / close) ${rev.op}, 5)`,
      hypothesis: `News sentiment (${nf}) + fundamental quality (${f} / close) + ${rev.label}.`,
      settings: { region: 'USA', universe: 'TOP3000', neutralization: i % 2 === 0 ? 'INDUSTRY' : 'SUBINDUSTRY', decay: 5, delay: 1 }
    });
  }

  // 7. Multi-Horizon Momentum vs Short-Term Reversal + Quality
  for (let i = 0; i < 16; i++) {
    const f = f6Pool[(i + 25) % f6Pool.length];
    pool.push({
      theme: 'Momentum_Reversal_Quality',
      expr: `ts_decay_linear(rank(ts_delta(vwap, 60) / (vwap + 0.01)) - rank(ts_sum(returns, 5)) + rank(${f} / close), 5)`,
      hypothesis: `60d trend persistence minus 5d overextension, anchored by (${f} / close).`,
      settings: { region: 'USA', universe: 'TOP3000', neutralization: i % 2 === 0 ? 'INDUSTRY' : 'SECTOR', decay: 5, delay: 1 }
    });
  }

  // 8. Volatility-Adjusted Return & Volume Surge Reversal + Quality
  for (let i = 0; i < 16; i++) {
    const f = f6Pool[(i + 30) % f6Pool.length];
    pool.push({
      theme: 'VolAdj_Liquidity_Quality',
      expr: `ts_decay_linear(rank(-returns / (ts_std_dev(returns, 20) + 0.001) * (volume / (ts_mean(volume, 20) + 1))) + rank(${f} / close), 5)`,
      hypothesis: `Volume-surge volatility-adjusted short-term reversal paired with fundamental anchor (${f} / close).`,
      settings: { region: 'USA', universe: 'TOP3000', neutralization: 'SUBINDUSTRY', decay: 5, delay: 1 }
    });
  }

  // 9. Earnings Yield / Margin Efficiency + Analyst / Social
  const coreRatios = [
    'ebit / (enterprise_value + 0.01)',
    'operating_income / (enterprise_value + 0.01)',
    'cashflow_op / (enterprise_value + 0.01)',
    '(sales - cogs) / (assets + 0.01)',
    '(cashflow_op - operating_income) / (assets + 0.01)'
  ];
  for (let i = 0; i < 15; i++) {
    const cr = coreRatios[i % coreRatios.length];
    const aug = i % 2 === 0 ? `rank(${preferredAnl[i % preferredAnl.length]})` : `rank(ts_mean(snt_social_value_fast_d1, 5))`;
    const rev = revLegs[i % revLegs.length];
    pool.push({
      theme: 'CoreRatio_Quality_Rev',
      expr: `ts_decay_linear(rank(${cr}) + ${aug} ${rev.op}, 5)`,
      hypothesis: `Core profitability/cashflow ratio (${cr}) + orthogonal confirmation + ${rev.label}.`,
      settings: { region: 'USA', universe: 'TOP3000', neutralization: i % 3 === 0 ? 'SECTOR' : 'SUBINDUSTRY', decay: 5, delay: 1 }
    });
  }

  // 10. Orthogonal IV Ratio / Skew ONLY with non-saturated datasets (news18, pv13, anl4)
  const ivTenors = [20, 30, 60, 90, 150];
  const ivAugs = ['rank(mean_composite_sentiment_score)', 'rank(pv13_com_page_rank)', 'rank(anl4_gric_flag)', 'rank(anl4_netdebt_flag)', 'rank(snt_buzz_bfl)'];
  for (let i = 0; i < ivTenors.length; i++) {
    const t = ivTenors[i];
    pool.push({
      theme: 'IV_Ratio_Orthogonal',
      expr: `ts_decay_linear(zscore(ts_mean(implied_volatility_call_${t} / (implied_volatility_put_${t} + 0.001), 5)) + ${ivAugs[i]}, 5)`,
      hypothesis: `${t}d option IV call/put ratio paired with non-saturated orthogonal signal ${ivAugs[i]}.`,
      settings: { region: 'USA', universe: 'TOP3000', neutralization: 'SUBINDUSTRY', decay: 5, delay: 1 }
    });
  }

  // Score, diversify (cap per pattern family <= 22), filter duplicates & validate
  const scored = pool.map(cand => {
    const pat = classifyPattern(cand.expr);
    if (avoidedSet.has(pat)) return null;
    const pStats = kb?.patterns?.[pat];
    const corrPenalty = pStats && pStats.rejected > 0 ? (pStats.failures?.CORRELATION || 0) / pStats.rejected : 0;
    const score = pStats
      ? ((pStats.winRate || 0) * 5 + (pStats.avgSharpe || 0.8) - corrPenalty * 2.0)
      : 1.5;
    return { cand, pat, score };
  }).filter(Boolean);

  scored.sort((a, b) => b.score - a.score);

  const validated = [];
  const patCounts = {};
  const maxPerPat = Math.max(18, Math.ceil(batchSize / 5));

  for (const item of scored) {
    if (validated.length >= batchSize) break;
    if ((patCounts[item.pat] || 0) >= maxPerPat) continue;
    if (db.hasExpression(item.cand.expr, item.cand.settings)) continue;
    const v = validateAlpha(item.cand.expr, item.cand.settings, metadata, db);
    if (v.valid) {
      validated.push({
        ...item.cand,
        fields: v.fields,
        operators: v.operators
      });
      patCounts[item.pat] = (patCounts[item.pat] || 0) + 1;
    }
  }

  // Second pass if any slots remain under batchSize
  if (validated.length < batchSize) {
    const seenExprs = new Set(validated.map(v => v.expr));
    for (const item of scored) {
      if (validated.length >= batchSize) break;
      if (seenExprs.has(item.cand.expr)) continue;
      if (db.hasExpression(item.cand.expr, item.cand.settings)) continue;
      const v = validateAlpha(item.cand.expr, item.cand.settings, metadata, db);
      if (v.valid) {
        validated.push({ ...item.cand, fields: v.fields, operators: v.operators });
        seenExprs.add(item.cand.expr);
      }
    }
  }

  return validated;
}

function diagnoseAndImprove(rec, db, metadata) {
  if (!rec || (rec.generation || 0) >= 2 || rec.improved) return [];
  const failInfo = classifyFailure(rec.reasons, rec.errorLogs);
  rec.failureAnalysis = failInfo;
  if (failInfo.failureClass === 'TECHNICAL' || failInfo.failureClass === 'PLATFORM') {
    return [];
  }

  const sh = rec.metrics?.sharpe;
  const fit = rec.metrics?.fitness;
  const to = rec.metrics?.turnover;
  const selfCorr = rec.metrics?.selfCorr;
  const reasons = (rec.reasons || []).join(' | ');
  const expr = rec.expr;
  const settings = Object.assign({}, rec.settings || {});
  const children = [];

  // 1. Self-correlation failure on strong alpha -> shift neutralization
  if (reasons.includes('SELF_CORRELATION') && sh >= 1.25 && fit >= 1.0 && (typeof selfCorr !== 'number' || selfCorr < 0.85)) {
    const altNeut = settings.neutralization === 'INDUSTRY' ? 'SUBINDUSTRY' : 'SECTOR';
    children.push({
      theme: `${rec.theme}_NeutShift`,
      expr,
      hypothesis: `Diversifying ${rec.alphaId} (selfCorr=${selfCorr}) via ${altNeut} neutralization.`,
      settings: { ...settings, neutralization: altNeut },
      generation: (rec.generation || 0) + 1,
      parentUid: rec.uid
    });
  }

  // 2. High turnover or CONCENTRATED_WEIGHT -> smooth with decay=8 (no double rank wrapping)
  if ((typeof to === 'number' && to > 0.35) || reasons.includes('CONCENTRATED_WEIGHT')) {
    const smoothed = expr.startsWith('ts_decay_linear(') ? expr : `ts_decay_linear(${expr}, 8)`;
    children.push({
      theme: `${rec.theme}_Smoothed`,
      expr: smoothed,
      hypothesis: `Reducing turnover/concentration of ${rec.alphaId} via 8-day linear decay.`,
      settings: { ...settings, decay: 8 },
      generation: (rec.generation || 0) + 1,
      parentUid: rec.uid
    });
  }

  // 3. Near-miss Sharpe (0.90 - 1.24) -> swap reversal leg cleanly or shift neutralization
  if (typeof sh === 'number' && sh >= 0.90 && sh < 1.25) {
    if (expr.includes('ts_zscore(close, 20)')) {
      children.push({
        theme: `${rec.theme}_VwapSwap`,
        expr: expr.replace('- rank(ts_zscore(close, 20))', '+ rank(vwap / close)'),
        hypothesis: `Swapping 20d close z-score for intraday VWAP/close reversion on near-miss ${rec.alphaId} (Sharpe ${sh}).`,
        settings,
        generation: (rec.generation || 0) + 1,
        parentUid: rec.uid
      });
    } else if (expr.includes('vwap / close')) {
      const altNeut = settings.neutralization === 'INDUSTRY' ? 'SUBINDUSTRY' : 'INDUSTRY';
      children.push({
        theme: `${rec.theme}_NeutAlt`,
        expr,
        hypothesis: `Testing ${altNeut} neutralization on near-miss ${rec.alphaId} (Sharpe ${sh}).`,
        settings: { ...settings, neutralization: altNeut, decay: 8 },
        generation: (rec.generation || 0) + 1,
        parentUid: rec.uid
      });
    }
  } else if (typeof sh === 'number' && sh >= 1.25 && typeof fit === 'number' && fit >= 0.70 && fit < 1.0) {
    children.push({
      theme: `${rec.theme}_DecayBoost`,
      expr,
      hypothesis: `Boosting Fitness of ${rec.alphaId} (Sharpe ${sh}, Fitness ${fit}) with decay=8 and TOP1000.`,
      settings: { ...settings, universe: 'TOP1000', decay: 8 },
      generation: (rec.generation || 0) + 1,
      parentUid: rec.uid
    });
  }

  const validChildren = [];
  for (const ch of children) {
    if (db.hasExpression(ch.expr, ch.settings)) continue;
    const v = validateAlpha(ch.expr, ch.settings, metadata, db);
    if (v.valid) {
      validChildren.push({ ...ch, fields: v.fields, operators: v.operators });
    }
  }
  return validChildren;
}

module.exports = {
  generateCandidateBatch,
  diagnoseAndImprove
};
