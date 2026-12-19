// Turns a Java or Python run into DOM, like a terminal: compiler errors
// (Java), then what the program printed, then a line on how it ended. Every value is inserted with
// textContent, never innerHTML.

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function seconds(ms) {
  return `${(Math.max(0, ms ?? 0) / 1000).toFixed(2)} sec`;
}

// How a run ended, in words a student understands. language: 'java' or
// 'python'.
export function endLine(run, language = 'java') {
  const python = language === 'python';
  switch (run.outcome) {
    case 'ok':
      return { ok: true, text: `Finished (${seconds(run.timeMs)})` };
    case 'timeout':
      return {
        ok: false,
        text: `Stopped: the program ran too long. Check for a loop that never ends, or ${python ? 'an input()' : 'a Scanner'} waiting for input you did not type.`,
      };
    case 'cpu-limit':
      return { ok: false, text: 'Stopped: the program used too much processor time. Check for a loop that never ends.' };
    case 'memory-limit':
      return { ok: false, text: 'Stopped: the program ran out of memory.' };
    case 'stack-overflow':
      return python
        ? { ok: false, text: 'Stopped: RecursionError. A function keeps calling itself without stopping.' }
        : { ok: false, text: 'Stopped: StackOverflowError. A method keeps calling itself without stopping.' };
    case 'output-limit':
      return { ok: false, text: 'Stopped: the program printed too much. Only the start is shown.' };
    default:
      return { ok: false, text: `The program ended with an error (exit code ${run.exitCode}).` };
  }
}

function header(input, prompt = 'java') {
  const line = el('pre', 'echo');
  line.append(el('span', 'echo-prompt', `${prompt}> `), document.createTextNode('run'));
  if (input.trim() !== '') {
    const shown = input.length > 200 ? `${input.slice(0, 200)}…` : input;
    line.append(document.createTextNode(`  · input: ${shown.replace(/\n+$/, '').replace(/\n/g, ' ⏎ ')}`));
  }
  return line;
}

// result: the gateway's { compile, run? }; input: what the student typed in
// the Input box.
export function renderJavaRun(result, input) {
  const block = el('article', 'run java-run');
  block.append(header(input));
  if (!result.compile.ok) {
    block.append(el('p', 'java-stage bad', 'Compile error'));
    block.append(el('pre', 'error-text java-text', result.compile.errors.trimEnd()));
    return block;
  }
  appendRun(block, result.run);
  return block;
}

// result: the gateway's { run } for a Python program; input: what the
// student typed in the Input box. Python has no compile step: a syntax error
// is in the run's stderr, with the line it is on.
export function renderPythonRun(result, input) {
  const block = el('article', 'run java-run');
  block.append(header(input, 'python'));
  appendRun(block, result.run, 'python');
  return block;
}

// What one run printed, then how it ended.
function appendRun(block, run, language = 'java') {
  if (run.stdout === '' && run.stderr === '') {
    block.append(el('p', 'note', 'The program printed nothing.'));
  } else {
    const terminal = el('pre', 'java-output');
    if (run.stdout !== '') terminal.append(el('span', '', run.stdout));
    if (run.stderr !== '') {
      if (run.stdout !== '' && !run.stdout.endsWith('\n')) terminal.append(document.createTextNode('\n'));
      terminal.append(el('span', 'java-stderr', run.stderr));
    }
    block.append(terminal);
  }
  const end = endLine(run, language);
  block.append(el('p', end.ok ? 'java-end success' : 'java-end bad', end.text));
}

function shortInput(input) {
  if (input.trim() === '') return '(no input)';
  const shown = input.length > 200 ? `${input.slice(0, 200)}…` : input;
  return shown.replace(/\n+$/, '').replace(/\n/g, ' ⏎ ');
}

// result: the gateway's answer to checking a program for a question:
// { compile, tests: [{ number, input, stdout, stderr, outcome, passed }] }.
// verdict: the line saying whether it is right, made by the caller.
export function renderJavaCheck(result, questionNumber, verdict) {
  const block = el('article', 'run java-run');
  const line = el('pre', 'echo');
  line.append(el('span', 'echo-prompt', 'java> '), document.createTextNode(`run tests · question ${questionNumber}`));
  block.append(line);
  if (verdict) block.append(verdict);
  if (result.compile && !result.compile.ok) {
    block.append(el('p', 'java-stage bad', 'Compile error'));
    block.append(el('pre', 'error-text java-text', result.compile.errors.trimEnd()));
    return block;
  }
  for (const test of result.tests ?? []) {
    const title = el('p', 'java-test');
    const mark = test.passed === true ? '✓' : test.passed === false ? '✗' : '·';
    title.className = `java-test ${test.passed === true ? 'success' : test.passed === false ? 'bad' : 'muted'}`;
    title.textContent = `${mark} Test ${test.number} · input: ${shortInput(test.input)}`;
    block.append(title);
    if (test.outcome === 'skipped') {
      block.append(el('p', 'note', 'Not run: an earlier test did not pass.'));
      continue;
    }
    appendRun(block, test);
  }
  return block;
}

export function renderJavaFailure(message) {
  const block = el('article', 'run java-run');
  block.append(el('p', 'error-text', message));
  return block;
}
