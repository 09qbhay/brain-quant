// ==============================================================================
// SHARED HMAC-SHA256 AGENT AUTHENTICATION & REPLAY PROTECTION
// ==============================================================================
// Used by cloud_server.js (verify) and windows_agent.js (sign).
// Prevents unauthorized agent spoofing and replay attacks across networks.
// ==============================================================================

const crypto = require('crypto');

const MAX_CLOCK_SKEW_MS = 120 * 1000; // +/- 2 minutes

function signAgentRequest({ agentId, token, method, path, bodyStr = '' }) {
  const ts = String(Date.now());
  const nonce = crypto.randomBytes(12).toString('hex');
  const bodyHash = crypto.createHash('sha256').update(bodyStr || '').digest('hex');
  const canonical = `${String(method).toUpperCase()}\n${path}\n${agentId}\n${ts}\n${nonce}\n${bodyHash}`;
  const sig = crypto.createHmac('sha256', String(token)).update(canonical).digest('hex');
  return {
    'X-Agent-Id': String(agentId),
    'X-Agent-Timestamp': ts,
    'X-Agent-Nonce': nonce,
    'X-Agent-Signature': sig
  };
}

class AgentAuthVerifier {
  constructor(expectedToken) {
    this.expectedToken = String(expectedToken || '');
    this.seenNonces = new Map(); // nonce -> expiresAt
  }

  _pruneNonces() {
    const now = Date.now();
    for (const [k, exp] of this.seenNonces.entries()) {
      if (exp <= now) this.seenNonces.delete(k);
    }
  }

  verify(req, pathOnly, rawBodyStr = '') {
    if (!this.expectedToken) {
      return { ok: false, error: 'AGENT_TOKEN not configured on server' };
    }
    const agentId = String(req.headers['x-agent-id'] || '');
    const tsRaw = String(req.headers['x-agent-timestamp'] || '');
    const nonce = String(req.headers['x-agent-nonce'] || '');
    const sig = String(req.headers['x-agent-signature'] || '');

    if (!agentId || !tsRaw || !nonce || !sig) {
      return { ok: false, error: 'Missing agent authentication headers' };
    }

    const ts = Number(tsRaw);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > MAX_CLOCK_SKEW_MS) {
      return { ok: false, error: 'Agent request timestamp expired or skewed' };
    }

    this._pruneNonces();
    if (this.seenNonces.has(nonce)) {
      return { ok: false, error: 'Replay detected (duplicate nonce)' };
    }

    const bodyHash = crypto.createHash('sha256').update(rawBodyStr || '').digest('hex');
    const canonical = `${String(req.method).toUpperCase()}\n${pathOnly}\n${agentId}\n${tsRaw}\n${nonce}\n${bodyHash}`;
    const expectedSig = crypto.createHmac('sha256', this.expectedToken).update(canonical).digest('hex');

    const bufA = Buffer.from(sig, 'utf8');
    const bufB = Buffer.from(expectedSig, 'utf8');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return { ok: false, error: 'Invalid agent HMAC signature' };
    }

    this.seenNonces.set(nonce, Date.now() + MAX_CLOCK_SKEW_MS);
    return { ok: true, agentId };
  }
}

module.exports = { signAgentRequest, AgentAuthVerifier };
