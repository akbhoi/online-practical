import { createHmac, timingSafeEqual } from 'node:crypto';

// Requests from the Cloudflare Worker are signed with a shared secret:
//   signature = hex(HMAC-SHA256(secret, `${timestamp}.${METHOD}.${path}.${body}`))
// The Worker implements the same scheme with WebCrypto (worker/src/gateway.ts).
// This is a second lock behind Cloudflare Access: even if the tunnel hostname
// were reachable without the Access service token, unsigned or replayed
// requests are rejected.

export const TIMESTAMP_HEADER = 'x-gateway-timestamp';
export const SIGNATURE_HEADER = 'x-gateway-signature';
const MAX_SKEW_MS = 60000;

export function sign(secret, timestamp, method, path, body) {
  return createHmac('sha256', secret).update(`${timestamp}.${method.toUpperCase()}.${path}.${body}`).digest('hex');
}

export class SignatureVerifier {
  constructor(secret, now = () => Date.now()) {
    this.secret = secret;
    this.now = now;
    this.seen = new Map();
    this.sweepTimer = setInterval(() => this.sweep(), MAX_SKEW_MS);
    this.sweepTimer.unref();
  }

  // Returns null if valid, otherwise a short reason (logged, never returned
  // to the caller in detail).
  verify({ timestamp, signature, method, path, body }) {
    if (typeof timestamp !== 'string' || !/^\d{13}$/.test(timestamp)) return 'missing or malformed timestamp';
    if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return 'missing or malformed signature';
    const skew = Math.abs(this.now() - Number(timestamp));
    if (skew > MAX_SKEW_MS) return `timestamp outside allowed window (${skew} ms)`;
    const expected = Buffer.from(sign(this.secret, timestamp, method, path, body), 'hex');
    const given = Buffer.from(signature, 'hex');
    if (!timingSafeEqual(expected, given)) return 'signature mismatch';
    if (this.seen.has(signature)) return 'replayed request';
    this.seen.set(signature, Number(timestamp));
    return null;
  }

  sweep() {
    const cutoff = this.now() - 2 * MAX_SKEW_MS;
    for (const [signature, timestamp] of this.seen) {
      if (timestamp < cutoff) this.seen.delete(signature);
    }
  }

  close() {
    clearInterval(this.sweepTimer);
  }
}
