const { ChromeClient, findBrainTab, getClient } = require('./brain_bridge.js');
const fs = require('fs');
const path = require('path');

async function main() {
  const args = process.argv.slice(2);
  const expr = args[0] || '-group_rank((ebit - cashflow_op) / (assets + 0.01), subindustry)';
  const region = args[1] || 'USA';
  const universe = args[2] || 'TOP3000';
  const neutralization = args[3] || 'SUBINDUSTRY';
  const decay = parseInt(args[4] || '4', 10);
  const delay = parseInt(args[5] || '1', 10);

  console.log(`================================================================`);
  console.log(`🚀 [AUTONOMOUS ALPHA MINER] Starting Research Experiment`);
  console.log(`Formula:        ${expr}`);
  console.log(`Region/Univ:    ${region} / ${universe} (Delay ${delay})`);
  console.log(`Neutralization: ${neutralization} | Decay: ${decay}`);
  console.log(`================================================================\n`);

  let { client, me } = await getClient();
  console.log(`👤 Connected as: ${me}\n`);

  const simSettings = {
    region,
    universe,
    neutralization,
    decay,
    delay
  };

  console.log(`⏳ Submitting simulation request to WorldQuant BRAIN...`);
  const postRes = await client.evaluate(`await window.POST_SIM(${JSON.stringify(expr)}, ${JSON.stringify(simSettings)})`);

  if (!postRes || !postRes.ok) {
    console.error(`❌ Submission failed:`, postRes?.err || 'Unknown error');
    await client.close();
    process.exit(1);
  }

  const location = postRes.location;
  console.log(`📡 Simulation queued. Tracking job at Location: ${location}`);

  // Resilient polling loop in Node.js
  let alphaId = null;
  for (let pollCount = 0; pollCount < 120; pollCount++) {
    await new Promise(r => setTimeout(r, 5000));
    let pollRes = null;

    try {
      pollRes = await client.evaluate(`await window.POLL_SIM('${location}')`);
    } catch (err) {
      console.log(`⚠️ Tab reloaded or connection interrupted. Reconnecting to tab...`);
      try {
        const re = await getClient();
        client = re.client;
        pollRes = await client.evaluate(`await window.POLL_SIM('${location}')`);
      } catch (e2) {
        console.log(`Retry pending...`);
        continue;
      }
    }

    if (pollRes && pollRes.done) {
      if (pollRes.alphaId) {
        alphaId = pollRes.alphaId;
        console.log(`\n🎉 SIMULATION COMPUTED! Alpha ID: ${alphaId}`);
        break;
      } else {
        console.error(`\n❌ Simulation failed on server: ${pollRes.err}`);
        await client.close();
        process.exit(1);
      }
    } else {
      const prog = pollRes && pollRes.progress ? (pollRes.progress * 100).toFixed(0) + '%' : 'calculating...';
      console.log(`[Job ${location.slice(-8)}] Progress: ${prog}`);
    }
  }

  if (!alphaId) {
    console.error('❌ Simulation timed out after 10 minutes.');
    await client.close();
    process.exit(1);
  }

  // Deep Audit
  console.log(`\n🔍 Commencing Comprehensive 8-Gate Audit for Alpha ${alphaId}...`);
  let audit = null;
  try {
    audit = await client.evaluate(`await window.AUDIT_ALPHA('${alphaId}')`);
  } catch (err) {
    const re = await getClient();
    client = re.client;
    audit = await client.evaluate(`await window.AUDIT_ALPHA('${alphaId}')`);
  }

  console.log(`\n================================================================`);
  console.log(`--- CANDIDATE AUDIT RESULTS ---`);
  console.log(`Alpha ID:      ${alphaId}`);
  console.log(`Formula:       ${expr}`);
  console.log(`Pass:          ${audit.pass ? '✅ QUALIFIED' : '❌ REJECTED'}`);
  console.log(`Sharpe:        ${audit.metrics?.sharpe}`);
  console.log(`Fitness:       ${audit.metrics?.fitness}`);
  console.log(`Turnover:      ${((audit.metrics?.turnover || 0) * 100).toFixed(1)}%`);
  console.log(`Prod Corr:     ${audit.metrics?.prodCorr}`);
  console.log(`Self Corr:     ${audit.metrics?.selfCorr}`);
  console.log(`Investability: ${audit.metrics?.investabilityRatio?.toFixed(2)}`);
  console.log(`================================================================\n`);

  if (!audit.pass) {
    console.log(`❌ CANDIDATE REJECTED (${audit.reasons?.length} failed gates):`);
    (audit.reasons || []).forEach(r => console.log(`   • ${r}`));
    await client.close();
    process.exit(0);
  }

  // Alpha Qualified! Submit autonomously!
  console.log(`🎉 ALPHA ${alphaId} STRICTLY QUALIFIED! PROCEEDING TO AUTO-SUBMIT...`);
  const cleanName = `Calpha_${region}_rev_${alphaId.slice(0, 5)}`;
  const desc = await client.evaluate(`window.GEN_DESC(${JSON.stringify({
    settings: { region, neutralization },
    regular: { code: expr, operatorCount: audit.alpha?.regular?.operatorCount || 5 }
  })}, ${JSON.stringify(audit.metrics?.prodCorr)})`);

  console.log(`📝 Setting Alpha Name: "${cleanName}"`);
  console.log(`📝 Description: "${desc.slice(0, 100)}..." (${desc.length} chars)`);
  await client.evaluate(`await window.NAME('${alphaId}', ${JSON.stringify(cleanName)}, ${JSON.stringify(desc)})`);
  await new Promise(r => setTimeout(r, 1500));

  console.log(`🚀 Calling WorldQuant BRAIN submission endpoint...`);
  const subRes = await client.evaluate(`await window.SUBMIT('${alphaId}')`);
  console.log(`📬 Submission Response:`, subRes);

  if (subRes.ok || subRes.status === 200 || subRes.status === 201) {
    console.log(`\n🎯 SUCCESS! ALPHA ${alphaId} AUTONOMOUSLY SUBMITTED TO WORLDQUANT BRAIN!`);
  } else {
    console.error(`\n❌ Submission endpoint error: ${subRes.status} ${subRes.text}`);
  }

  await client.close();
  process.exit(0);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
