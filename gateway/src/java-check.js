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
//   last-line  only the last line printed, so prompts such as "Enter n: "
//              and working shown before the answer do not count.
// Either way, Windows line endings, spaces at the end of a line and blank
// lines at the end of the output are ignored: students cannot see them.

export const OUTPUT_MATCHES = ['exact', 'last-line'];
export const MAX_TESTS = 10;
export const MAX_TEST_INPUT = 4000;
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

export function outputsMatch(expected, actual, match) {
  if (match === 'last-line') return lastLine(expected) === lastLine(actual);
  return normalizeOutput(expected) === normalizeOutput(actual);
}

// Checks the test inputs and output match of a Java question from the
// teacher page. Inputs keep their spaces (a program may read them) but get
// Unix line endings.
export function validateJavaTests(q, label) {
  const match = q.match === undefined || q.match === null ? 'exact' : q.match;
  if (!OUTPUT_MATCHES.includes(match)) {
    throw new ValidationError(`${label}: choose how outputs are compared ("exact" or "last-line")`);
  }
  const tests = q.tests === undefined || q.tests === null ? [''] : q.tests;
  if (!Array.isArray(tests) || tests.length === 0) throw new ValidationError(`${label}: add at least one test input`);
  if (tests.length > MAX_TESTS) throw new ValidationError(`${label}: a question can have at most ${MAX_TESTS} test inputs`);
  const inputs = tests.map((input, i) => {
    if (typeof input !== 'string') throw new ValidationError(`${label}, test ${i + 1}: the input must be text`);
    if (input.length > MAX_TEST_INPUT) {
      throw new ValidationError(`${label}, test ${i + 1}: the input must be at most ${MAX_TEST_INPUT} characters`);
    }
    return input.replace(/\r\n?/g, '\n');
  });
  return { match, tests: inputs };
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
