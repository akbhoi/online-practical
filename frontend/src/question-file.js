// Reads a file of worksheet questions (Excel .xlsx, .csv, .tsv / .txt or
// .json) into rows, and checks every row the same way the gateway will when
// the worksheet is saved, so the teacher sees all problems before importing.
// The gateway still checks everything again, and runs each answer query.
//
// Columns (header row required, any order, case and spaces ignored):
//   question       Question shown to students            required
//   database       prac_* database the answer runs in    blank = default
//   answer_sql     The teacher's answer query            required
//   order_matters  yes / no (blank = no)                 optional
//   type           select (blank) or change              optional
//
// A "change" question asks students to create, alter or fill tables; its
// answer_sql is the statements that make the change, and its database is
// the practical database students start from ("empty" for none).

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_PROMPT = 1000;
export const MAX_REFERENCE_SQL = 20000;
export const MAX_QUESTIONS = 50;
export const QUESTIONS_SHEET = 'Questions';
const PRACTICAL_DB_PATTERN = /^prac_[a-z0-9_]{1,59}$/;

export class QuestionFileError extends Error {}

export const COLUMNS = [
  { key: 'prompt', header: 'question', aliases: ['question', 'questiontext', 'prompt', 'q'] },
  { key: 'database', header: 'database', aliases: ['database', 'db', 'practicaldb', 'practicaldatabase', 'databasename'] },
  {
    key: 'referenceSql',
    header: 'answer_sql',
    aliases: ['answersql', 'answer', 'answerquery', 'referencesql', 'expectedsql', 'solution', 'solutionsql', 'sql', 'query'],
  },
  { key: 'orderMatters', header: 'order_matters', aliases: ['ordermatters', 'order', 'ordered', 'roworder', 'rowordermatters'] },
  { key: 'kind', header: 'type', aliases: ['type', 'kind', 'questiontype', 'answertype'] },
];

const SELECT_WORDS = new Set(['', 'select', 'query', 'selectquery', 'dql']);
const CHANGE_WORDS = new Set(['change', 'changes', 'changetables', 'ddl', 'dml', 'ddldml', 'modify', 'update']);
const EMPTY_DATABASE_WORDS = new Set(['empty', 'none', 'emptydatabase', 'blankdatabase']);

// Columns that only number the rows; skipped without a warning.
const NUMBER_COLUMNS = new Set(['', '#', 'no', 'sno', 'srno', 'slno', 'number', 'qno', 'questionno', 'questionnumber']);

const YES = new Set(['yes', 'y', 'true', '1', 'ordered', 'ordermatters']);
const NO = new Set(['', 'no', 'n', 'false', '0']);

function headerKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9#]/g, '');
}

// --------------------------------------------------------------- text

// Excel saves "CSV UTF-8" with a byte order mark, plain "CSV" in the
// Windows code page, and "Unicode Text" as UTF-16 with tabs.
export function decodeText(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '');
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

// The delimiter used on the first line outside quotes: tab, semicolon (Excel
// in locales with a decimal comma) or comma.
export function detectDelimiter(text) {
  const counts = { '\t': 0, ';': 0, ',': 0 };
  let inQuotes = false;
  for (const ch of text) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === '\n' || ch === '\r')) break;
    else if (!inQuotes && ch in counts) counts[ch] += 1;
  }
  if (counts['\t'] > 0 && counts['\t'] >= counts[','] && counts['\t'] >= counts[';']) return '\t';
  if (counts[';'] > counts[',']) return ';';
  return ',';
}

// RFC 4180: fields may be wrapped in double quotes, "" inside quotes is a
// quote, and quoted fields may hold the delimiter and line breaks. Returns
// rows as { line, cells } where line is the line the row starts on.
export function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let rowLine = 1;
  let quoteLine = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line += 1;
        if (ch === '\r') {
          line += 1;
          if (text[i + 1] === '\n') {
            field += '\n';
            i += 1;
            continue;
          }
        }
        field += ch === '\r' ? '\n' : ch;
      }
      continue;
    }
    if (ch === '"' && field.trim() === '') {
      inQuotes = true;
      quoteLine = line;
      field = '';
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      rows.push({ line: rowLine, cells: row });
      row = [];
      field = '';
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      line += 1;
      rowLine = line;
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new QuestionFileError(`Line ${quoteLine} has a quote (") that is never closed`);
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push({ line: rowLine, cells: row });
  }
  return rows;
}

