// Turns the GCP VM that runs MySQL and the query gateway on and off.
//
// The Worker is always on, so it can start the VM when the gateway behind it
// is down. It calls the Compute Engine API as a dedicated service account
// whose custom role allows only get, start and stop, granted on this one
// instance (docs/SETUP.md, "Power control"). The key is a Worker secret.

export interface PowerEnv {
  /** The service account's JSON key file, pasted whole. */
  GCP_SERVICE_ACCOUNT_KEY?: string;
  /** Optional; defaults to the project_id in the key. */
  GCP_PROJECT_ID?: string;
  GCP_ZONE?: string;
  GCP_INSTANCE?: string;
}

/** What the console shows: the VM's GCP status folded into a few states. */
export type PowerState = 'off' | 'starting' | 'ready' | 'stopping' | 'unknown';

export class PowerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface ServiceAccountKey {
  project_id: string | undefined;
  client_email: string;
  private_key: string;
  token_uri: string;
}

const COMPUTE_SCOPE = 'https://www.googleapis.com/auth/compute';
const TIMEOUT_MS = 15000;
const STATUS_CACHE_MS = 10000;
const encoder = new TextEncoder();

// Per-isolate caches. Isolates are short-lived and not shared, so these only
// cut repeated calls; nothing depends on them for correctness.
let cachedToken: { key: string; token: string; expiresAt: number } | null = null;
let cachedStatus: { status: string; at: number } | null = null;
let cachedSigningKey: { pem: string; key: Promise<CryptoKey> } | null = null;

export function powerConfigured(env: PowerEnv): boolean {
  return Boolean(env.GCP_SERVICE_ACCOUNT_KEY && env.GCP_ZONE && env.GCP_INSTANCE);
}

function parseKey(env: PowerEnv): ServiceAccountKey {
  let parsed: Partial<ServiceAccountKey>;
  try {
    parsed = JSON.parse(env.GCP_SERVICE_ACCOUNT_KEY ?? '') as Partial<ServiceAccountKey>;
  } catch {
    console.error('GCP_SERVICE_ACCOUNT_KEY is not valid JSON');
    throw new PowerError(500, 'Power control is misconfigured (the service account key is not valid JSON).');
  }
  if (typeof parsed.client_email !== 'string' || typeof parsed.private_key !== 'string') {
    console.error('GCP_SERVICE_ACCOUNT_KEY lacks client_email or private_key');
    throw new PowerError(500, 'Power control is misconfigured (the service account key is incomplete).');
  }
  return {
    project_id: typeof parsed.project_id === 'string' ? parsed.project_id : undefined,
    client_email: parsed.client_email,
    private_key: parsed.private_key,
    token_uri: typeof parsed.token_uri === 'string' ? parsed.token_uri : 'https://oauth2.googleapis.com/token',
  };
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function signingKey(pem: string): Promise<CryptoKey> {
  if (cachedSigningKey?.pem === pem) return cachedSigningKey.key;
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  let der: Uint8Array;
  try {
    der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  } catch {
    throw new PowerError(500, 'Power control is misconfigured (the private key cannot be read).');
  }
  const key = crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  cachedSigningKey = { pem, key };
  key.catch(() => {
    if (cachedSigningKey?.key === key) cachedSigningKey = null;
  });
  return key;
}

async function accessToken(env: PowerEnv): Promise<string> {
  const key = parseKey(env);
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.key === key.client_email && cachedToken.expiresAt > now + 60) {
    return cachedToken.token;
  }
  const header = base64url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = base64url(
    encoder.encode(
      JSON.stringify({ iss: key.client_email, scope: COMPUTE_SCOPE, aud: key.token_uri, iat: now, exp: now + 3600 }),
    ),
  );
  let signature: ArrayBuffer;
  try {
    signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      await signingKey(key.private_key),
      encoder.encode(`${header}.${claims}`),
    );
  } catch (error) {
    if (error instanceof PowerError) throw error;
    console.error('Signing the GCP token request failed', error);
    throw new PowerError(500, 'Power control is misconfigured (the private key cannot be used).');
  }
  const assertion = `${header}.${claims}.${base64url(new Uint8Array(signature))}`;

  let response: Response;
  try {
    response = await fetch(key.token_uri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    console.error('GCP token request failed', error);
    throw new PowerError(503, 'Cannot reach Google Cloud right now. Try again in a minute.');
  }
  const data = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!response.ok || typeof data.access_token !== 'string') {
    console.error(`GCP token request returned ${response.status}: ${data.error} ${data.error_description}`);
    throw new PowerError(502, 'Google Cloud refused the power control key. Check the GCP_SERVICE_ACCOUNT_KEY secret.');
  }
  cachedToken = { key: key.client_email, token: data.access_token, expiresAt: now + (data.expires_in ?? 3600) };
  return data.access_token;
}

