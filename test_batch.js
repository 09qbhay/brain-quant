const { getClient } = require('./brain_bridge.js');

const CANDIDATES = [
  {
    tag: 'analyst_eps_vol',
    expr: 'group_rank(ts_delta(actual_eps_value_quarterly, 252) / (ts_std_dev(close, 60) + 0.01), subindustry)',
    settings: { region: 'USA', universe: 'TOP3000', neutralization: 'SUBINDUSTRY', decay: 4, delay: 1 }
  },
  {
    tag: 'analyst_sales_growth',
    expr: 'group_rank(ts_delta(actual_sales_value_quarterly, 252) / (ts_mean(actual_sales_value_quarterly, 252) + 0.01), subindustry)',
    settings: { region: 'USA', universe: 'TOP3000', neutralization: 'SUBINDUSTRY', decay: 4, delay: 1 }
  },
  {
    tag: 'ebitda_ev_yield',
    expr: 'group_rank(ebitda / (enterprise_value + 0.01), subindustry)',
    settings: { region: 'USA', universe: 'TOP3000', neutralization: 'SUBINDUSTRY', decay: 6, delay: 1 }
  },
  {
    tag: 'normalized_vol_reversal',
    expr: 'group_rank(ts_decay_linear(-ts_delta(close, 5) / (ts_std_dev(close, 20) + 0.01), 5), subindustry)',
    settings: { region: 'USA', universe: 'TOP3000', neutralization: 'SUBINDUSTRY', decay: 4, delay: 1 }
  }
];

async function runBatch() {
  const { client, me } = await getClient();
  console.log(`👤 Connected as: ${me}\n`);

  for (const c of CANDIDATES) {
    console.log(`================================================================`);
    console.log(`Testing [${c.tag}]: ${c.expr}`);
    
    let postRes = await client.evaluate(`await window.POST_SIM(${JSON.stringify(c.expr)}, ${JSON.stringify(c.settings)})`);
    if (!postRes || !postRes.ok) {
      console.log(`❌ Post failed:`, postRes?.err);
      continue;
    }

    const loc = postRes.location;
    console.log(`Queued at: ${loc}. Polling...`);

    let alphaId = null;
    for (let i = 0; i < 90; i++) {
      await new Promise(r => setTimeout(r, 5000));
      const p = await client.evaluate(`await window.POLL_SIM('${loc}')`);
      if (p.done) {
        if (p.alphaId) {
          alphaId = p.alphaId;
          break;
        } else {
          console.log(`Error: ${p.err}`);
          break;
        }
      } else {
        process.stdout.write(`.`);
      }
    }

    if (alphaId) {
      console.log(`\nComputed Alpha ID: ${alphaId}`);
      const audit = await client.evaluate(`await window.AUDIT_ALPHA('${alphaId}')`);
      console.log(`Audit Result: ${audit.pass ? '✅ QUALIFIED' : '❌ REJECTED'}`);
      console.log(`Sharpe: ${audit.metrics?.sharpe} | Fitness: ${audit.metrics?.fitness} | Turnover: ${((audit.metrics?.turnover||0)*100).toFixed(1)}%`);
      console.log(`Prod Corr: ${audit.metrics?.prodCorr} | Self Corr: ${audit.metrics?.selfCorr}`);

      if (audit.pass) {
        console.log(`🎉 ALPHA ${alphaId} QUALIFIED! SUBMITTING...`);
        const name = `Calpha_USA_${c.tag}_${alphaId.slice(0, 5)}`;
        const desc = `Quantitative alpha capturing cross-sectional relative value anomalies within the USA equity universe. The signal applies a compact mathematical transformation with SUBINDUSTRY neutralization to extract clean, low-beta alpha. Formula: ${c.expr}`;
        await client.evaluate(`await window.NAME('${alphaId}', ${JSON.stringify(name)}, ${JSON.stringify(desc)})`);
        await new Promise(r => setTimeout(r, 2000));
        const sub = await client.evaluate(`await window.SUBMIT('${alphaId}')`);
        console.log(`Submission Response:`, sub);
        break; // Stop after first successful submission!
      } else {
        console.log(`Rejection reasons:`, audit.reasons);
      }
    }
  }

  await client.close();
}

runBatch().catch(console.error);
