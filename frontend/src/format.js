// Tidies the code in the editor before it runs: SQL with sql-formatter
// (MySQL dialect), Java with Prettier and its Java plugin. Both are loaded
// the first time they are needed, so pages that never run code do not
// download them.
//
// Formatting only changes spacing and line breaks: a statement that fits on
// one line stays on one line, and a longer one is laid out clause by clause. Keyword and name case is
// left as the student typed it. Code that the formatter cannot parse (a
// half-written statement, a program with a syntax error) is run exactly as
// typed, so MySQL or the Java compiler reports the mistake in its own words.

const SQL_OPTIONS = { language: 'mysql', tabWidth: 2, keywordCase: 'preserve', linesBetweenQueries: 1 };
// A statement up to this long (on one line) is not spread over several.
const SQL_ONE_LINE_WIDTH = 80;
// Java's usual 4-space indent, matching the Java editor.
const JAVA_OPTIONS = { parser: 'java', tabWidth: 4, printWidth: 100 };

let sqlFormatter;
let prettier;

async function formatSql(text) {
  sqlFormatter ??= import('sql-formatter');
  const { format } = await sqlFormatter;
  return compactSql(format(text, SQL_OPTIONS));
}

// Splits formatted SQL into statements at semicolons outside quotes and
// comments, and puts each short statement back on one line. A statement
// with a comment keeps its line breaks, since a -- or # comment runs to the
// end of its line.
export function compactSql(formatted) {
  const statements = [];
  let raw = '';
  let flat = '';
  let hasComment = false;
  let i = 0;
  const finish = () => {
    if (raw.trim() !== '') statements.push({ raw: raw.trim(), flat: flat.trim(), hasComment });
    raw = '';
    flat = '';
    hasComment = false;
  };
  const take = (end) => {
    raw += formatted.slice(i, end);
    flat += formatted.slice(i, end);
    i = end;
  };
  while (i < formatted.length) {
    const ch = formatted[i];
    const next = formatted[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      take(quoteEnd(formatted, i));
    } else if (ch === '#' || (ch === '-' && next === '-' && /^\s?$/.test(formatted[i + 2] ?? ''))) {
      hasComment = true;
      const end = formatted.indexOf('\n', i);
      take(end === -1 ? formatted.length : end);
    } else if (ch === '/' && next === '*') {
      hasComment = true;
      const end = formatted.indexOf('*/', i + 2);
      take(end === -1 ? formatted.length : end + 2);
    } else if (/\s/.test(ch)) {
      let end = i + 1;
      while (end < formatted.length && /\s/.test(formatted[end])) end += 1;
      raw += formatted.slice(i, end);
      // No space just inside brackets: "t (id int)", not "t ( id int )".
      if (!flat.endsWith('(') && formatted[end] !== ')') flat += ' ';
      i = end;
    } else if (ch === ';') {
      take(i + 1);
      finish();
    } else {
      take(i + 1);
    }
  }
  finish();
  return statements
    .map((s) => (!s.hasComment && s.flat.length <= SQL_ONE_LINE_WIDTH ? s.flat : s.raw))
    .join('\n');
}

// Index just past the quote that closes the one at start. A backslash
// escapes the next character, as in MySQL; a doubled quote ('') simply
// closes and reopens the literal, which gives the same result.
function quoteEnd(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length && text[i] !== quote) i += quote !== '`' && text[i] === '\\' ? 2 : 1;
  return Math.min(i + 1, text.length);
}

async function formatJava(text) {
  prettier ??= Promise.all([import('prettier/standalone'), import('prettier-plugin-java')]);
  const [{ format }, plugin] = await prettier;
  return format(text, { ...JAVA_OPTIONS, plugins: [plugin.default ?? plugin] });
}

const FORMATTERS = { sql: formatSql, java: formatJava };
// Python is run as typed: its indentation is part of the program, so there
// is nothing safe to tidy without a full Python formatter.
const UNFORMATTED = new Set(['python']);

// Resolves to the formatted text, or to null when the text cannot be
// formatted (the caller then runs it unchanged).
export async function formatCode(language, text) {
  if (UNFORMATTED.has(language)) return null;
  const formatter = FORMATTERS[language];
  if (!formatter) throw new Error(`No formatter for language: ${language}`);
  if (text.trim() === '') return null;
  try {
    // Formatters end with a newline; the editor box does not need one.
    return (await formatter(text)).replace(/\s+$/, '');
  } catch (error) {
    console.info(`Auto-format skipped (${language}): ${error.message}`);
    return null;
  }
}
