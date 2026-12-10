import { ValidationError } from './identity.js';
import { runProblem } from './java-client.js';

// Checks a student's Java program for a worksheet question. The teacher
// writes a program that answers the question and a few test inputs; the
// teacher's program is run on each input when the worksheet is saved, and
// its output is what students must match. A student's program is correct
// when it compiles and prints the same output for every test input.
//
// Each question says how outputs are compared:
//   exact      the whole output, line by line;
//   last-line  only the last line printed, so working shown before the
//              answer does not count. Prompts do not count either: a
//              prompt printed with print() ends up at the start of the
//              last line ("Enter n: Factorial = 120"), so anything up to the
//              last ": " or "? " on that line is left out when the lines
//              differ.
// Either way, Windows line endings, spaces at the end of a line and blank
// lines at the end of the output are ignored: students cannot see them. And
// numbers count as equal when they differ by at most NUMBER_TOLERANCE, so
// 12.5 matches 12.50 and 33.33 matches 33.333.
//
// Every question has exactly TESTS_PER_QUESTION test inputs, shown to
// students; this is practice, not marking, so nothing is hidden.

export const OUTPUT_MATCHES = ['exact', 'last-line'];
export const TESTS_PER_QUESTION = 4;
export const MAX_TEST_INPUT = 4000;
export const MAX_STARTER_CODE = 4000;
export const NUMBER_TOLERANCE = 0.01;
// A number as Java prints it: 5, -3, 12.50, 1.0E7.
const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
// Expected outputs are stored with the question, so they are kept small.
export const MAX_EXPECTED_OUTPUT = 16 * 1024;

export function normalizeOutput(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map((line) => line.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

export function lastLine(text) {
  const lines = normalizeOutput(text).split('\n');
  return lines[lines.length - 1].trim();
}

// Whether two lines are the same apart from numbers within the tolerance:
// the text around the numbers must be identical.
export function linesMatch(expected, actual) {
  if (expected === actual) return true;
  const expectedText = expected.split(NUMBER);
  const actualText = actual.split(NUMBER);
  if (expectedText.length !== actualText.length || expectedText.some((part, i) => part !== actualText[i])) return false;
  const expectedNumbers = expected.match(NUMBER) ?? [];
  const actualNumbers = actual.match(NUMBER) ?? [];
  return expectedNumbers.every((n, i) => {
    const a = Number(n);
    const b = Number(actualNumbers[i]);
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= NUMBER_TOLERANCE + 1e-9;
  });
}

// "Enter n: Factorial = 120" -> "Factorial = 120".
export function withoutPrompt(line) {
  const answer = line.replace(/^.*[:?]\s+(?=\S)/, '');
  return answer === '' ? line : answer;
}

export function outputsMatch(expected, actual, match) {
  if (match === 'last-line') {
    const a = lastLine(expected);
    const b = lastLine(actual);
    return linesMatch(a, b) || linesMatch(withoutPrompt(a), withoutPrompt(b));
  }
  const expectedLines = normalizeOutput(expected).split('\n');
  const actualLines = normalizeOutput(actual).split('\n');
  return expectedLines.length === actualLines.length && expectedLines.every((line, i) => linesMatch(line, actualLines[i]));
}

// Checks the test inputs, output match and starter code of a Java question from the
// teacher page. Inputs keep their spaces (a program may read them) but get
// Unix line endings.
export function validateJavaTests(q, label) {
  const match = q.match === undefined || q.match === null ? 'exact' : q.match;
  if (!OUTPUT_MATCHES.includes(match)) {
    throw new ValidationError(`${label}: choose how outputs are compared ("exact" or "last-line")`);
  }
  const tests = q.tests;
  if (!Array.isArray(tests) || tests.length !== TESTS_PER_QUESTION) {
    throw new ValidationError(`${label}: give exactly ${TESTS_PER_QUESTION} test inputs`);
  }
  const inputs = tests.map((input, i) => {
    if (typeof input !== 'string') throw new ValidationError(`${label}, test ${i + 1}: the input must be text`);
    if (input.length > MAX_TEST_INPUT) {
      throw new ValidationError(`${label}, test ${i + 1}: the input must be at most ${MAX_TEST_INPUT} characters`);
    }
    return input.replace(/\r\n?/g, '\n');
  });
  let starter = null;
  if (q.starter !== undefined && q.starter !== null) {
    if (typeof q.starter !== 'string') throw new ValidationError(`${label}: the starter code must be text`);
    if (q.starter.length > MAX_STARTER_CODE) {
      throw new ValidationError(`${label}: the starter code must be at most ${MAX_STARTER_CODE} characters`);
    }
    starter = q.starter.trim() === '' ? null : q.starter.replace(/\r\n?/g, '\n');
  }
  return { match, tests: inputs, starter };
}

function firstCompileError(errors) {
  return errors.split('\n').find((line) => line.trim() !== '')?.trim() ?? '';
}

// The summary stored for a Java question: what the teacher's program prints
// for each test input. Throws a ValidationError naming the question and the
// test when the teacher's program does not compile or does not run.
export function referenceOutputs(response, label) {
  if (!response.compile.ok) {
    const first = firstCompileError(response.compile.errors);
    throw new ValidationError(`${label}: your program does not compile${first ? `: ${first}` : ''}`);
  }
  const outputs = response.runs.map((run, i) => {
    const problem = runProblem(run);
    if (problem) throw new ValidationError(`${label}, test ${i + 1}: your program did not finish (${problem})`);
    if (run.stdout.length > MAX_EXPECTED_OUTPUT) {
      throw new ValidationError(`${label}, test ${i + 1}: your program prints more than ${MAX_EXPECTED_OUTPUT / 1024} KB, too much to check`);
    }
    return run.stdout;
  });
  return { kind: 'java', outputs };
}

// Compares a student's run with the stored outputs. Returns { status,
// reason, tests }: status as for SQL answers ('error' when the program does
// not compile or a run fails), reason for the student and the teacher, and
// one entry per test input for the console to show (passed: true or false,
// or null when it was not run). Expected outputs are never sent to the
// student.
export function javaVerdict(summary, question, response) {
  if (!response.compile.ok) {
    return { status: 'error', reason: 'Your program does not compile', tests: [] };
  }
  let verdict = null;
  const tests = response.runs.map((run, i) => {
    const entry = {
      number: i + 1,
      input: question.tests[i],
      stdout: run.stdout,
      stderr: run.stderr,
      outcome: run.outcome,
      exitCode: run.exitCode,
      timeMs: run.timeMs,
      passed: null,
    };
    if (run.outcome === 'skipped') return entry;
    const problem = runProblem(run);
    if (problem) {
      entry.passed = false;
      verdict ??= { status: 'error', reason: `Test ${i + 1}: ${problem}` };
      return entry;
    }
    // Every test that ran is marked, so students see which inputs pass;
    // the reason names the first one that does not.
    entry.passed = outputsMatch(summary.outputs[i], run.stdout, question.match);
    if (!entry.passed) {
      const what = question.match === 'last-line' ? 'the last line of your output' : 'your output';
      verdict ??= { status: 'wrong', reason: `Test ${i + 1}: ${what} does not match` };
    }
    return entry;
  });
  return { ...(verdict ?? { status: 'correct', reason: null }), tests };
}
