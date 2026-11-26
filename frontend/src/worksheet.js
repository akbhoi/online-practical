// The practical worksheet panel on the student console. It lists the
// questions of the practical that is running and lets the student submit the
// query in the editor as their answer. The student sees straight away whether
// the answer is right, and why not, so they can try again.

import { api, ApiError } from './api.js';
import { renderFailure, renderRun } from './render.js';

const POLL_MS = 60000;

const VERDICTS = {
  correct: { mark: '✓', label: 'Correct', className: 'verdict-correct' },
  wrong: { mark: '✗', label: 'Not right yet', className: 'verdict-wrong' },
  error: { mark: '✗', label: 'The query has an error', className: 'verdict-wrong' },
};

// "✓ Correct" or "✗ Not right yet: 2 column(s) instead of 1".
function verdictLine(status, reason) {
  const verdict = VERDICTS[status];
  if (!verdict) return null;
  const line = el('p', `verdict ${verdict.className}`, `${verdict.mark} ${verdict.label}`);
  if (status === 'wrong' && reason) line.textContent += `: ${reason}`;
  return line;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function timeOf(value) {
  // MySQL DATETIME text in the server's time zone (IST): "2026-11-26 10:42:07".
  return typeof value === 'string' ? value.slice(11, 16) : '';
}

export function createWorksheet({ panel, output, getSql, onSessionEnded, focusEditor }) {
  let timer = null;
  let busy = false;

  function render(data) {
    panel.replaceChildren();
    if (!data.practical || data.questions.length === 0) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const head = el('div', 'worksheet-head');
    head.append(el('h2', '', data.practical.title));
    const done = data.questions.filter((q) => q.submittedAt).length;
    const right = data.questions.filter((q) => q.status === 'correct').length;
    head.append(el('span', 'muted small', `${right} of ${data.questions.length} correct · ${done} answered`));
    panel.append(head);
    panel.append(
      el('p', 'muted small', 'Do the questions in order: each one opens when the one before it is correct. Write your query in the box below, then press Submit next to the question.'),
    );
    const list = el('ul', 'questions');
    for (const question of data.questions) {
      if (question.locked) {
        const item = el('li', 'question locked');
        const body = el('div', 'question-text');
        const prompt = el('span');
        prompt.append(el('strong', '', `Q${question.number}. `), document.createTextNode('🔒 Locked'));
        body.append(prompt);
        item.append(body, el('span', 'question-state', `Opens when question ${question.number - 1} is correct`));
        list.append(item);
        continue;
      }
      const item = el('li', question.submittedAt ? 'question answered' : 'question');
      const body = el('div', 'question-text');
      const prompt = el('span');
      prompt.append(el('strong', '', `Q${question.number}. `), document.createTextNode(question.prompt));
      body.append(prompt);
      body.append(el('span', 'question-db', `in ${question.database}`));
      const side = el('div', 'question-side');
      const verdict = VERDICTS[question.status];
      side.append(
        verdict
          ? el('span', `question-state ${verdict.className}`, `${verdict.mark} ${verdict.label}`)
          : el('span', 'question-state', 'Not submitted'),
      );
      if (question.submittedAt) side.lastChild.title = `Last submitted ${timeOf(question.submittedAt)}`;
      const button = el('button', '', question.submittedAt ? 'Submit again' : 'Submit');
      button.type = 'button';
      button.addEventListener('click', () => submit(question, button));
      side.append(button);
      item.append(body, side);
      list.append(item);
    }
    panel.append(list);
  }

  async function refresh() {
    try {
      render(await api('/api/worksheet'));
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        stop();
        onSessionEnded();
        return;
      }
      // Keep the last questions on screen; the next poll tries again.
      console.error('Could not load the worksheet', error);
    }
  }

  async function submit(question, button) {
    if (busy) return;
    const sql = getSql();
    if (sql.trim() === '') {
      output.prepend(renderFailure('', `Type your answer to question ${question.number} in the box first.`));
      focusEditor();
      return;
    }
    busy = true;
    button.disabled = true;
    button.classList.add('busy');
    try {
      const result = await api('/api/submit', { method: 'POST', body: { questionId: question.id, sql } });
      const block = renderRun({ sql, results: result.results });
      const line = verdictLine(result.verdict?.status, result.verdict?.reason);
      if (line) block.prepend(line);
      block.prepend(el('p', 'answer-label', `Answer to question ${question.number}`));
      output.prepend(block);
      await refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        stop();
        onSessionEnded();
        return;
      }
      output.prepend(renderFailure(sql, error.message));
      // The practical may have ended or the worksheet changed.
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) await refresh();
    } finally {
      busy = false;
      button.disabled = false;
      button.classList.remove('busy');
      focusEditor();
    }
  }

  function onVisibility() {
    if (document.visibilityState === 'visible') refresh();
  }

  function start() {
    stop();
    refresh();
    timer = setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, POLL_MS);
    document.addEventListener('visibilitychange', onVisibility);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    document.removeEventListener('visibilitychange', onVisibility);
    panel.replaceChildren();
    panel.hidden = true;
  }

  return { start, stop, refresh };
}
