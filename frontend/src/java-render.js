// Turns a Java run into DOM, like a terminal: compiler errors, then what the
// program printed, then a line on how it ended. Every value is inserted with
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

// How a run ended, in words a student understands.
export function endLine(run) {
  switch (run.outcome) {
    case 'ok':
      return { ok: true, text: `Finished (${seconds(run.timeMs)})` };
    case 'timeout':
      return { ok: false, text: 'Stopped: the program ran too long. Check for a loop that never ends, or a Scanner waiting for input you did not type.' };
    case 'cpu-limit':
      return { ok: false, text: 'Stopped: the program used too much processor time. Check for a loop that never ends.' };
    case 'memory-limit':
      return { ok: false, text: 'Stopped: the program ran out of memory.' };
    case 'stack-overflow':
      return { ok: false, text: 'Stopped: StackOverflowError. A method keeps calling itself without stopping.' };
    case 'output-limit':
      return { ok: false, text: 'Stopped: the program printed too much. Only the start is shown.' };
    default:
      return { ok: false, text: `The program ended with an error (exit code ${run.exitCode}).` };
  }
}

function header(input) {
  const line = el('pre', 'echo');
  line.append(el('span', 'echo-prompt', 'java> '), document.createTextNode('run'));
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
  const { run } = result;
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
  const end = endLine(run);
  block.append(el('p', end.ok ? 'java-end success' : 'java-end bad', end.text));
  return block;
}

export function renderJavaFailure(message) {
  const block = el('article', 'run java-run');
  block.append(el('p', 'error-text', message));
  return block;
}
