// ==============================================================================
// WORLDQUANT BRAIN TERMINAL BRIDGE (CDP Remote Automation Controller)
// ==============================================================================
// Connects directly to Chrome running with --remote-debugging-port=9222
// Communicates with platform.worldquantbrain.com using Chrome DevTools Protocol
// ==============================================================================

const fs = require('fs');
const path = require('path');

const CDP_PORT = process.env.CDP_PORT || 9222;
const CDP_BASE = `http://127.0.0.1:${CDP_PORT}`;

class ChromeClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.msgId = 1;
    this.callbacks = new Map();
  }

  async connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve();
      this.ws.onerror = err => reject(err);
      this.ws.onmessage = evt => {
        try {
          const data = JSON.parse(evt.data);
          if (data.id && this.callbacks.has(data.id)) {
            const cb = this.callbacks.get(data.id);
            this.callbacks.delete(data.id);
            if (data.error) cb.reject(new Error(data.error.message || JSON.stringify(data.error)));
            else cb.resolve(data.result);
          } else if (data.method === 'Runtime.consoleAPICalled') {
            const args = (data.params.args || []).map(a => a.value !== undefined ? a.value : a.description).join(' ');
            if (args.includes('Logged in as') || args.includes('AUTONOMOUS') || args.includes('ALPHA') || args.includes('SUBMIT')) {
              console.log(`[Chrome] ${args}`);
            }
          }
        } catch (e) {}
      };
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.msgId++;
      this.callbacks.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async injectCode(code) {
    const res = await this.send('Runtime.evaluate', {
      expression: code,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
      throw new Error(`Injection Exception: ${desc}`);
    }
    return res.result?.value;
  }

  async evaluate(expression) {
    const wrappedExpr = `(async () => {\n  try {\n    return await (${expression});\n  } catch (err) {\n    return { __err: err.message || String(err), __stack: err.stack };\n  }\n})()`;
    const res = await this.send('Runtime.evaluate', {
      expression: wrappedExpr,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
      throw new Error(`Evaluation Exception: ${desc}`);
    }
    const val = res.result?.value;
    if (val && val.__err) {
      throw new Error(`${val.__err}\n${val.__stack || ''}`);
    }
    return val;
  }

  async close() {
    if (this.ws) {
      try { this.ws.close(); } catch (e) {}
    }
  }
}

async function findBrainTab() {
  const res = await fetch(`${CDP_BASE}/json/list`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const tabs = await res.json();
  
  let tab = tabs.find(t => t.url && t.url.includes('worldquantbrain.com'));
  if (!tab) {
    console.log('🌐 Opening https://platform.worldquantbrain.com in Chrome...');
    const createRes = await fetch(`${CDP_BASE}/json/new?https://platform.worldquantbrain.com`, { method: 'PUT' });
    tab = await createRes.json();
    await new Promise(r => setTimeout(r, 2000));
  }
  return tab;
}

async function getClient() {
  const tab = await findBrainTab();
  const client = new ChromeClient(tab.webSocketDebuggerUrl);
  await client.connect();
  await client.send('Runtime.enable');

  const harnessPath = path.join(__dirname, 'brain_harness.js');
  const harnessCode = fs.readFileSync(harnessPath, 'utf8');
  await client.injectCode(harnessCode);

  const me = await client.evaluate('window.ME()');
  if (me === 'LOGGED_OUT' || me === 'ERROR' || !me) {
    throw new Error('You are NOT logged in to WorldQuant BRAIN in Chrome.');
  }
  return { client, me, tab };
}

async function run() {
  const args = process.argv.slice(2);
  const command = args[0] || 'status';

  console.log(`🔍 Connecting to Chrome DevTools on port ${CDP_PORT}...`);
  const { client, me, tab } = await getClient();
  console.log(`🎯 Connected to: "${tab.title}" (${tab.url})`);
  console.log(`👤 Active User: ${me}`);

  if (command === 'status') {
    const alphas = await client.evaluate('await window.GET_MY_ALPHAS()');
    console.log(`\n📊 Account Portfolio Summary:`);
    console.log(`   Total Alphas in ID: ${alphas.length}`);
    const unsubmitted = alphas.filter(a => a.status === 'UNSUBMITTED' || (!a.isSubmitted && a.status !== 'SUBMITTED' && a.status !== 'ACTIVE'));
    console.log(`   Unsubmitted Candidates: ${unsubmitted.length}`);
    console.log('\nAvailable actions:');
    console.log('  node brain_bridge.js submit-all     -> Audit and auto-submit all qualifying alphas');
    console.log('  node brain_bridge.js list           -> Display table of all alphas in account');
    console.log('  node brain_bridge.js simulate       -> Run test simulation and auto-submit');
    console.log('  node brain_bridge.js report         -> View persistent ledger report');
    await client.close();
    return;
  }

  if (command === 'list') {
    const alphas = await client.evaluate('await window.GET_MY_ALPHAS()');
    console.log(`\n📋 Portfolio List (${alphas.length} alphas):`);
    console.table(alphas.map(a => ({
      ID: a.id,
      Status: a.status,
      Sharpe: a.is?.sharpe,
      Fitness: a.is?.fitness,
      Turnover: a.is?.turnover !== undefined ? (a.is.turnover * 100).toFixed(1) + '%' : 'N/A',
      Name: a.name || 'Unnamed',
      Formula: (a.regular?.code || '').slice(0, 50).replace(/\n/g, ' ')
    })));
    await client.close();
    return;
  }

  if (command === 'submit-all') {
    console.log('\n🚀 [AUTONOMOUS SUBMISSION MODE: ACTIVE]');
    console.log('Scanning all unsubmitted alphas in ID and auditing against all 8 mandatory gates...\n');

    const alphas = await client.evaluate('await window.GET_MY_ALPHAS()');
    const candidates = alphas.filter(a => a.status === 'UNSUBMITTED' || (!a.isSubmitted && a.status !== 'SUBMITTED' && a.status !== 'ACTIVE'));
    console.log(`Found ${candidates.length} unsubmitted alphas out of ${alphas.length} total.\n`);

    const ledger = [];
    let submittedCount = 0;
    let rejectedCount = 0;

    for (let i = 0; i < candidates.length; i++) {
      const a = candidates[i];
      const id = a.id;
      console.log(`================================================================`);
      console.log(`[${i + 1}/${candidates.length}] Auditing Alpha: ${id} | Name: "${a.name || 'Unnamed'}"`);
      console.log(`Formula: ${(a.regular?.code || '').trim().slice(0, 80)}`);
      console.log(`Baseline Metrics -> Sharpe: ${a.is?.sharpe} | Fitness: ${a.is?.fitness} | Turnover: ${a.is?.turnover !== undefined ? (a.is.turnover*100).toFixed(1) + '%' : 'N/A'}`);

      const record = {
        id,
        name: a.name,
        code: a.regular?.code,
        metrics: {
          sharpe: a.is?.sharpe,
          fitness: a.is?.fitness,
          turnover: a.is?.turnover
        },
        reasons: [],
        timestamp: new Date().toISOString()
      };

      // Quick baseline check
      if (a.is?.sharpe === undefined || a.is?.sharpe < 1.58) record.reasons.push(`Sharpe ${a.is?.sharpe} < 1.58`);
      if (a.is?.fitness === undefined || a.is?.fitness < 1.0) record.reasons.push(`Fitness ${a.is?.fitness} < 1.0`);
      if (a.is?.turnover === undefined || a.is?.turnover < 0.05 || a.is?.turnover > 0.35) {
        record.reasons.push(`Turnover ${((a.is?.turnover || 0)*100).toFixed(1)}% outside 5%-35%`);
      }

      if (record.reasons.length > 0) {
        record.status = 'REJECTED';
        console.log(`❌ REJECTED (${record.reasons.length} failed gates):`);
        record.reasons.forEach(r => console.log(`   • ${r}`));
        ledger.push(record);
        rejectedCount++;
        console.log(`----------------------------------------------------------------\n`);
        continue;
      }

      // If baseline passes, run full deep audit via Chrome
      let audit = null;
      for (let r = 0; r < 3; r++) {
        try {
          audit = await client.evaluate(`await window.AUDIT_ALPHA('${id}')`);
          break;
        } catch (err) {
          if (err.message.includes('navigated or closed') || err.message.includes('WebSocket')) {
            console.log(`⚠️ Reconnecting to tab...`);
            await new Promise(res => setTimeout(res, 2000));
            const re = await getClient();
            client.ws = re.client.ws;
          }
        }
      }

      if (!audit || !audit.pass) {
        record.status = 'REJECTED';
        record.reasons = (audit && audit.reasons) || ['Audit failed'];
        console.log(`❌ REJECTED (${record.reasons.length} failed gates):`);
        record.reasons.forEach(r => console.log(`   • ${r}`));
        ledger.push(record);
        rejectedCount++;
      } else {
        record.status = 'QUALIFIED';
        console.log(`🎉 QUALIFIED! All 8 mandatory gates passed!`);
        console.log(`   Prod Corr: ${audit.metrics.prodCorr} | Self Corr: ${audit.metrics.selfCorr} | Investability: ${audit.metrics.investabilityRatio?.toFixed(2)}`);

        // Name & Description
        const region = a.settings?.region || 'USA';
        const cleanName = `Calpha_${region}_${id.slice(0, 6)}_${Math.round((audit.metrics.prodCorr || 0.3) * 100)}`;
        const desc = await client.evaluate(`window.GEN_DESC(${JSON.stringify(a)}, ${audit.metrics.prodCorr})`);

        console.log(`📝 Setting Name: "${cleanName}"`);
        console.log(`📝 Setting Description: "${desc.slice(0, 90)}..." (${desc.length} chars)`);
        await client.evaluate(`await window.NAME('${id}', ${JSON.stringify(cleanName)}, ${JSON.stringify(desc)})`);

        // Submit
        console.log(`🚀 Submitting to WorldQuant BRAIN...`);
        const subRes = await client.evaluate(`await window.SUBMIT('${id}')`);
        if (subRes.ok || subRes.status === 200 || subRes.status === 201) {
          record.status = 'SUBMITTED';
          record.name = cleanName;
          record.response = subRes.text;
          console.log(`✅ [SUBMITTED SUCCESSFULLY] Alpha ${id} is submitted!`);
          submittedCount++;
        } else {
          record.status = 'SUBMISSION_FAILED';
          record.error = `${subRes.status}: ${subRes.text}`;
          console.error(`❌ [SUBMISSION FAILED] ${record.error}`);
        }
        ledger.push(record);
      }
      console.log(`----------------------------------------------------------------\n`);
      await new Promise(r => setTimeout(r, 1000));
    }

    console.log(`\n================================================================`);
    console.log(`🏁 AUTONOMOUS AUDIT & SUBMISSION BATCH COMPLETE`);
    console.log(`Total Candidates Evaluated: ${candidates.length}`);
    console.log(`Successfully Submitted:     ${submittedCount}`);
    console.log(`Rejected (Failed Criteria): ${rejectedCount}`);
    console.log(`================================================================\n`);

    console.log('📋 FINAL AUDIT LEDGER:');
    console.table(ledger.map(x => ({
      ID: x.id,
      Status: x.status,
      Sharpe: x.metrics?.sharpe !== undefined ? Number(x.metrics.sharpe).toFixed(2) : 'N/A',
      Fitness: x.metrics?.fitness !== undefined ? Number(x.metrics.fitness).toFixed(2) : 'N/A',
      Turnover: x.metrics?.turnover !== undefined ? (x.metrics.turnover*100).toFixed(1) + '%' : 'N/A',
      ProdCorr: x.metrics?.prodCorr !== undefined ? Number(x.metrics.prodCorr).toFixed(2) : 'N/A',
      RejectionReasons: (x.reasons || []).slice(0, 2).join('; ') || 'None (Submitted)'
    })));

    await client.close();
    return;
  }

  if (command === 'simulate') {
    const expr = args[1] || 'group_rank(ts_mean(ts_backfill(vec_sum(scl12_alltype_buzz), 60), 20), industry)';
    console.log(`\n🚀 Autonomous Simulation: ${expr}`);
    const result = await client.evaluate(`await window.AUTO_SIM(${JSON.stringify(expr)})`);
    console.log('📊 Result:', result);
    await client.close();
    return;
  }

  await client.close();
}

module.exports = { ChromeClient, findBrainTab, getClient, CDP_BASE };

if (require.main === module) {
  run().catch(err => {
    console.error('❌ Error:', err.message);
    process.exit(1);
  });
}
