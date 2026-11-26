// Splits a block of SQL typed by a student into separate statements on ";",
// the way the mysql command-line client does. Semicolons inside string
// literals, quoted identifiers and comments do not end a statement.
//
// Running statements one at a time (instead of enabling multi-statement mode
// on the connection) lets the console show a separate result for each one and
// stop at the first error, exactly like the terminal client.

function isCommentOnly(text) {
  return stripComments(text).trim() === '';
}

function stripComments(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '#' || (ch === '-' && next === '-' && isDashCommentStart(text, i))) {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

// MySQL only treats "--" as a comment when it is followed by whitespace,
// a control character, or the end of input.
function isDashCommentStart(text, i) {
  const after = text[i + 2];
  return after === undefined || /\s/.test(after) || after.charCodeAt(0) < 32;
}

export class SqlSplitError extends Error {}

export function splitStatements(input) {
  if (typeof input !== 'string') {
    throw new TypeError('SQL must be a string');
  }
  const statements = [];
  let current = '';
  let i = 0;

  const push = () => {
    const trimmed = current.trim();
    if (trimmed !== '' && !isCommentOnly(trimmed)) statements.push(trimmed);
    current = '';
  };

  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];

    if (ch === "'" || ch === '"' || ch === '`') {
      const start = i;
      i += 1;
      let closed = false;
      while (i < input.length) {
        const c = input[i];
        if (c === '\\' && ch !== '`') {
          i += 2;
          continue;
        }
        if (c === ch) {
          if (input[i + 1] === ch) {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        const kind = ch === '`' ? 'backtick (`)' : `quote (${ch})`;
        throw new SqlSplitError(`A ${kind} was opened but never closed.`);
      }
      current += input.slice(start, i);
      continue;
    }

    if (ch === '#' || (ch === '-' && next === '-' && isDashCommentStart(input, i))) {
      const start = i;
      while (i < input.length && input[i] !== '\n') i += 1;
      current += input.slice(start, i);
      continue;
    }

    if (ch === '/' && next === '*') {
      const end = input.indexOf('*/', i + 2);
      if (end === -1) {
        throw new SqlSplitError('A comment was opened with /* but never closed with */.');
      }
      current += input.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    if (ch === ';') {
      push();
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }
  push();

  for (const statement of statements) {
    if (/^delimiter\b/i.test(statement)) {
      throw new SqlSplitError(
        'DELIMITER is a command of the mysql terminal client and is not needed here. End each statement with ;',
      );
    }
  }
  return statements;
}

// The first keyword of a statement, upper-cased, ignoring leading comments
// and opening parentheses, e.g. "SELECT" for "(SELECT 1) UNION (SELECT 2)".
export function leadingKeyword(statement) {
  const match = /^[\s(]*([A-Za-z]+)/.exec(stripComments(statement));
  return match ? match[1].toUpperCase() : '';
}
