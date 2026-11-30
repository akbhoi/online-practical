import { normalizeClassName, normalizeStudentName, normalizeUsername, ValidationError } from './identity.js';

export const MIN_PASSWORD_LENGTH = 6;
export const MAX_PASSWORD_LENGTH = 128;

// Minimal RFC 4180 parser: comma separated, fields may be wrapped in double
// quotes, and "" inside quotes is a literal quote. Handles \n and \r\n.
export function parseCsv(text) {
  if (typeof text !== 'string') throw new ValidationError('CSV content must be text');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const source = text.replace(/^﻿/, '');

  while (i < source.length) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
    } else {
      field += ch;
    }
    i += 1;
  }
  if (inQuotes) throw new ValidationError('The CSV has a quote (") that is never closed');
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

const HEADER_ALIASES = {
  username: ['username', 'user', 'login', 'loginid', 'userid', 'roll', 'rollno', 'rollnumber', 'rollnum'],
  password: ['password', 'pass', 'pwd'],
  name: ['name', 'studentname', 'fullname'],
  class: ['class', 'classname', 'section', 'classsection'],
};

function headerKey(cell) {
  const key = (cell ?? '').trim().toLowerCase().replace(/[\s_.-]/g, '');
  return Object.keys(HEADER_ALIASES).find((field) => HEADER_ALIASES[field].includes(key)) ?? null;
}

// A header names the username (or roll number) column, and its first cell
// is a known column name, so a data row is never taken for one.
function looksLikeHeader(cells) {
  const keys = cells.map(headerKey);
  return keys[0] !== null && keys.includes('username');
}

const POSITIONAL_COLUMNS = ['username', 'password', 'name', 'class'];

// Which column holds which field. With a header row the columns can be in any
// order; without one they are username (or roll number), password, name, class.
function columnMap(rows) {
  if (!looksLikeHeader(rows[0])) return { columns: POSITIONAL_COLUMNS, startIndex: 0 };
  const columns = rows[0].map(headerKey);
  const errors = [];
  for (const field of new Set(columns.filter(Boolean))) {
    if (columns.filter((c) => c === field).length > 1) errors.push(`Line 1: the header has more than one ${field} column`);
  }
  if (!columns.includes('password')) errors.push('Line 1: the header has no password column');
  columns.forEach((field, index) => {
    if (field === null && rows[0][index].trim() !== '') {
      errors.push(`Line 1: unknown column "${rows[0][index].trim()}" (use username, password, name, class)`);
    }
  });
  if (errors.length > 0) {
    const error = new ValidationError('The CSV header has problems; nothing was imported');
    error.details = errors;
    throw error;
  }
  return { columns, startIndex: 1 };
}

// Turns the teacher's CSV into validated student records: username (or roll
// number), password, and optional name and class. A header row is detected
// and its column names decide the order. A blank password keeps an existing
// student's password (whether the student exists is only known later, so
// importStudents rejects a blank password for a new one). Every problem in
// the file is reported at once, with line numbers, so the teacher can fix the
// file in one go; nothing is imported unless the whole file is valid.
export function parseStudentCsv(text, { maxStudents }) {
  const rows = parseCsv(text);
  if (rows.length === 0) throw new ValidationError('The CSV file is empty');

  const { columns, startIndex } = columnMap(rows);
  const positional = startIndex === 0;
  const errors = [];
  const students = [];
  const seen = new Map();

  for (let index = startIndex; index < rows.length; index += 1) {
    const line = index + 1;
    const cells = rows[index].map((c) => c.trim());
    if (positional && (cells.length < 2 || cells.length > 4)) {
      errors.push(`Line ${line}: expected "username,password", optionally followed by name and class; found ${cells.length} column(s)`);
      continue;
    }
    if (!positional && cells.length > columns.length && cells.slice(columns.length).some((c) => c !== '')) {
      errors.push(`Line ${line}: has more columns than the header`);
      continue;
    }
    const value = (field) => {
      const at = columns.indexOf(field);
      return at === -1 ? '' : (cells[at] ?? '');
    };
    const rawUsername = value('username');
    const password = value('password');
    let login;
    try {
      login = normalizeUsername(rawUsername);
    } catch (error) {
      errors.push(`Line ${line}: ${error.message} (got "${rawUsername}")`);
      continue;
    }
    if (seen.has(login.username)) {
      errors.push(`Line ${line}: username ${rawUsername} already appears on line ${seen.get(login.username)}`);
      continue;
    }
    seen.set(login.username, line);
    if (password !== '' && (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH)) {
      errors.push(`Line ${line}: password for ${rawUsername} must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`);
      continue;
    }
    let name = null;
    let className = null;
    try {
      if (value('name') !== '') name = normalizeStudentName(value('name'));
      if (value('class') !== '') className = normalizeClassName(value('class'));
    } catch (error) {
      errors.push(`Line ${line}: ${error.message} (for ${rawUsername})`);
      continue;
    }
    students.push({
      line,
      username: login.username,
      display: login.display,
      password: password === '' ? null : password,
      name,
      className,
    });
  }

  if (students.length === 0 && errors.length === 0) {
    throw new ValidationError('The CSV has a header row but no students');
  }
  if (students.length + errors.length > maxStudents) {
    errors.push(`The file has more than ${maxStudents} students, which is the configured maximum`);
  }
  if (errors.length > 0) {
    const error = new ValidationError('The CSV file has problems; nothing was imported');
    error.details = errors;
    throw error;
  }
  return students;
}
