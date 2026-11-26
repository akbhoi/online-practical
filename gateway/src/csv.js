import { normalizeRoll, ValidationError } from './identity.js';

export const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 128;
const MAX_NAME_LENGTH = 100;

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

function looksLikeHeader(cells) {
  const first = (cells[0] ?? '').trim().toLowerCase().replace(/[\s_.]/g, '');
  return ['roll', 'rollno', 'rollnumber', 'rollnum'].includes(first);
}

// Turns the teacher's CSV into validated student records. Columns are
// roll number, password, and an optional name. A header row is detected and
// skipped. Every problem in the file is reported at once, with line numbers,
// so the teacher can fix the file in one go; nothing is imported unless the
// whole file is valid.
export function parseStudentCsv(text, { maxStudents }) {
  const rows = parseCsv(text);
  if (rows.length === 0) throw new ValidationError('The CSV file is empty');

  const startIndex = looksLikeHeader(rows[0]) ? 1 : 0;
  const errors = [];
  const students = [];
  const seen = new Map();

  for (let index = startIndex; index < rows.length; index += 1) {
    const line = index + 1;
    const cells = rows[index].map((c) => c.trim());
    if (cells.length < 2 || cells.length > 3) {
      errors.push(`Line ${line}: expected "roll,password" or "roll,password,name", found ${cells.length} column(s)`);
      continue;
    }
    const [rawRoll, password, name = ''] = cells;
    let studentId;
    try {
      studentId = normalizeRoll(rawRoll);
    } catch (error) {
      errors.push(`Line ${line}: ${error.message} (got "${rawRoll}")`);
      continue;
    }
    if (seen.has(studentId)) {
      errors.push(`Line ${line}: roll number ${rawRoll} already appears on line ${seen.get(studentId)}`);
      continue;
    }
    seen.set(studentId, line);
    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      errors.push(`Line ${line}: password for ${rawRoll} must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`);
      continue;
    }
    if (name.length > MAX_NAME_LENGTH) {
      errors.push(`Line ${line}: name for ${rawRoll} is longer than ${MAX_NAME_LENGTH} characters`);
      continue;
    }
    students.push({ studentId, roll: rawRoll, password, name: name === '' ? null : name });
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
