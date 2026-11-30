// Stateless sessions: the cookie carries a small JSON payload and an
// HMAC-SHA256 signature made with SESSION_SECRET. Verifying it costs one HMAC,
// which keeps every request far below the Workers Free plan's 10 ms CPU limit
// (password hashing, which is expensive by design, happens on the VM).

export type Role = 'student' | 'teacher';

export interface StudentSession {
  role: 'student';
  /** Permanent internal key; the username can change. */
  studentId: string;
  /** Username at login (named roll before usernames could change). */
  roll: string;
  name: string | null;
  database: string;
  /**
   * The student's credentials version at login. The gateway refuses the
   * session once the teacher changes their username or password. Absent in
   * sessions made before versions existed, which count as 0.
   */
  version?: number;
  exp: number;
}

export interface TeacherSession {
  role: 'teacher';
  exp: number;
}

export type Session = StudentSession | TeacherSession;

export const COOKIE_NAMES: Record<Role, string> = {
  student: '__Host-mysql-console-student',
  teacher: '__Host-mysql-console-teacher',
};

export const SESSION_SECONDS: Record<Role, number> = {
  student: 8 * 60 * 60,
  teacher: 4 * 60 * 60,
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const keyCache = new Map<string, Promise<CryptoKey>>();
export function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
      'verify',
    ]);
    keyCache.set(secret, key);
  }
  return key;
}

export async function createSessionToken(secret: string, session: Session): Promise<string> {
  const payload = base64url(encoder.encode(JSON.stringify(session)));
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(payload));
  return `${payload}.${base64url(new Uint8Array(signature))}`;
}

export async function readSessionToken(secret: string, token: string, role: Role): Promise<Session | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  let signatureBytes: Uint8Array;
  let payloadBytes: Uint8Array;
  try {
    signatureBytes = fromBase64url(signature);
    payloadBytes = fromBase64url(payload);
  } catch {
    return null;
  }
  // crypto.subtle.verify compares in constant time.
  const valid = await crypto.subtle.verify('HMAC', await hmacKey(secret), signatureBytes, encoder.encode(payload));
  if (!valid) return null;
  let session: Session;
  try {
    session = JSON.parse(decoder.decode(payloadBytes)) as Session;
  } catch {
    return null;
  }
  if (session.role !== role || typeof session.exp !== 'number' || session.exp * 1000 < Date.now()) return null;
  return session;
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

export function sessionCookie(role: Role, token: string): string {
  return `${COOKIE_NAMES[role]}=${token}; Path=/; Max-Age=${SESSION_SECONDS[role]}; HttpOnly; Secure; SameSite=Strict`;
}

export function clearedCookie(role: Role): string {
  return `${COOKIE_NAMES[role]}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}
