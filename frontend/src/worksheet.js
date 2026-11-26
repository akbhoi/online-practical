// The practical worksheet panel on the student console. It lists the
// questions of the practical that is running and lets the student submit the
// query in the editor as their answer. Students only see that an answer was
// saved, never whether it is right: the teacher goes through the answers.

import { api, ApiError } from './api.js';
import { renderFailure, renderRun } from './render.js';

const POLL_MS = 60000;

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
    head.append(el('span', 'muted small', `${done} of ${data.questions.length} answered`));
    panel.append(head);
    panel.append(
      el('p', 'muted small', 'Write your query in the box below, then press Submit next to the question. You can submit again to replace an answer.'),
    );
    const list = el('ul', 'questions');
    for (const question of data.questions) {
      const item = el('li', question.submittedAt ? 'question answered' : 'question');
      const body = el('div', 'question-text');
      const prompt = el('span');
      prompt.append(el('strong', '', `Q${question.number}. `), document.createTextNode(question.prompt));
      body.append(prompt);
      body.append(el('span', 'question-db', `in ${question.database}`));
      const side = el('div', 'question-side');
      side.append(el('span', 'question-state', question.submittedAt ? `Submitted ${timeOf(question.submittedAt)}` : 'Not submitted'));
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
