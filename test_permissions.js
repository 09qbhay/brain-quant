// ==============================================================================
// COMPREHENSIVE TEST SUITE: Remote Permission Approval System
// ==============================================================================
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

const { PermissionManager } = require('./permission_manager.js');
const { requestAndRun } = require('./command_runner.js');
const { createDashboardServer } = require('./server.js');

const TEST_STATE = path.join(__dirname, 'test_permissions_state.json');
const TEST_AUDIT = path.join(__dirname, 'test_permissions_audit.log');
const TEST_PW = 'test_secret_pass_123';

function cleanup() {
  for (const f of [TEST_STATE, TEST_AUDIT, `${TEST_STATE}.tmp`]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

function httpReq(port, method, urlPath, { auth = true, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (auth) {
      headers.Authorization = 'Basic ' + Buffer.from(`admin:${TEST_PW}`).toString('base64');
    }
    let payload = null;
    if (body !== null) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, res => {
      let raw = '';
      res.on('data', c => raw += c.toString('utf8'));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) {}
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openSSE(port) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: '/api/events',
      headers: { Authorization: 'Basic ' + Buffer.from(`admin:${TEST_PW}`).toString('base64') }
    }, res => {
      assert.strictEqual(res.statusCode, 200);
      let buf = '';
      res.on('data', chunk => {
        buf += chunk.toString('utf8');
        const parts = buf.split('\n\n');
        buf = parts.pop();
        for (const p of parts) {
          const evMatch = p.match(/^event:\s*(.+)$/m);
          const dataMatch = p.match(/^data:\s*(.+)$/m);
          if (evMatch && dataMatch) {
            events.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
          }
        }
      });
      resolve({ events, close: () => { res.destroy(); req.destroy(); } });
    });
    req.on('error', reject);
  });
}

