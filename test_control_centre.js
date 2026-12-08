// ==============================================================================
// END-TO-END TEST SUITE: Remote System & AI Agent Control Centre
// ==============================================================================
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const { PermissionManager } = require('./permission_manager.js');
const { AuthManager } = require('./auth_webauthn.js');
const { SystemMonitor } = require('./system_monitor.js');
const { PromptLibrary } = require('./prompt_library.js');
const { TerminalManager } = require('./terminal_manager.js');
const { createDashboardServer } = require('./server.js');

const TMP_FILES = [
  path.join(__dirname, 'cc_test_perm.json'),
  path.join(__dirname, 'cc_test_perm.log'),
  path.join(__dirname, 'cc_test_dev.json'),
  path.join(__dirname, 'cc_test_auth.log'),
  path.join(__dirname, 'cc_test_pow.json'),
  path.join(__dirname, 'cc_test_prompts.json'),
  path.join(__dirname, 'cc_test_tasks.json')
];
const TEST_PW = 'cc_test_pw_999';

function cleanup() {
  for (const f of TMP_FILES) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
    if (fs.existsSync(`${f}.tmp`)) fs.unlinkSync(`${f}.tmp`);
  }
}

function bufToB64u(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function httpReq(port, method, urlPath, { auth = true, cookie = null, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (auth) {
      headers.Authorization = 'Basic ' + Buffer.from(`admin:${TEST_PW}`).toString('base64');
    }
    if (cookie) headers.Cookie = cookie;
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
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

(async () => {
  cleanup();
  const pm = new PermissionManager({ stateFile: TMP_FILES[0], auditFile: TMP_FILES[1] });
  const authMgr = new AuthManager({ devicesFile: TMP_FILES[2], auditFile: TMP_FILES[3] });
  const sys = new SystemMonitor({ powerLogFile: TMP_FILES[4] });
  const prompts = new PromptLibrary({ file: TMP_FILES[5] });
  const term = new TerminalManager({ tasksFile: TMP_FILES[6] });

  const { server } = createDashboardServer({
    permissionManager: pm,
    authManager: authMgr,
    systemMonitor: sys,
    promptLibrary: prompts,
    terminalManager: term,
    password: TEST_PW
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  console.log(`Control Centre test server on 127.0.0.1:${port}`);

  try {
    // 1. Telemetry & Hardware WoL capabilities
    const tel = await httpReq(port, 'GET', '/api/system/telemetry');
    assert.strictEqual(tel.status, 200);
    assert.strictEqual(tel.json.online, true);
    assert(tel.json.ram.totalGb > 0);
    assert(tel.json.capabilities);
    console.log('PASS 1: System telemetry & hardware capability detection verified');

    // 2. WebAuthn Biometric Registration (real ES256 P-256 keypair)
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
    const regOpt = await httpReq(port, 'POST', '/api/auth/webauthn/register/options');
    assert.strictEqual(regOpt.status, 200);

    const credId = bufToB64u(crypto.randomBytes(16));
    const regClientData = Buffer.from(JSON.stringify({
      type: 'webauthn.create',
      challenge: regOpt.json.challenge,
      origin: `http://127.0.0.1:${port}`
    }), 'utf8');
    const regVerify = await httpReq(port, 'POST', '/api/auth/webauthn/register/verify', {
      body: {
        id: credId,
        rawId: credId,
        deviceName: 'Pixel-Test-Phone',
        response: {
          clientDataJSON: bufToB64u(regClientData),
          publicKey: bufToB64u(spkiDer),
          publicKeyAlgorithm: -7
        }
      }
    });
    assert.strictEqual(regVerify.status, 200);
    assert.strictEqual(regVerify.json.ok, true);
    console.log('PASS 2: WebAuthn passkey registration verified');

    // 3. Fresh Biometric Step-Up Gate (without cookie -> 403 STEP_UP_REQUIRED)
    const blockedPow = await httpReq(port, 'POST', '/api/system/power', {
      body: { action: 'wake', mac: '48-45-E6-80-47-39' }
    });
    assert.strictEqual(blockedPow.status, 403);
    assert.strictEqual(blockedPow.json.code, 'STEP_UP_REQUIRED');
    console.log('PASS 3: Sensitive action blocked without fresh biometric step-up (403)');

    // 4. WebAuthn Login / Step-Up Assertion + Anti-Clone Replay Check
    const loginOpt = await httpReq(port, 'POST', '/api/auth/webauthn/login/options');
    assert.strictEqual(loginOpt.status, 200);

    function signAssertion(challenge, signCountVal) {
      const rpHash = crypto.createHash('sha256').update('127.0.0.1').digest();
      const flags = Buffer.from([0x05]); // UP (0x01) + UV (0x04)
      const cnt = Buffer.alloc(4);
      cnt.writeUInt32BE(signCountVal, 0);
      const authData = Buffer.concat([rpHash, flags, cnt]);
      const clientData = Buffer.from(JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin: `http://127.0.0.1:${port}`
      }), 'utf8');
      const clientHash = crypto.createHash('sha256').update(clientData).digest();
      const sig = crypto.sign('sha256', Buffer.concat([authData, clientHash]), privateKey);
      return {
        id: credId,
        response: {
          clientDataJSON: bufToB64u(clientData),
          authenticatorData: bufToB64u(authData),
          signature: bufToB64u(sig)
        }
      };
    }

    const loginVer = await httpReq(port, 'POST', '/api/auth/webauthn/login/verify', {
      body: signAssertion(loginOpt.json.challenge, 1)
    });
    assert.strictEqual(loginVer.status, 200);
    const cookie = `brain_sess=${encodeURIComponent(loginVer.json.session.token)}`;

    // Replay with same signCount=1 -> 401
    const loginOpt2 = await httpReq(port, 'POST', '/api/auth/webauthn/login/options');
    const replayLogin = await httpReq(port, 'POST', '/api/auth/webauthn/login/verify', {
      body: signAssertion(loginOpt2.json.challenge, 1)
    });
    assert.strictEqual(replayLogin.status, 401);
    console.log('PASS 4: WebAuthn biometric assertion + signCount replay protection verified');

    // 5. Remote Wake-on-LAN (with fresh biometric session)
    const wolRes = await httpReq(port, 'POST', '/api/system/power', {
      cookie,
      body: { action: 'wake', mac: '48-45-E6-80-47-39', broadcastIp: '127.0.0.1', port: 9 }
    });
    assert.strictEqual(wolRes.status, 200);
    assert.strictEqual(wolRes.json.bytes, 102);
    console.log('PASS 5: Wake-on-LAN magic packet dispatch verified (102 bytes)');

    // 6. Prompt Library CRUD + Version History
    const pAdd = await httpReq(port, 'POST', '/api/prompts', {
      cookie,
      body: { title: 'Test Prompt', category: 'Testing', targetAgent: 'claude-cli', content: 'v1 content', isDefault: true }
    });
    assert.strictEqual(pAdd.status, 201);
    const pid = pAdd.json.prompt.id;

    const pEdit = await httpReq(port, 'PUT', `/api/prompts/${pid}`, {
      cookie,
      body: { content: 'v2 content' }
    });
    assert.strictEqual(pEdit.json.prompt.version, 2);
    assert.strictEqual(pEdit.json.prompt.history.length, 1);

    const pDup = await httpReq(port, 'POST', `/api/prompts/${pid}/duplicate`, { cookie });
    assert.strictEqual(pDup.status, 201);
    const pDel = await httpReq(port, 'DELETE', `/api/prompts/${pDup.json.prompt.id}`, { cookie });
    assert.strictEqual(pDel.status, 200);
    console.log('PASS 6: Prompt Library CRUD + version history verified');

    // 7. Restricted Terminal Execution & Directory Isolation
    const badDir = await httpReq(port, 'POST', '/api/terminal/run', {
      cookie,
      body: { agent: 'powershell-project', cwd: 'C:\\Windows\\System32', command: 'Get-Location' }
    });
    assert.strictEqual(badDir.status, 400);

    const goodTerm = await httpReq(port, 'POST', '/api/terminal/run', {
      cookie,
      body: { agent: 'powershell-project', command: 'Write-Output "TERM_OK"' }
    });
    assert.strictEqual(goodTerm.status, 201);
    const tid = goodTerm.json.task.taskId;
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 150));
      const ts = await httpReq(port, 'GET', '/api/terminal', { cookie });
      const found = ts.json.tasks.find(x => x.taskId === tid);
      if (found && found.status === 'COMPLETED') {
        assert(found.outputTail.includes('TERM_OK'));
        break;
      }
    }
    console.log('PASS 7: Restricted project terminal & workspace isolation verified');

    // 8. Remote Session & Device Revocation
    const rev = await httpReq(port, 'POST', '/api/auth/devices/revoke', { cookie, body: { all: true } });
    assert.strictEqual(rev.status, 200);
    assert.strictEqual(rev.json.revoked, 1);
    const afterRev = await httpReq(port, 'GET', '/api/auth/status', { auth: false, cookie });
    assert.strictEqual(afterRev.status, 401);
    console.log('PASS 8: Remote device & session revocation verified');

    console.log('\nALL 8 CONTROL CENTRE END-TO-END TESTS PASSED!');
  } finally {
    server.close();
    cleanup();
  }
})().catch(err => {
  console.error('CONTROL CENTRE TEST FAILED:', err);
  cleanup();
  process.exit(1);
});
