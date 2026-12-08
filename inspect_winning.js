const { getClient } = require('./brain_bridge.js');

async function checkWinningChecks() {
  const { client } = await getClient();
  const a0 = await client.evaluate("NF('/alphas/3q0zMolg').then(r => r.json())");
  console.log('operatorCount for 3q0zMolg:', a0.regular?.operatorCount);
  console.log('status for 3q0zMolg:', a0.status);
  
  const ch = await client.evaluate("NF('/alphas/3q0zMolg/check').then(r => r.json())");
  console.log('Checks for 3q0zMolg:', (ch.is?.checks || []).map(c => c.name + ':' + c.result));
  
  const prod = await client.evaluate("W.corr('3q0zMolg', 'prod')");
  console.log('Prod corr for 3q0zMolg:', prod);

  await client.close();
}
checkWinningChecks().catch(console.error);
