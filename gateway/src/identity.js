// Roll numbers are the only user input that ends up inside MySQL identifiers
// (database and user names), so they are restricted to letters and digits.
// That keeps every generated name a plain identifier and rules out injection
// through a roll number entirely.

const ROLL_PATTERN = /^[A-Za-z0-9]{1,20}$/;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

export function normalizeRoll(roll) {
  if (typeof roll !== 'string') {
    throw new ValidationError('Roll number is required');
  }
  const trimmed = roll.trim();
  if (!ROLL_PATTERN.test(trimmed)) {
    throw new ValidationError('Roll number must be 1 to 20 letters or digits');
  }
  return trimmed.toLowerCase();
}

// A login name: the same rule as roll numbers, which were the login names
// before usernames existed (and still are for students imported then).
export function normalizeUsername(value) {
  if (typeof value !== 'string') {
    throw new ValidationError('Username is required');
  }
  const trimmed = value.trim();
  if (!ROLL_PATTERN.test(trimmed)) {
    throw new ValidationError('Username must be 1 to 20 letters or digits');
  }
  return { username: trimmed.toLowerCase(), display: trimmed };
}

export const MAX_NAME_LENGTH = 100;
// Letters of any script with their accents, then letters, spaces, dots,
// apostrophes and hyphens: "R. K. D'Souza", "Anu-Priya", "अनुराग".
const STUDENT_NAME_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u;
const CONTROL_CHARACTERS = /\p{Cc}/u;

// A student's full name. Spaces are tidied. Names a student types for
// themselves are held to stricter rules than names the teacher sets.
export function normalizeStudentName(value, { strict = false } = {}) {
  if (typeof value !== 'string') throw new ValidationError('Name is required');
  const name = value.trim().replace(/\s+/g, ' ');
  if (name === '') throw new ValidationError('Name is required');
  if (name.length > MAX_NAME_LENGTH) throw new ValidationError(`Name must be at most ${MAX_NAME_LENGTH} characters`);
  if (CONTROL_CHARACTERS.test(name)) throw new ValidationError('Name has characters that are not allowed');
  if (strict) {
    if (name.length < 2) throw new ValidationError('Type your full name');
    if (!STUDENT_NAME_PATTERN.test(name)) {
      throw new ValidationError('Use only letters, spaces, dots, apostrophes and hyphens in your name');
    }
  }
  return name;
}

export const MAX_CLASS_NAME_LENGTH = 50;

export function normalizeClassName(value) {
  if (typeof value !== 'string') throw new ValidationError('Class name is required');
  const name = value.trim().replace(/\s+/g, ' ');
  if (name === '') throw new ValidationError('Class name is required');
  if (name.length > MAX_CLASS_NAME_LENGTH) {
    throw new ValidationError(`Class name must be at most ${MAX_CLASS_NAME_LENGTH} characters`);
  }
  if (CONTROL_CHARACTERS.test(name)) throw new ValidationError('Class name has characters that are not allowed');
  return name;
}

export function databaseName(studentId) {
  return `s_${studentId}`;
}

export function mysqlUserName(studentId) {
  return `stu_${studentId}`;
}

// LIKE / GRANT pattern for the extra databases a student may create:
// s_<roll>_<anything>. Underscores are escaped so they match literally.
export function extraDatabasePattern(studentId) {
  return `s\\_${studentId}\\_%`;
}

export function mainDatabasePattern(studentId) {
  return `s\\_${studentId}`;
}

// Practical databases are made by the teacher and shared read-only with every
// student. They all start with prac_ so one wildcard grant covers the ones
// that exist now and any the teacher creates later.
export const PRACTICAL_PREFIX = 'prac_';
export const PRACTICAL_DATABASE_PATTERN = 'prac\\_%';

// MySQL account the gateway uses to run the teacher's SQL. It can only touch
// practical databases, never student or admin data.
export const TEACHER_MYSQL_USER = 'console_teacher';

// Worksheet questions where students change tables (CREATE, ALTER, INSERT,
// UPDATE, DELETE) are checked against copies of a practical database that
// the teacher's answer statements have been run on. Those copies are named
// s__ref_<hash>: the gateway can manage them (they match its s_% grant) but
// no student can see them, because a student's databases are s_<id> and
// s_<id>_..., and an id is never empty. The answer statements run as
// console_reference, which can only change these copies and read practicals.
export const REFERENCE_MYSQL_USER = 'console_reference';
export const REFERENCE_DATABASE_PREFIX = 's__ref_';
export const REFERENCE_DATABASE_PATTERN = 's\\_\\_ref\\_%';

// The database a student works in for questions that change tables: their
// own copy of the question's starting database for one practical. It is one
// of the student's extra databases (s_<id>_...), so their existing grant
// covers it and it counts towards their storage quota.
export function workspaceName(studentId, sessionId, chainId) {
  return `s_${studentId}_p${sessionId}_q${chainId}`;
}

// Database a request asks to run in (the console's database picker). Only a
// plain identifier is accepted; whether the account may use it is left to
// MySQL's own privilege check.
const DATABASE_PATTERN = /^[A-Za-z0-9_]{1,64}$/;

export function normalizeDatabaseChoice(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !DATABASE_PATTERN.test(value)) {
    throw new ValidationError('database must be 1 to 64 letters, digits or underscores');
  }
  return value.toLowerCase();
}