// A JSON file: an array of question objects, or { title, questions: [...] }.
// Keys are matched like spreadsheet headers, so "answer_sql",
// "referenceSql" and "answer" all work. Returns { title, rows }.
export function parseJsonQuestions(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new QuestionFileError(`The JSON file is not valid: ${error.message}`);
  }
  let title = null;
  let list = data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (typeof data.title === 'string') title = data.title;
    list = data.questions;
  }
  if (!Array.isArray(list)) throw new QuestionFileError('The JSON file must be a list of questions, or { "title": ..., "questions": [...] }');
  // Keys are matched to columns per object, so a list that says "question"
  // in some items and "prompt" in others still lines up.
  const canonical = (key) => COLUMNS.find((c) => c.aliases.includes(headerKey(key)))?.header ?? key;
  const objects = list.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const out = {};
    for (const [key, value] of Object.entries(item)) {
      const name = canonical(key);
      if (out[name] === undefined || out[name] === null || out[name] === '') out[name] = value;
    }
    return out;
  });
  const keys = [];
  for (const item of objects) {
    if (item) for (const key of Object.keys(item)) if (!keys.includes(key)) keys.push(key);
  }
  const rows = [{ line: 0, cells: keys }];
  objects.forEach((item, index) => {
    rows.push({
      line: index + 1,
      cells: keys.map((key) => {
        const value = item ? item[key] : undefined;
        if (value === undefined || value === null) return '';
        return typeof value === 'object' ? JSON.stringify(value) : String(value);
      }),
      invalid: item ? null : 'is not an object with question fields',
    });
  });
  return { title, rows };
}

// ------------------------------------------------------------ checking

// Finds the header row (the first non-empty row) and maps its cells to
// columns. Throws when a required column is missing.
export function mapHeader(rows) {
  const index = rows.findIndex((r) => r.cells.some((c) => String(c).trim() !== ''));
  if (index === -1) throw new QuestionFileError('The file is empty');
  const header = rows[index];
  const columns = {};
  const ignored = [];
  header.cells.forEach((cell, position) => {
    const key = headerKey(cell);
    const column = COLUMNS.find((c) => c.aliases.includes(key));
    if (column && columns[column.key] === undefined) columns[column.key] = position;
    else if (column) ignored.push(`"${String(cell).trim()}" (a second ${column.header} column)`);
    else if (!NUMBER_COLUMNS.has(key)) ignored.push(`"${String(cell).trim()}"`);
  });
  const missing = ['prompt', 'referenceSql'].filter((key) => columns[key] === undefined);
  if (missing.length > 0) {
    const names = missing.map((key) => COLUMNS.find((c) => c.key === key).header).join(' and ');
    throw new QuestionFileError(
      `The first row must name the columns. Could not find ${names} (found: ${header.cells.map((c) => String(c).trim()).filter(Boolean).join(', ') || 'nothing'}). Download the template to see the format.`,
    );
  }
  return { headerIndex: index, columns, ignored };
}

function parseKind(value) {
  const key = headerKey(value);
  if (SELECT_WORDS.has(key)) return 'select';
  if (CHANGE_WORDS.has(key)) return 'change';
  return null;
}

function parseOrder(value) {
  const key = headerKey(value);
  if (YES.has(key)) return true;
  if (NO.has(key)) return false;
  return null;
}

