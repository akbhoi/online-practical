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
