import { createHash } from 'node:crypto';

// Checks questions where students change tables (CREATE TABLE, ALTER TABLE,
// INSERT, UPDATE, DELETE, DROP TABLE). Instead of comparing the rows a query
// returns, the gateway compares the tables in the student's workspace with
// the tables the teacher's answer statements produced.
//
// What counts, per table: its name; each column's name, type, whether it
// allows NULL, its default and AUTO_INCREMENT; the primary key, unique keys
// and foreign keys; and the rows, in any order. Column order does not count
// (ALTER TABLE ... AFTER is not on the syllabus and a CREATE TABLE in another
// column order is just as right), nor do plain indexes, CHECK constraints,
// engines, character sets, views or triggers.
//
// Only this summary of the teacher's tables is stored: names, the structure
// and a hash of the rows, never the rows themselves.

export const MAX_CHECK_TABLES = 50;

function canonicalRow(row) {
  return JSON.stringify(row.map((value) => (value === null || value === undefined ? null : String(value))));
}

// rows: every row of the table with columns in name order.
export function rowsDigest(rows) {
  const hash = createHash('sha256');
  for (const line of rows.map(canonicalRow).sort()) hash.update(line).update('\n');
  return hash.digest('hex');
}

function sameList(a, b) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function sameSet(a, b) {
  return sameList([...a].sort(), [...b].sort());
}

// Returns the first difference in one table's structure, or null.
function structureDifference(name, expected, actual) {
  const expectedColumns = Object.keys(expected.columns).sort();
  const actualColumns = Object.keys(actual.columns).sort();
  const missing = expectedColumns.filter((c) => !actualColumns.includes(c));
  if (missing.length > 0) return `Table ${name}: column ${missing[0]} is missing`;
  const extra = actualColumns.filter((c) => !expectedColumns.includes(c));
  if (extra.length > 0) return `Table ${name}: column ${extra[0]} should not be there`;
  for (const column of expectedColumns) {
    const want = expected.columns[column];
    const got = actual.columns[column];
    if (want.type !== got.type) {
      return `Table ${name}: column ${column} has the wrong data type (${got.type})`;
    }
    if (want.nullable !== got.nullable) {
      return want.nullable
        ? `Table ${name}: column ${column} should allow NULL`
        : `Table ${name}: column ${column} should not allow NULL (NOT NULL)`;
    }
    if (want.default !== got.default) return `Table ${name}: column ${column} has the wrong DEFAULT value`;
    if (want.autoIncrement !== got.autoIncrement) {
      return want.autoIncrement
        ? `Table ${name}: column ${column} should be AUTO_INCREMENT`
        : `Table ${name}: column ${column} should not be AUTO_INCREMENT`;
    }
  }
  if (!sameList(expected.primaryKey, actual.primaryKey)) {
    if (expected.primaryKey.length === 0) return `Table ${name} should not have a primary key`;
    if (actual.primaryKey.length === 0) return `Table ${name} has no primary key`;
    return `Table ${name}: the primary key is on the wrong column(s)`;
  }
  if (!sameSet(expected.unique, actual.unique)) return `Table ${name}: the UNIQUE constraints are not right`;
  if (!sameSet(expected.foreignKeys, actual.foreignKeys)) return `Table ${name}: the FOREIGN KEY constraints are not right`;
  return null;
}

function rowDifference(name, expected, actual) {
  if (expected.tooLarge || actual.tooLarge) return `Table ${name} has too many rows to check`;
  if (expected.rowCount !== actual.rowCount) {
    return `Table ${name}: ${actual.rowCount} row(s) instead of ${expected.rowCount}`;
  }
  if (expected.rowsHash !== actual.rowsHash) return `Table ${name}: right number of rows but different values`;
  return null;
}

// expected, actual: { tables: { <name>: TableSummary } } as made by
// SandboxManager.describe. Returns { correct, reason } where reason names the
// first difference in words a student understands.
export function compareStates(expected, actual) {
  const expectedNames = Object.keys(expected.tables).sort();
  const actualNames = Object.keys(actual.tables).sort();
  const missing = expectedNames.filter((n) => !actualNames.includes(n));
  if (missing.length > 0) return { correct: false, reason: `Table ${missing[0]} does not exist` };
  const extra = actualNames.filter((n) => !expectedNames.includes(n));
  if (extra.length > 0) return { correct: false, reason: `Table ${extra[0]} should not be there` };
  for (const name of expectedNames) {
    const reason = structureDifference(name, expected.tables[name], actual.tables[name]);
    if (reason) return { correct: false, reason };
  }
  for (const name of expectedNames) {
    const reason = rowDifference(name, expected.tables[name], actual.tables[name]);
    if (reason) return { correct: false, reason };
  }
  return { correct: true, reason: null };
}