// Checks every data row. Returns
//   { questions: [{ line, kind, prompt, database, usedDefault, referenceSql, orderMatters, errors, duplicateOf }], warnings }
// database is null for a change question that starts from an empty database.
// A row is imported only when its errors list is empty.
export function checkRows(rows, { practicalNames, defaultDatabase }) {
  const { headerIndex, columns, ignored } = mapHeader(rows);
  const known = new Set(practicalNames);
  const warnings = ignored.length ? [`These columns are not used and were skipped: ${ignored.join(', ')}`] : [];
  if (columns.database === undefined) {
    warnings.push(
      defaultDatabase
        ? `The file has no database column; every question uses ${defaultDatabase}.`
        : 'The file has no database column, and there is no practical database to use.',
    );
  }
  const seenPrompts = new Map();
  const questions = [];
  for (const row of rows.slice(headerIndex + 1)) {
    const cell = (key) => (columns[key] === undefined ? '' : String(row.cells[columns[key]] ?? '').trim());
    if (!row.invalid && row.cells.every((c) => String(c).trim() === '')) continue;
    const errors = [];
    if (row.invalid) errors.push(row.invalid);

    const prompt = cell('prompt').replace(/\r\n?/g, '\n');
    if (prompt === '') errors.push('the question is empty');
    else if (prompt.length > MAX_PROMPT) errors.push(`the question is ${prompt.length} characters; at most ${MAX_PROMPT} are allowed`);

    const rawKind = cell('kind');
    let kind = parseKind(rawKind);
    if (kind === null) {
      errors.push(`type must be select or change, not "${rawKind}"`);
      kind = 'select';
    }

    const referenceSql = cell('referenceSql').replace(/\r\n?/g, '\n');
    if (referenceSql === '') errors.push('the answer query is empty');
    else if (referenceSql.length > MAX_REFERENCE_SQL) errors.push(`the answer query is longer than ${MAX_REFERENCE_SQL} characters`);

    let database = cell('database').toLowerCase();
    const usedDefault = database === '';
    if (usedDefault) database = defaultDatabase ?? '';
    if (kind === 'change' && EMPTY_DATABASE_WORDS.has(headerKey(database))) {
      database = null;
    } else if (kind === 'select' && EMPTY_DATABASE_WORDS.has(headerKey(database))) {
      errors.push('a select question needs a practical database to run in');
    } else if (database === '') {
      errors.push('no database: create a practical database first');
    } else if (!PRACTICAL_DB_PATTERN.test(database)) {
      errors.push(`"${database}" is not a practical database name (it must start with prac_)`);
    } else if (!known.has(database)) {
      errors.push(`the practical database ${database} does not exist`);
    }

    const rawOrder = cell('orderMatters');
    let orderMatters = parseOrder(rawOrder);
    if (orderMatters === null) {
      errors.push(`order_matters must be yes or no, not "${rawOrder}"`);
      orderMatters = false;
    }
    if (kind === 'change') orderMatters = false;

    const promptKey = prompt.toLowerCase().replace(/\s+/g, ' ');
    const duplicateOf = prompt === '' ? undefined : seenPrompts.get(promptKey);
    if (prompt !== '' && duplicateOf === undefined) seenPrompts.set(promptKey, row.line);

    questions.push({ line: row.line, kind, prompt, database, usedDefault, referenceSql, orderMatters, errors, duplicateOf });
  }
  if (questions.length === 0) throw new QuestionFileError('The file has a header row but no questions under it');
  return { questions, warnings };
}

// ----------------------------------------------------------- the file

function extension(name) {
  const match = /\.([a-z0-9]+)$/i.exec(name ?? '');
  return match ? match[1].toLowerCase() : '';
}

export const ACCEPTED_EXTENSIONS = ['xlsx', 'csv', 'tsv', 'txt', 'json'];

