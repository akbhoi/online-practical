import { createHash } from 'node:crypto';

// Compares a student's query result with the teacher's reference result.
// Any query that produces the same rows counts as correct, so a student does
// not have to write the teacher's exact SQL. Column names are ignored
// (students alias differently); the number of columns, the number of rows and
// every value must match. Row order matters only when the question says so
// (for example "in descending order of salary").
//
// Only a short summary of the reference result is stored: its shape and two
// hashes (rows in order, rows sorted). That keeps the admin database small
// and makes checking 40 submissions cheap.

export const MAX_CHECK_ROWS = 2000;

function canonicalRow(row) {
  // JSON keeps NULL distinct from the text 'NULL' and is unambiguous.
  return JSON.stringify(row.map((value) => (value === null || value === undefined ? null : String(value))));
}

function digest(lines) {
  const hash = createHash('sha256');
  for (const line of lines) hash.update(line).update('\n');
  return hash.digest('hex');
}

// result: { columns: string[], rows: (string|null)[][] } with every row read.
export function summarizeResult({ columns, rows }) {
  if (!Array.isArray(columns) || !Array.isArray(rows)) throw new TypeError('A result needs columns and rows');
  const lines = rows.map(canonicalRow);
  return {
    columnCount: columns.length,
    rowCount: rows.length,
    orderedHash: digest(lines),
    unorderedHash: digest([...lines].sort()),
  };
}

// Returns { correct, reason } where reason explains a mismatch to the teacher.
export function compareSummaries(reference, answer, { orderMatters }) {
  if (answer.columnCount !== reference.columnCount) {
    return {
      correct: false,
      reason: `${answer.columnCount} column(s) instead of ${reference.columnCount}`,
    };
  }
  if (answer.rowCount !== reference.rowCount) {
    return { correct: false, reason: `${answer.rowCount} row(s) instead of ${reference.rowCount}` };
  }
  if (answer.unorderedHash !== reference.unorderedHash) {
    return { correct: false, reason: 'Same number of rows but different values' };
  }
  if (orderMatters && answer.orderedHash !== reference.orderedHash) {
    return { correct: false, reason: 'Right rows in the wrong order' };
  }
  return { correct: true, reason: null };
}
