// Thin wrapper around fetch for the console API (the Cloudflare Worker).
// Session cookies are HttpOnly, so the browser sends them and scripts never
// see them.

export const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '');

if (!API_BASE) {
  throw new Error('VITE_API_BASE is not set; the console cannot find its API.');
}

export class ApiError extends Error {
  constructor(status, message, details, code) {
    super(message);
    this.status = status;
    this.details = details;
    // Machine-readable reason, e.g. 'lab_off' when the VM is switched off.
    this.code = code;
  }
}

export async function api(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      credentials: 'include',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'No connection to the console server. Check your internet connection and try again.');
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new ApiError(response.status, `The console server sent an unexpected response (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    throw new ApiError(response.status, data.error ?? `Request failed (HTTP ${response.status})`, data.details, data.code);
  }
  return data;
}
