import { hmacKey } from './session';

// Calls the query gateway on the VM through the Cloudflare Tunnel.
// Two independent locks protect the gateway hostname:
//  1. Cloudflare Access (service token in CF-Access-Client-Id/Secret), checked
//     at Cloudflare's edge before the request ever reaches the tunnel.
//  2. An HMAC signature over timestamp, method, path and body, checked by the
//     gateway itself (gateway/src/signing.js uses the same scheme).

export interface GatewayEnv {
  GATEWAY_URL: string;
  GATEWAY_SHARED_SECRET: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
}

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: string[],
    readonly retryAfter?: string,
  ) {
    super(message);
  }
}

const encoder = new TextEncoder();
const TIMEOUT_MS = 60000;

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function callGateway<T>(env: GatewayEnv, path: string, payload: unknown): Promise<T> {
  const body = JSON.stringify(payload);
  const timestamp = String(Date.now());
  const signature = hex(
    await crypto.subtle.sign(
      'HMAC',
      await hmacKey(env.GATEWAY_SHARED_SECRET),
      encoder.encode(`${timestamp}.POST.${path}.${body}`),
    ),
  );
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-gateway-timestamp': timestamp,
    'x-gateway-signature': signature,
  };
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers['cf-access-client-id'] = env.CF_ACCESS_CLIENT_ID;
    headers['cf-access-client-secret'] = env.CF_ACCESS_CLIENT_SECRET;
  }

  let response: Response;
  try {
    response = await fetch(`${env.GATEWAY_URL.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    console.error(`Gateway request to ${path} failed`, error);
    throw new GatewayError(503, 'Cannot reach the database server. It may be switched off; tell your teacher.');
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    // Cloudflare Access answers with a redirect or HTML page when the service
    // token is wrong; a stopped tunnel answers with a Cloudflare 530 page.
    console.error(`Gateway ${path} returned ${response.status} ${contentType}`);
    throw new GatewayError(
      502,
      response.status === 530
        ? 'The database server is offline right now. Tell your teacher.'
        : 'The database server rejected the connection. The console is misconfigured; tell your teacher.',
    );
  }
  const data = (await response.json()) as T & { error?: string; details?: string[] };
  if (!response.ok) {
    if (response.status >= 500) {
      console.error(`Gateway ${path} returned ${response.status}: ${data.error}`);
      throw new GatewayError(502, 'The database server had an internal error. Try again in a moment.');
    }
    throw new GatewayError(
      response.status,
      data.error ?? 'Request failed',
      data.details,
      response.headers.get('retry-after') ?? undefined,
    );
  }
  return data;
}

// True when the gateway's health route answers {"ok":true}. Used while the VM
// boots: it is RUNNING in GCP a while before MySQL, the gateway and the
// tunnel are up.
export async function gatewayHealthy(env: GatewayEnv): Promise<boolean> {
  const headers: Record<string, string> = {};
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers['cf-access-client-id'] = env.CF_ACCESS_CLIENT_ID;
    headers['cf-access-client-secret'] = env.CF_ACCESS_CLIENT_SECRET;
  }
  try {
    const response = await fetch(`${env.GATEWAY_URL.replace(/\/+$/, '')}/v1/health`, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || !(response.headers.get('content-type') ?? '').includes('application/json')) return false;
    const data = (await response.json()) as { ok?: unknown };
    return data.ok === true;
  } catch {
    return false;
  }
}