(async () => {
  cleanup();
  const pm = new PermissionManager({ stateFile: TEST_STATE, auditFile: TEST_AUDIT });
  const { server } = createDashboardServer({ permissionManager: pm, password: TEST_PW });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  console.log(`Test server listening on 127.0.0.1:${port}`);

  try {
    // 1. Unauthorized access attempts
    const unauth1 = await httpReq(port, 'GET', '/', { auth: false });
    assert.strictEqual(unauth1.status, 401);
    const unauth2 = await httpReq(port, 'GET', '/api/permissions', { auth: false });
    assert.strictEqual(unauth2.status, 401);
    const unauth3 = await httpReq(port, 'POST', '/api/permissions/request', { auth: false, body: { command: 'echo hi' } });
    assert.strictEqual(unauth3.status, 401);
    console.log('PASS 1: Unauthorized access blocked (401)');

    // 2. Existing dashboard endpoints + SW + Manifest
    const uiRes = await httpReq(port, 'GET', '/');
    assert.strictEqual(uiRes.status, 200);
    assert(uiRes.raw.includes('Permission Centre'));
    const statusRes = await httpReq(port, 'GET', '/api/status');
    assert.strictEqual(statusRes.status, 200);
    assert(statusRes.json.counts);
    const swRes = await httpReq(port, 'GET', '/sw.js');
    assert.strictEqual(swRes.status, 200);
    console.log('PASS 2: Existing dashboard, Permission UI, and SW verified');

    // 3. Real-time SSE stream
    const sse = await openSSE(port);
    await new Promise(r => setTimeout(r, 150));
    assert(sse.events.some(e => e.event === 'init'), 'SSE should emit init');

    // 4. Create permission request + deduplication
    const create1 = await httpReq(port, 'POST', '/api/permissions/request', {
      body: {
        agentName: 'BRAIN-Agent',
        command: 'node -e "console.log(\'REMOTE_OK\')"',
        cwd: __dirname,
        reason: 'Run test diagnostic',
        scope: 'workspace:diag',
        impact: 'Prints diagnostic output',
        riskLevel: 'low',
        dedupeKey: 'diag-1'
      }
    });
    assert.strictEqual(create1.status, 201);
    const req1 = create1.json.request;
    assert.strictEqual(req1.status, 'PENDING');

    const dupCreate = await httpReq(port, 'POST', '/api/permissions/request', {
      body: { command: 'node -e "console.log(\'REMOTE_OK\')"', dedupeKey: 'diag-1' }
    });
    assert.strictEqual(dupCreate.json.deduplicated, true);
    assert.strictEqual(dupCreate.json.request.requestId, req1.requestId);

    // 5. Tamper check (commandHash mismatch)
    const tamper = await httpReq(port, 'POST', `/api/permissions/${req1.requestId}/decide`, {
      body: { decision: 'allow_once', expectedCommandHash: '0000badhash' }
    });
    assert.strictEqual(tamper.status, 409);

    // 6. Mobile approval (allow_once) + automatic execution + SSE delivery
    const approve1 = await httpReq(port, 'POST', `/api/permissions/${req1.requestId}/decide`, {
      body: { decision: 'allow_once', expectedCommandHash: req1.commandHash }
    });
    assert.strictEqual(approve1.status, 200);

    // Wait briefly for child process completion
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 100));
      const snap = await httpReq(port, 'GET', '/api/permissions');
      const cur = snap.json.requests.find(x => x.requestId === req1.requestId);
      if (cur && cur.status === 'COMPLETED') break;
    }
    const snap1 = await httpReq(port, 'GET', '/api/permissions');
    const done1 = snap1.json.requests.find(x => x.requestId === req1.requestId);
    assert.strictEqual(done1.status, 'COMPLETED');
    assert.strictEqual(done1.execution.exitCode, 0);
    assert(done1.execution.stdout.includes('REMOTE_OK'));
    assert(sse.events.some(e => e.event === 'permission_snapshot'), 'SSE should receive permission_snapshot');
    console.log('PASS 3-6: SSE, dedupe, tamper protection, Allow Once & auto-execution verified');

    // 7. Replay / duplicate approval protection
    const replay = await httpReq(port, 'POST', `/api/permissions/${req1.requestId}/decide`, {
      body: { decision: 'allow_once', expectedCommandHash: req1.commandHash }
    });
    assert.strictEqual(replay.status, 409);
    console.log('PASS 7: Replay/duplicate approval blocked (409)');

    // 8. Mobile denial
    const create2 = await httpReq(port, 'POST', '/api/permissions/request', {
      body: { command: 'node -e "console.log(\'SHOULD_NOT_RUN\')"', reason: 'Deny test' }
    });
    const req2 = create2.json.request;
    const denyRes = await httpReq(port, 'POST', `/api/permissions/${req2.requestId}/decide`, {
      body: { decision: 'deny', expectedCommandHash: req2.commandHash }
    });
    assert.strictEqual(denyRes.status, 200);
    assert.strictEqual(denyRes.json.request.status, 'DENIED');
    assert.strictEqual(denyRes.json.request.execution, null);
    console.log('PASS 8: Mobile denial verified (no execution)');

    // 9. Critical command blocks Allow for Session
    const createCrit = await httpReq(port, 'POST', '/api/permissions/request', {
      body: { command: 'rm -rf /tmp/fake_dir', reason: 'Critical test' }
    });
    assert.strictEqual(createCrit.json.request.riskLevel, 'critical');
    const critSess = await httpReq(port, 'POST', `/api/permissions/${createCrit.json.request.requestId}/decide`, {
      body: { decision: 'allow_session' }
    });
    assert.strictEqual(critSess.status, 403);
    console.log('PASS 9: Critical-risk command blocked from session-level approval (403)');

    // 10. Scoped Session Grant + Revocation
    const scopedCmd = 'node -e "console.log(\'SCOPED_OK\')"';
    const cSess = await httpReq(port, 'POST', '/api/permissions/request', {
      body: { agentName: 'WorkerA', command: scopedCmd, cwd: __dirname, scope: 'test:scoped' }
    });
    const dSess = await httpReq(port, 'POST', `/api/permissions/${cSess.json.request.requestId}/decide`, {
      body: { decision: 'allow_session' }
    });
    assert.strictEqual(dSess.status, 200);
    assert(dSess.json.grant.grantId);

    // Same exact (command, cwd, scope, agentName) -> auto-approved
    const cSess2 = await httpReq(port, 'POST', '/api/permissions/request', {
      body: { agentName: 'WorkerA', command: scopedCmd, cwd: __dirname, scope: 'test:scoped' }
    });
    assert.strictEqual(cSess2.json.autoApproved, true);

    // Different command -> NOT auto-approved (must prompt)
    const cOther = await httpReq(port, 'POST', '/api/permissions/request', {
      body: { agentName: 'WorkerA', command: 'node -e "console.log(\'OTHER\')"', cwd: __dirname, scope: 'test:scoped' }
    });
    assert.strictEqual(cOther.json.autoApproved, false);
    assert.strictEqual(cOther.json.request.status, 'PENDING');

    // Revoke session grant -> subsequent identical request requires approval again
    const rev = await httpReq(port, 'POST', '/api/permissions/sessions/revoke', {
      body: { grantId: dSess.json.grant.grantId }
    });
    assert.strictEqual(rev.json.revoked, 1);
    const cAfterRev = await httpReq(port, 'POST', '/api/permissions/request', {
      body: { agentName: 'WorkerA', command: scopedCmd, cwd: __dirname, scope: 'test:scoped' }
    });
    assert.strictEqual(cAfterRev.json.autoApproved, false);
    assert.strictEqual(cAfterRev.json.request.status, 'PENDING');
    console.log('PASS 10: Scoped session grant & revocation verified');

    // 11. Expired request
    const cExp = pm.createRequest({ command: 'echo expired_test', ttlMs: 1000 });
    // Force expiry timestamp into past and trigger sweep
    cExp.request.expiresAt = Date.now() - 10;
    const expDecide = await httpReq(port, 'POST', `/api/permissions/${cExp.request.requestId}/decide`, {
      body: { decision: 'allow_once' }
    });
    assert.strictEqual(expDecide.status, 409); // expired -> status EXPIRED
    assert.strictEqual(pm.getRequest(cExp.request.requestId).status, 'EXPIRED');
    console.log('PASS 11: Expired request handling verified');

    // 12. Task isolation & automatic resumption via requestAndRun
    let independentFinishedFirst = false;
    const gatedPromise = requestAndRun(pm, {
      agentName: 'GatedTask',
      command: 'node -e "console.log(\'RESUMED_OK\')"',
      cwd: __dirname,
      reason: 'Verify task isolation and resumption'
    });
    const independentTask = (async () => {
      await new Promise(r => setTimeout(r, 40));
      independentFinishedFirst = true;
    })();
    await independentTask;
    assert.strictEqual(independentFinishedFirst, true, 'Independent task must not block on gated task');

    const pendingGated = pm.getSnapshot().requests.find(r => r.agentName === 'GatedTask' && r.status === 'PENDING');
    assert(pendingGated, 'Gated task should be PENDING');
    // Approve without server double-executing (pm.decideRequest directly or via API with executeOnApprove=false)
    pm.decideRequest(pendingGated.requestId, 'allow_once', { actor: 'mobile-test' });
    const gatedResult = await gatedPromise;
    assert.strictEqual(gatedResult.status, 'COMPLETED');
    assert(gatedResult.execution.stdout.includes('RESUMED_OK'));
    console.log('PASS 12: Task isolation & automatic resumption verified');

    // 13. Restart recovery (interrupted EXECUTING becomes FAILED, no duplicate exec)
    const stuck = pm.createRequest({ command: 'echo stuck' }).request;
    pm.decideRequest(stuck.requestId, 'allow_once');
    pm.markExecuting(stuck.requestId);
    pm.close();
    const pmReloaded = new PermissionManager({ stateFile: TEST_STATE, auditFile: TEST_AUDIT });
    const recovered = pmReloaded.getRequest(stuck.requestId);
    assert.strictEqual(recovered.status, 'FAILED');
    assert(recovered.execution.error.includes('restart'));
    pmReloaded.close();
    console.log('PASS 13: Persistence & restart recovery verified');

    sse.close();
    console.log('\nALL 13 PERMISSION SYSTEM TESTS PASSED!');
  } finally {
    server.close();
    cleanup();
  }
})().catch(err => {
  console.error('TEST FAILED:', err);
  cleanup();
  process.exit(1);
});
