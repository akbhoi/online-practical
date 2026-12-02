import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);

// scrypt parameters: N=2^15, r=8, p=1 needs 32 MiB per hash, which is fine on
// an e2-small and makes offline guessing of leaked hashes expensive.
const N = 32768;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const MAX_MEM = 64 * 1024 * 1024;

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string');
  }
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH, { N, r: R, p: P, maxmem: MAX_MEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

function parseHash(stored) {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    throw new Error('Stored password hash has an unknown format');
  }
  const [, n, r, p, salt, key] = parts;
  return {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    salt: Buffer.from(salt, 'base64'),
    key: Buffer.from(key, 'base64'),
  };
}

export async function verifyPassword(password, stored) {
  if (typeof password !== 'string') return false;
  const parsed = parseHash(stored);
  const candidate = await scrypt(password, parsed.salt, parsed.key.length, {
    N: parsed.N,
    r: parsed.r,
    p: parsed.p,
    maxmem: MAX_MEM,
  });
  return candidate.length === parsed.key.length && timingSafeEqual(candidate, parsed.key);
}

// A real hash of a random password, used to spend the same time on unknown
// roll numbers as on known ones so the login endpoint does not reveal which
// roll numbers exist.
let dummyHashPromise;
export function dummyHash() {
  dummyHashPromise ??= hashPassword(randomBytes(16).toString('hex'));
  return dummyHashPromise;
}

// Each student's MySQL password is derived from a server-side key, so it is
// never stored anywhere and students never see it. Students log in to the
// console with their own password; the gateway then connects to MySQL as their
// dedicated MySQL user with this derived password.
export function studentMysqlPassword(key, studentId) {
  return createHmac('sha256', key).update(`mysql-user:${studentId}`).digest('base64url');
}

// Password of the MySQL account that runs the teacher's SQL, derived the same
// way. The label cannot collide with a student's ("mysql-user:<roll>").
export function teacherMysqlPassword(key) {
  return createHmac('sha256', key).update('mysql-teacher').digest('base64url');
}

// Password of the MySQL account that runs worksheet answer statements that
// change tables (DDL/DML), derived the same way with its own label.
export function referenceMysqlPassword(key) {
  return createHmac('sha256', key).update('mysql-reference').digest('base64url');
}