function instanceUrl(env: PowerEnv): string {
  const project = env.GCP_PROJECT_ID || parseKey(env).project_id;
  if (!project) throw new PowerError(500, 'Power control is misconfigured (set GCP_PROJECT_ID).');
  const part = (value: string | undefined) => encodeURIComponent(value ?? '');
  return (
    `https://compute.googleapis.com/compute/v1/projects/${part(project)}` +
    `/zones/${part(env.GCP_ZONE)}/instances/${part(env.GCP_INSTANCE)}`
  );
}

async function compute(env: PowerEnv, method: 'GET' | 'POST', suffix = ''): Promise<Record<string, unknown>> {
  if (!powerConfigured(env)) throw new PowerError(501, 'Power control is not set up for this console.');
  const token = await accessToken(env);
  let response: Response;
  try {
    response = await fetch(`${instanceUrl(env)}${suffix}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    console.error(`Compute API ${method} ${suffix || '(get)'} failed`, error);
    throw new PowerError(503, 'Cannot reach Google Cloud right now. Try again in a minute.');
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown> & {
    error?: { message?: string };
  };
  if (!response.ok) {
    console.error(`Compute API ${method} ${suffix || '(get)'} returned ${response.status}: ${data.error?.message}`);
    if (response.status === 401 || response.status === 403) {
      throw new PowerError(502, 'Google Cloud refused the request. Check the power service account\'s role (docs/SETUP.md).');
    }
    if (response.status === 404) {
      throw new PowerError(502, 'Google Cloud cannot find the VM. Check GCP_PROJECT_ID, GCP_ZONE and GCP_INSTANCE.');
    }
    throw new PowerError(502, 'Google Cloud could not change the VM right now. Try again in a minute.');
  }
  return data;
}

/** The VM's Compute Engine status, e.g. RUNNING or TERMINATED (stopped). */
export async function vmStatus(env: PowerEnv, { fresh = false } = {}): Promise<string> {
  if (!fresh && cachedStatus && Date.now() - cachedStatus.at < STATUS_CACHE_MS) return cachedStatus.status;
  const data = await compute(env, 'GET');
  const status = typeof data.status === 'string' ? data.status : 'UNKNOWN';
  cachedStatus = { status, at: Date.now() };
  return status;
}

/** Folds a GCP status into a console state, given whether the gateway answers. */
export function powerState(status: string, gatewayHealthy: boolean): PowerState {
  switch (status) {
    case 'TERMINATED':
    case 'STOPPED':
    case 'SUSPENDED':
      return 'off';
    case 'PROVISIONING':
    case 'STAGING':
      return 'starting';
    case 'RUNNING':
      return gatewayHealthy ? 'ready' : 'starting';
    case 'STOPPING':
    case 'SUSPENDING':
      return 'stopping';
    default:
      return 'unknown';
  }
}

export async function startVm(env: PowerEnv): Promise<void> {
  cachedStatus = null;
  await compute(env, 'POST', '/start');
}

export async function stopVm(env: PowerEnv): Promise<void> {
  cachedStatus = null;
  await compute(env, 'POST', '/stop');
}
