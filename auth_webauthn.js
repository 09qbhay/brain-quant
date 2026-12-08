// ==============================================================================
// WEBAUTHN BIOMETRIC AUTH, STEP-UP VERIFICATION, SESSIONS & RATE LIMITING
// ==============================================================================
// Uses native FIDO2/WebAuthn (Fingerprint / Face ID / Passkeys) via Node crypto.
// Zero raw biometric data is ever collected, transmitted, or stored.
// ==============================================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEVICES_FILE = path.join(__dirname, 'trusted_devices.json');
const AUTH_AUDIT_FILE = path.join(__dirname, 'auth_audit.log');

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const STEP_UP_TTL_MS = 3 * 60 * 1000; // 3 minutes fresh biometric window for sensitive actions
const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes

function base64urlToBuf(str) {
  const b64 = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  return Buffer.from(b64 + pad, 'base64');
}

function bufToBase64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function spkiDerToPem(derBuf) {
  const b64 = Buffer.from(derBuf).toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----\n`;
}

// Minimal CBOR decoder for WebAuthn COSE public keys (ES256 / RS256)
function decodeCbor(buf, offset = 0) {
  const byte = buf[offset];
  const major = byte >> 5;
  const info = byte & 0x1f;
  let pos = offset + 1;

  function readLen(ai) {
    if (ai < 24) return ai;
    if (ai === 24) { const v = buf[pos]; pos += 1; return v; }
    if (ai === 25) { const v = buf.readUInt16BE(pos); pos += 2; return v; }
    if (ai === 26) { const v = buf.readUInt32BE(pos); pos += 4; return v; }
    throw new Error(`Unsupported CBOR length info ${ai}`);
  }

  if (major === 0) return { val: readLen(info), next: pos };
  if (major === 1) return { val: -1 - readLen(info), next: pos };
  if (major === 2) {
    const len = readLen(info);
    const val = buf.subarray(pos, pos + len);
    return { val, next: pos + len };
  }
  if (major === 3) {
    const len = readLen(info);
    const val = buf.subarray(pos, pos + len).toString('utf8');
    return { val, next: pos + len };
  }
  if (major === 4) {
    const len = readLen(info);
    const arr = [];
    for (let i = 0; i < len; i++) {
      const r = decodeCbor(buf, pos);
      arr.push(r.val);
      pos = r.next;
    }
    return { val: arr, next: pos };
  }
  if (major === 5) {
    const len = readLen(info);
    const map = {};
    for (let i = 0; i < len; i++) {
      const k = decodeCbor(buf, pos);
      const v = decodeCbor(buf, k.next);
      map[k.val] = v.val;
      pos = v.next;
    }
    return { val: map, next: pos };
  }
  throw new Error(`Unsupported CBOR major type ${major}`);
}

function coseKeyToPem(coseBuf) {
  const { val: cose } = decodeCbor(coseBuf, 0);
  const kty = cose[1];
  const alg = cose[3];
  if (kty === 2 && (alg === -7 || cose[-1] === 1)) {
    // EC2 P-256 -> SPKI DER header + 0x04 + x(32) + y(32)
    const x = Buffer.from(cose[-2]);
    const y = Buffer.from(cose[-3]);
    const spkiPrefix = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');
    const der = Buffer.concat([spkiPrefix, x, y]);
    return { pem: spkiDerToPem(der), alg: 'ES256' };
  }
  if (kty === 3 && alg === -257) {
    // RSA RS256 via Node KeyObject JWK
    const keyObj = crypto.createPublicKey({
      key: {
        kty: 'RSA',
        n: bufToBase64url(cose[-1]),
        e: bufToBase64url(cose[-2])
      },
      format: 'jwk'
    });
    return { pem: keyObj.export({ type: 'spki', format: 'pem' }), alg: 'RS256' };
  }
  throw new Error(`Unsupported COSE key type/alg (kty=${kty}, alg=${alg})`);
}

function parseAuthenticatorData(authDataBuf) {
  const rpIdHash = authDataBuf.subarray(0, 32);
  const flags = authDataBuf[32];
  const signCount = authDataBuf.readUInt32BE(33);
  return {
    rpIdHash,
    flags,
    userPresent: !!(flags & 0x01),
    userVerified: !!(flags & 0x04),
    attestedCredData: !!(flags & 0x40),
    signCount
  };
}

class AuthManager {
  constructor(opts = {}) {
    this.devicesFile = opts.devicesFile || DEVICES_FILE;
    this.auditFile = opts.auditFile || AUTH_AUDIT_FILE;
    this.sessionSecret = opts.sessionSecret || crypto.randomBytes(32);
    this.challenges = new Map(); // challengeB64u -> { type, createdAt, rpId, origin }
    this.sessions = new Map(); // sessionId -> { sessionId, deviceId, createdAt, expiresAt, freshAuthAt, revoked }
    this.rateLimits = new Map(); // ip -> [timestamps]
    this.state = { devices: [] };
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.devicesFile)) {
        const raw = JSON.parse(fs.readFileSync(this.devicesFile, 'utf8'));
        this.state.devices = Array.isArray(raw.devices) ? raw.devices : [];
      }
    } catch (e) {
      this.state.devices = [];
    }
  }

  _save() {
    const tmp = `${this.devicesFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.devicesFile);
  }

  _audit(eventType, details = {}) {
    try {
      fs.appendFileSync(this.auditFile, JSON.stringify({ ts: new Date().toISOString(), eventType, ...details }) + '\n', 'utf8');
    } catch (e) {}
  }

  checkRateLimit(ip, maxPerMin = 90) {
    const now = Date.now();
    const key = String(ip || 'unknown');
    const arr = (this.rateLimits.get(key) || []).filter(t => now - t < 60000);
    arr.push(now);
    this.rateLimits.set(key, arr);
    return arr.length <= maxPerMin;
  }

  hasRegisteredDevices() {
    return this.state.devices.some(d => !d.revoked);
  }

  listDevices() {
    return this.state.devices.filter(d => !d.revoked).map(d => ({
      deviceId: d.deviceId,
      credentialId: d.credentialId,
      deviceName: d.deviceName,
      alg: d.alg,
      signCount: d.signCount,
      createdAt: d.createdAt,
      lastUsedAt: d.lastUsedAt
    }));
  }

  createRegistrationOptions(rpId, origin) {
    const challenge = bufToBase64url(crypto.randomBytes(32));
    this.challenges.set(challenge, { type: 'create', createdAt: Date.now(), rpId, origin });
    return {
      challenge,
      rp: { name: 'WorldQuant BRAIN Control Centre', id: rpId },
      user: {
        id: bufToBase64url(Buffer.from('brain-owner-admin')),
        name: 'admin',
        displayName: 'Laptop Owner (Biometric)'
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },   // ES256
        { type: 'public-key', alg: -257 }  // RS256
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred'
      },
      timeout: 60000,
      attestation: 'none'
    };
  }

  verifyRegistration({ id, rawId, response, deviceName = 'Mobile Passkey', expectedRpId, expectedOrigin }) {
    const clientDataBuf = base64urlToBuf(response.clientDataJSON);
    const clientData = JSON.parse(clientDataBuf.toString('utf8'));
    if (clientData.type !== 'webauthn.create') {
      throw new Error('Invalid clientData type for registration');
    }
    const ch = this.challenges.get(clientData.challenge);
    if (!ch || ch.type !== 'create' || Date.now() - ch.createdAt > CHALLENGE_TTL_MS) {
      throw new Error('Registration challenge missing or expired');
    }
    this.challenges.delete(clientData.challenge);

    if (expectedOrigin && clientData.origin !== expectedOrigin) {
      throw new Error(`Origin mismatch: ${clientData.origin}`);
    }

    let publicKeyPem;
    let alg = 'ES256';
    let signCount = 0;

    if (response.publicKey) {
      publicKeyPem = spkiDerToPem(base64urlToBuf(response.publicKey));
      alg = response.publicKeyAlgorithm === -257 ? 'RS256' : 'ES256';
    } else if (response.attestationObject) {
      const { val: att } = decodeCbor(base64urlToBuf(response.attestationObject), 0);
      const authData = Buffer.from(att.authData);
      const parsed = parseAuthenticatorData(authData);
      if (expectedRpId) {
        const expectedHash = crypto.createHash('sha256').update(expectedRpId).digest();
        if (!parsed.rpIdHash.equals(expectedHash)) {
          throw new Error('RP ID hash mismatch');
        }
      }
      if (!parsed.userPresent || !parsed.attestedCredData) {
        throw new Error('Authenticator did not provide attested credential data');
      }
      signCount = parsed.signCount;
      const credIdLen = authData.readUInt16BE(53);
      const coseBuf = authData.subarray(55 + credIdLen);
      const coseRes = coseKeyToPem(coseBuf);
      publicKeyPem = coseRes.pem;
      alg = coseRes.alg;
    } else {
      throw new Error('Missing attestationObject or publicKey');
    }

    const credId = id || rawId;
    const device = {
      deviceId: crypto.randomUUID(),
      credentialId: credId,
      deviceName,
      publicKeyPem,
      alg,
      signCount,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      revoked: false
    };

    this.state.devices.push(device);
    this._save();
    const session = this.issueSession(device.deviceId, true);
    this._audit('DEVICE_REGISTERED', { deviceId: device.deviceId, deviceName, alg });
    return { device, session };
  }

  createAuthenticationOptions(rpId, origin) {
    const active = this.state.devices.filter(d => !d.revoked);
    if (!active.length) {
      throw new Error('No trusted biometric devices registered');
    }
    const challenge = bufToBase64url(crypto.randomBytes(32));
    this.challenges.set(challenge, { type: 'get', createdAt: Date.now(), rpId, origin });
    return {
      challenge,
      rpId,
      userVerification: 'required',
      timeout: 60000,
      allowCredentials: active.map(d => ({ type: 'public-key', id: d.credentialId }))
    };
  }

  verifyAuthentication({ id, response, expectedRpId, expectedOrigin }) {
    const device = this.state.devices.find(d => !d.revoked && d.credentialId === id);
    if (!device) {
      this._audit('AUTH_UNKNOWN_DEVICE', { credentialId: id });
      throw new Error('Unknown or revoked biometric device');
    }

    const clientDataBuf = base64urlToBuf(response.clientDataJSON);
    const clientData = JSON.parse(clientDataBuf.toString('utf8'));
    if (clientData.type !== 'webauthn.get') {
      throw new Error('Invalid clientData type for authentication');
    }
    const ch = this.challenges.get(clientData.challenge);
    if (!ch || ch.type !== 'get' || Date.now() - ch.createdAt > CHALLENGE_TTL_MS) {
      this._audit('AUTH_CHALLENGE_EXPIRED', { deviceId: device.deviceId });
      throw new Error('Authentication challenge missing, replayed, or expired');
    }
    this.challenges.delete(clientData.challenge);

    if (expectedOrigin && clientData.origin !== expectedOrigin) {
      throw new Error(`Origin mismatch: ${clientData.origin}`);
    }

    const authDataBuf = base64urlToBuf(response.authenticatorData);
    const parsed = parseAuthenticatorData(authDataBuf);
    if (expectedRpId) {
      const expectedHash = crypto.createHash('sha256').update(expectedRpId).digest();
      if (!parsed.rpIdHash.equals(expectedHash)) {
        throw new Error('RP ID hash mismatch');
      }
    }
    if (!parsed.userPresent || !parsed.userVerified) {
      this._audit('AUTH_UV_MISSING', { deviceId: device.deviceId });
      throw new Error('Biometric user verification (UV) failed');
    }
    if (parsed.signCount > 0 && parsed.signCount <= device.signCount) {
      this._audit('AUTH_REPLAY_COUNTER', { deviceId: device.deviceId, got: parsed.signCount, expectedGt: device.signCount });
      throw new Error('Authenticator signCount replay/clone detected');
    }

    const clientHash = crypto.createHash('sha256').update(clientDataBuf).digest();
    const signedData = Buffer.concat([authDataBuf, clientHash]);
    const sigBuf = base64urlToBuf(response.signature);
    const ok = crypto.verify('sha256', signedData, device.publicKeyPem, sigBuf);
    if (!ok) {
      this._audit('AUTH_INVALID_SIGNATURE', { deviceId: device.deviceId });
      throw new Error('Invalid biometric cryptographic signature');
    }

    device.signCount = Math.max(device.signCount, parsed.signCount);
    device.lastUsedAt = Date.now();
    this._save();

    const session = this.issueSession(device.deviceId, true);
    this._audit('AUTH_SUCCESS', { deviceId: device.deviceId, deviceName: device.deviceName });
    return { device, session };
  }

  issueSession(deviceId, freshBiometric = false) {
    const sessionId = crypto.randomUUID();
    const now = Date.now();
    const sess = {
      sessionId,
      deviceId,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      freshAuthAt: freshBiometric ? now : 0,
      revoked: false
    };
    this.sessions.set(sessionId, sess);
    const sig = crypto.createHmac('sha256', this.sessionSecret).update(sessionId).digest('hex');
    return { token: `${sessionId}.${sig}`, expiresAt: sess.expiresAt, freshAuthAt: sess.freshAuthAt };
  }

  validateSessionToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [sessionId, sig] = token.split('.');
    const expectedSig = crypto.createHmac('sha256', this.sessionSecret).update(sessionId).digest('hex');
    if (sig.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) return null;
    const sess = this.sessions.get(sessionId);
    if (!sess || sess.revoked || Date.now() > sess.expiresAt) return null;
    return sess;
  }

  hasFreshStepUp(sess) {
    if (!this.hasRegisteredDevices()) return true; // Bootstrap mode before first passkey registered
    if (!sess || sess.revoked) return false;
    return (Date.now() - (sess.freshAuthAt || 0)) <= STEP_UP_TTL_MS;
  }

  revokeDeviceOrSessions(deviceId = null) {
    let count = 0;
    for (const d of this.state.devices) {
      if (!d.revoked && (!deviceId || d.deviceId === deviceId)) {
        d.revoked = true;
        count++;
      }
    }
    for (const sess of this.sessions.values()) {
      if (!sess.revoked && (!deviceId || sess.deviceId === deviceId)) {
        sess.revoked = true;
      }
    }
    if (count > 0) this._save();
    this._audit('SESSION_OR_DEVICE_REVOKED', { deviceId: deviceId || 'ALL', count });
    return count;
  }
}

module.exports = {
  AuthManager,
  STEP_UP_TTL_MS,
  SESSION_TTL_MS
};
