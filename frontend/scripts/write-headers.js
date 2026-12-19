// Writes dist/_headers for Cloudflare Pages with a strict Content Security
// Policy. connect-src must name the API origin, which is only known at build
// time (VITE_API_BASE), so the file is generated rather than committed.
import { writeFileSync } from 'node:fs';
import { loadEnv } from 'vite';

const env = { ...loadEnv('production', process.cwd(), 'VITE_'), ...process.env };
const apiBase = env.VITE_API_BASE;
if (!apiBase) {
  console.error('VITE_API_BASE is not set; cannot write the Content Security Policy.');
  process.exit(1);
}
let apiOrigin;
let liveOrigin;
try {
  const url = new URL(apiBase);
  apiOrigin = url.origin;
  // Live updates (src/live.js) use a WebSocket to the same host. Older
  // browsers do not treat https: in connect-src as covering wss:.
  liveOrigin = `${url.protocol === 'http:' ? 'ws:' : 'wss:'}//${url.host}`;
} catch {
  console.error(`VITE_API_BASE is not a valid URL: ${apiBase}`);
  process.exit(1);
}

const csp = [
  "default-src 'self'",
  // Cloudflare Web Analytics loads its beacon from static.cloudflareinsights.com
  // and reports to /cdn-cgi/rum on this origin (or cloudflareinsights.com when
  // the beacon is added by hand). Cloudflare's bot checks call
  // /cdn-cgi/challenge-platform on this origin.
  // Turnstile (the teacher login's human check) loads its script and an
  // iframe from challenges.cloudflare.com.
  // 'wasm-unsafe-eval' lets the Java auto-formatter compile its parser
  // (WebAssembly served from this origin); it does not allow eval().
  "script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com",
  // CodeMirror injects its own <style> elements.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  `connect-src 'self' ${apiOrigin} ${liveOrigin} https://cloudflareinsights.com`,
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

const headers = `/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  Referrer-Policy: same-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
`;
writeFileSync(new URL('../dist/_headers', import.meta.url), headers);
console.log(`Wrote dist/_headers (API origin ${apiOrigin})`);