// Reads a File into { title, rows, lineLabel, sheet? } without checking the
// rows. lineLabel says what the row numbers count (spreadsheet rows, text
// lines or JSON list items).
export async function readQuestionFile(file) {
  const ext = extension(file.name);
  if (ext === 'xls' || ext === 'ods' || ext === 'numbers') {
    throw new QuestionFileError(`.${ext} files cannot be read. Save the file as "Excel Workbook (.xlsx)" or CSV and choose it again.`);
  }
  if (!ACCEPTED_EXTENSIONS.includes(ext)) {
    throw new QuestionFileError(`Choose an .xlsx, .csv, .tsv or .json file (this one is ${ext ? `.${ext}` : 'without an extension'}).`);
  }
  if (file.size === 0) throw new QuestionFileError('The file is empty');
  if (file.size > MAX_FILE_BYTES) throw new QuestionFileError(`The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const title = file.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();

  if (ext === 'xlsx') {
    const { readXlsx, XlsxError } = await import('./xlsx.js');
    try {
      const { sheet, rows } = readXlsx(bytes, { preferredName: QUESTIONS_SHEET });
      return { title, rows, sheet, lineLabel: 'Row' };
    } catch (error) {
      if (error instanceof XlsxError) throw new QuestionFileError(error.message);
      throw error;
    }
  }
  const text = decodeText(bytes);
  if (ext === 'json') {
    const parsed = parseJsonQuestions(text);
    return { title: parsed.title?.trim() || title, rows: parsed.rows, lineLabel: 'Item' };
  }
  const delimiter = ext === 'tsv' ? '\t' : detectDelimiter(text);
  return { title, rows: parseDelimited(text, delimiter), lineLabel: 'Line' };
}

// ----------------------------------------------------------- template

export function templateExamples(database) {
  return [
    ['Display all the details of every student.', database, 'SELECT * FROM STUDENT;', 'no', 'select'],
    ['Display the names of employees who earn more than 50000, highest salary first.', database, 'SELECT ENAME FROM EMP WHERE SAL > 50000 ORDER BY SAL DESC;', 'yes', 'select'],
    ['Show the number of employees in each department.', database, 'SELECT DEPTNO, COUNT(*) FROM EMP GROUP BY DEPTNO;', 'no', 'select'],
    ['Add a column BONUS DECIMAL(8,2) to EMP and give every employee in department 10 a bonus of 5000.', database, 'ALTER TABLE EMP ADD BONUS DECIMAL(8,2);\nUPDATE EMP SET BONUS = 5000 WHERE DEPTNO = 10;', 'no', 'change'],
    ['Create a table BOOK with BOOKNO INT as the primary key and TITLE VARCHAR(40) NOT NULL, then add the book 1, "Computer Science".', 'empty', "CREATE TABLE BOOK (BOOKNO INT PRIMARY KEY, TITLE VARCHAR(40) NOT NULL);\nINSERT INTO BOOK VALUES (1, 'Computer Science');", 'no', 'change'],
  ];
}

export function templateHeader() {
  return COLUMNS.map((c) => c.header);
}

export function templateHelp(practicalNames) {
  return [
    ['How to fill in the Questions sheet'],
    [''],
    ['Column', 'What to put in it'],
    ['question', 'Required. The question students see (up to 1000 characters).'],
    ['database', `The practical database the answer runs in (for a change question: the one students start from, or "empty" to start with no tables). Leave blank to use the one you pick when importing. Yours: ${practicalNames.length ? practicalNames.join(', ') : 'none yet (create one in the Practical databases tab)'}.`],
    ['answer_sql', 'Required. Your answer query, or for a change question the statements that make the change. Students never see it. A student is correct when their query returns the same rows, or for a change question when their tables end up the same as yours.'],
    ['order_matters', 'yes when the question asks for a particular order (ORDER BY), otherwise no or blank.'],
    ['type', 'select (or blank) for a question answered with one SELECT. change for a question where students create, alter or fill tables (CREATE TABLE, ALTER TABLE, INSERT, UPDATE, DELETE). Each student works in their own copy of the database, and the questions that change the same database carry on from each other.'],
    [''],
    ['One row per question, in the order students will see them. Keep the first row (the column names).'],
    [`A worksheet holds at most ${MAX_QUESTIONS} questions. The example rows can be replaced or deleted.`],
    ['You can also save this sheet as CSV (comma or semicolon) or tab-separated text, or use a JSON list with the same keys.'],
    ['Every answer query is run when you save the worksheet, and any that fail are listed so you can fix them.'],
  ];
}

export function templateCsv(practicalNames) {
  const database = practicalNames[0] ?? 'prac_school';
  const rows = [templateHeader(), ...templateExamples(database)];
  const field = (v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return `${rows.map((r) => r.map(field).join(',')).join('\r\n')}\r\n`;
}

export async function templateXlsx(practicalNames) {
  const { writeXlsx } = await import('./xlsx.js');
  const database = practicalNames[0] ?? 'prac_school';
  const validations = [
    { range: 'D2:D1000', values: ['yes', 'no'] },
    { range: 'E2:E1000', values: ['select', 'change'] },
  ];
  const list = practicalNames.join(',');
  // Excel limits a list typed into a validation rule to 255 characters.
  if (practicalNames.length > 0 && list.length <= 250) validations.push({ range: 'B2:B1000', values: practicalNames });
  return writeXlsx([
    {
      name: QUESTIONS_SHEET,
      header: true,
      widths: [60, 18, 70, 15, 12],
      rows: [templateHeader(), ...templateExamples(database)],
      validations,
    },
    { name: 'How to fill in', widths: [18, 110], rows: templateHelp(practicalNames) },
  ]);
}
