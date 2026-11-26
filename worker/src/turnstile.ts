// Cloudflare Turnstile check for the teacher login form. The page gets a
// one-time token from the widget; the Worker confirms it with Cloudflare
// before it looks at the password, so scripted password guessing needs a
// fresh human-verified token for every attempt.

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
// Cloudflare's documented always-pass test secret, for local development. Its
// answers carry no real action or hostname, so those checks are skipped.
const TEST_SECRET = '1x0000000000000000000000000000000AA';
/** Must match the action the teacher page passes to turnstile.render(). */
export const TEACHER_LOGIN_ACTION = 'teacher-login';

export interface TurnstileEnv {
  /** Secret key of the Turnstile widget (wrangler secret). */
  TURNSTILE_SECRET_KEY?: string;
}

export type TurnstileResult = { ok: true } | { ok: false; reason: 'missing' | 'rejected' | 'unavailable' };

interface SiteverifyResponse {
  success?: boolean;
  action?: string;
  hostname?: string;
  'error-codes'?: string[];
}

export async function verifyTurnstile(
  env: TurnstileEnv,
  token: unknown,
  { ip, expectedHostname }: { ip: string; expectedHostname: string },
): Promise<TurnstileResult> {
  if (typeof token !== 'string' || token === '' || token.length > 2048) return { ok: false, reason: 'missing' };
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY ?? '', response: token });
  if (ip) form.set('remoteip', ip);
  let data: SiteverifyResponse;
  try {
    const response = await fetch(SITEVERIFY_URL, { method: 'POST', body: form, signal: AbortSignal.timeout(10000) });
    if (!response.ok) {
      console.error(`Turnstile siteverify returned HTTP ${response.status}`);
      return { ok: false, reason: 'unavailable' };
    }
    data = (await response.json()) as SiteverifyResponse;
  } catch (error) {
    console.error('Turnstile siteverify failed', error);
    return { ok: false, reason: 'unavailable' };
  }
  if (data.success !== true) {
    console.warn(`Turnstile rejected a teacher login token: ${(data['error-codes'] ?? []).join(', ')}`);
    return { ok: false, reason: 'rejected' };
  }
  if (env.TURNSTILE_SECRET_KEY !== TEST_SECRET && (data.action !== TEACHER_LOGIN_ACTION || data.hostname !== expectedHostname)) {
    console.warn(`Turnstile token for action ${data.action} on ${data.hostname} used for teacher login`);
    return { ok: false, reason: 'rejected' };
  }
  return { ok: true };
}
