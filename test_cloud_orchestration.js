// ==============================================================================
// END-TO-END TEST: CLOUD CONTROL SERVER + LOCAL WINDOWS AGENT + OFFLINE QUEUE
// ==============================================================================

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createCloudServer } = require('./cloud_server.js');
const { WindowsAgent } = require('./windows_agent.js');

const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-cloud-e2e-'));
const PASSWORD = 'test-cloud-password-123';
const AGENT_TOKEN = 'test-agent-hmac-secret-xyz-987';
const AUTH_HDR = { Authorization: 'Basic ' + Buffer.from(`admin:${PASSWORD}`).toString('base64') };

async function reqJson(baseUrl, pathOnly, opts = {}) {
  const res = await fetch(`${baseUrl}${pathOnly}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...AUTH_HDR, ...(opts.headers || {}) }
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

(async () => {
  const { server, store, pm } = createCloudServer({
    dataDir: TEST_DIR,
    password: PASSWORD,
    agentToken: AGENT_TOKEN,
    requireStepUp: false,
    onlineThresholdMs: 5000
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log('Cloud test server on', baseUrl);

  let agent = null;
  try {
    // 1. Healthcheck works without auth
    const hz = await fetch(`${baseUrl}/healthz`).then(r => r.json());
    assert.strictEqual(hz.ok, true);
    console.log('PASS 1: /healthz works');

    // 2. Unauthenticated user request is rejected
    const unauth = await fetch(`${baseUrl}/api/status`);
    assert.strictEqual(unauth.status, 401);
    console.log('PASS 2: Unauthenticated /api/status rejected (401)');

    // 3. Unauthenticated or invalid HMAC agent request is rejected
    const badAgent = await fetch(`${baseUrl}/api/agent/heartbeat`, { method: 'POST', body: '{}' });
    assert.strictEqual(badAgent.status, 401);
    console.log('PASS 3: Unsigned agent request rejected (401)');

    // 4. While PC is OFFLINE, phone can still manage prompts, saved commands, and queue a task!
    const cmdCreate = await reqJson(baseUrl, '/api/commands', {
      method: 'POST',
      body: JSON.stringify({ name: 'Echo Check', category: 'Test', command: 'node -v' })
    });
    assert.strictEqual(cmdCreate.status, 201);
    const cmdId = cmdCreate.data.command.id;

    const queuedRun = await reqJson(baseUrl, `/api/commands/${cmdId}/run`, { method: 'POST', body: '{}' });
    assert.strictEqual(queuedRun.status, 200);
    assert.strictEqual(queuedRun.data.task.status, 'QUEUED');
    const queuedTaskId = queuedRun.data.task.id;
    console.log('PASS 4: Offline PC still allows Saved Command creation & Task Queuing');

    // 5. Connect Local Windows Agent -> registers, marks PC ONLINE, claims & executes queued task!
    agent = new WindowsAgent({
      cloudUrl: baseUrl,
      agentToken: AGENT_TOKEN,
      agentId: 'test-win-pc',
      heartbeatMs: 2000
    });
    await agent.start();

    let taskDone = null;
    for (let i = 0; i < 20; i++) {
      const st = await reqJson(baseUrl, '/api/status');
      const t = st.data.tasks.tasks.find(x => x.id === queuedTaskId);
      if (t && ['DONE', 'FAILED'].includes(t.status)) {
        taskDone = t;
        break;
      }
      await new Promise(r => setTimeout(r, 300));
    }
    assert.ok(taskDone, 'Queued task should execute once Windows Agent connects');
    assert.strictEqual(taskDone.status, 'DONE');
    console.log('PASS 5: Windows Agent auto-claimed & executed offline-queued task:', taskDone.status);

    // 6. Verify PC shows ONLINE with live telemetry
    const stOnline = await reqJson(baseUrl, '/api/status');
    assert.strictEqual(stOnline.data.primaryAgent.online, true);
    assert.ok(stOnline.data.primaryAgent.telemetry.cpu.usagePct !== undefined);
    console.log('PASS 6: PC Agent reports ONLINE with live telemetry');

    // 7. Remote Permission Approval relay from Cloud -> Agent
    const createdPerm = pm.createRequest({
      agentName: 'test-win-pc',
      command: 'node test_permissions.js',
      scope: 'workspace:read-test',
      riskLevel: 'low'
    });
    const decided = await reqJson(baseUrl, `/api/permissions/${createdPerm.request.requestId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' })
    });
    assert.strictEqual(decided.status, 200);
    assert.strictEqual(decided.data.request.status, 'APPROVED_ONCE');
    console.log('PASS 7: Remote Permission Approval validated & relayed');

    // 8. Simulate PC going offline -> Cloud Server stays up and accessible!
    agent.stop();
    await new Promise(r => setTimeout(r, 200));
    const hzAfter = await fetch(`${baseUrl}/healthz`).then(r => r.json());
    assert.strictEqual(hzAfter.ok, true);
    console.log('PASS 8: Cloud Control Server remains online after PC Agent stops');

    console.log('\nALL 8 CLOUD ORCHESTRATION E2E TESTS PASSED!');
  } finally {
    if (agent) agent.stop();
    server.close();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  }
})().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
