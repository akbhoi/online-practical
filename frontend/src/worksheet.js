// The practical on the student console. Numbered tiles (1, 2, 3 ...) pick
// a question; the chosen question is shown large above the SQL box, which
// stays the same for every question. Running a SELECT for the open question
// checks it straight away; when it is right, a Submit button appears next to
// Run. Submitting saves the answer, turns the tile green and moves on to the
// next question. Questions open in order: each one after the previous one
// is correct.
//
// A question that changes tables (CREATE, ALTER, INSERT, UPDATE, DELETE) is
// done in the student's own workspace database, a copy of the database the
// question starts from. Every run there checks the tables, and Reset puts
// the workspace back to how it was at the start of the question.
//
// A Java practical runs on the Java page with the same rail and card: the
// student's program is checked on the question's test inputs. Each page
// sends the student to the other one when the running practical is there.

import { api, ApiError } from './api.js';
import { renderFailure } from './render.js';

// How often the page checks for a practical by itself. Live updates
// (live.js) normally say at once when it changes; without them the page
// checks every 10 s so a started practical shows within seconds.
const POLL_FAST_MS = 10000;
const POLL_SLOW_MS = 60000;

const VERDICTS = {
  correct: { mark: '✓', label: 'Correct', className: 'verdict-correct' },
  wrong: { mark: '✗', label: 'Not right yet', className: 'verdict-wrong' },
  error: { mark: '✗', label: 'The query has an error', className: 'verdict-wrong' },
};
const JAVA_ERROR = 'The program has an error';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// "✓ Correct" or "✗ Not right yet: 2 column(s) instead of 1".
export function verdictLine(status, reason, { java = false } = {}) {
  const verdict = VERDICTS[status];
  if (!verdict) return null;
  const label = java && status === 'error' ? JAVA_ERROR : verdict.label;
  const line = el('p', `verdict ${verdict.className}`, `${verdict.mark} ${label}`);
  if (status !== 'correct' && reason) line.textContent += `: ${reason}`;
  return line;
}

// Whether the text is one query that reads data, so running it can be
// checked against the question. The gateway checks this again properly.
export function looksLikeSelect(sql) {
  const text = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(--\s|#)[^\n]*/g, ' ')
    .trim();
  return /^(\(\s*)*(SELECT|WITH|TABLE)\b/i.test(text);
}

export function createWorksheet({
  // 'sql' or 'java': the page this worksheet is on.
  page = 'sql',
  rail,
  card,
  submitButton,
  output,
  getSql,
  setSql,
  focusEditor,
  onQuestionDatabase,
  onWorkspaceReset,
  onSessionEnded,
  onPracticalChanged,
  // Called with true while a practical runs for the student (not paused).
  onPracticalRunning,
  // Called with the practical's language when it runs (not paused) on the
  // other page.
  onOtherPage,
  // Shows a failed request in the output: (text that was sent, message).
  renderError = renderFailure,
  // Called after the questions are drawn, e.g. when another one is chosen.
  onRender,
  // What the box starts with for a question nobody has typed in yet.
  starterFor,
  // Whether the box holds nothing the student typed.
  isBlank = (text) => text.trim() === '',
}) {
  let timer = null;
  let pollMs = POLL_FAST_MS;
  let data = { practical: null, questions: [] };
  // The last answer as text, to skip redrawing when nothing changed, and
  // what the practical looked like, to tell the console when it changed.
  let lastText = '';
  let lastShape = '';
  let selectedId = null;
  // What the student typed for each question, kept while they move between
  // questions in the same box.
  const drafts = new Map();
  // The SQL that was last checked correct for the selected question; Submit
  // is offered while the box still holds exactly that text.
  let checked = null;
  let submitting = false;

  const selected = () => data.questions.find((q) => q.id === selectedId) ?? null;

  function defaultQuestion() {
    const open = data.questions.filter((q) => !q.locked);
    return open.find((q) => q.status !== 'correct') ?? open[open.length - 1] ?? null;
  }

  function updateSubmit() {
    const question = selected();
    const ready = Boolean(question && !data.practical?.paused && checked && checked.questionId === question.id && checked.sql === getSql());
    submitButton.hidden = !ready;
    if (ready) {
      submitButton.textContent =
        question.status === 'correct'
          ? `✓ Submit again`
          : question.kind === 'change'
            ? `✓ Submit tables for ${question.number}`
            : `✓ Submit answer ${question.number}`;
    }
  }

  function renderRail() {
    rail.replaceChildren();
    const done = data.questions.filter((q) => q.status === 'correct').length;
    const head = el('div', 'rail-head');
    head.append(el('span', 'rail-title', data.practical.title));
    if (data.practical.paused) head.append(el('span', 'badge badge-paused', '⏸ Paused by your teacher'));
    const meter = el('div', 'meter');
    meter.setAttribute('role', 'progressbar');
    meter.setAttribute('aria-valuemin', '0');
    meter.setAttribute('aria-valuemax', String(data.questions.length));
    meter.setAttribute('aria-valuenow', String(done));
    meter.setAttribute('aria-label', 'Questions complete');
    const fill = el('span', 'meter-fill');
    fill.style.width = `${data.questions.length ? (100 * done) / data.questions.length : 0}%`;
    meter.append(fill);
    head.append(meter, el('span', 'rail-count', `${done} of ${data.questions.length} done`));
    rail.append(head);

    const tiles = el('ol', 'tiles');
    for (const question of data.questions) {
      const item = el('li');
      const tile = el('button', 'tile', String(question.number));
      tile.type = 'button';
      if (question.locked) {
        tile.classList.add('locked');
        tile.disabled = true;
        tile.title = `Opens when question ${question.number - 1} is correct`;
        tile.setAttribute('aria-label', `Question ${question.number}, locked`);
      } else if (question.status === 'correct') {
        tile.classList.add('done');
        tile.setAttribute('aria-label', `Question ${question.number}, done`);
      } else {
        tile.setAttribute('aria-label', `Question ${question.number}, open`);
      }
      if (question.id === selectedId) {
        tile.classList.add('current');
        tile.setAttribute('aria-current', 'step');
      }
      tile.addEventListener('click', () => select(question.id));
      item.append(tile);
      tiles.append(item);
    }
    rail.append(tiles);
  }

  function renderCard() {
    card.replaceChildren();
    const question = selected();
    if (!question) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    card.classList.toggle('done', question.status === 'correct');
    const change = question.kind === 'change';
    const java = question.kind === 'java';
    const top = el('div', 'question-top');
    top.append(el('span', 'question-number', `Question ${question.number} of ${data.questions.length}`));
    if (change) top.append(el('span', 'badge badge-change', 'Change tables'));
    if (!java) {
      const chip = el('button', 'db-chip', question.database);
      chip.type = 'button';
      chip.title = change
        ? `Your own copy of ${question.startsFrom ?? 'an empty database'} for this question. Click to use it.`
        : `This question runs in ${question.database}. Click to use it.`;
      chip.addEventListener('click', () => {
        onQuestionDatabase(question.database);
        focusEditor();
      });
      top.append(chip);
    }
    if (question.status === 'correct') top.append(el('span', 'badge badge-done', '✓ Completed'));
    card.append(top);
    card.append(el('p', 'question-prompt', question.prompt));
    if (data.practical.paused) {
      card.append(
        el(
          'p',
          'paused-note',
          'Your teacher has paused this practical. Your answers and tables are saved, so you carry on from here when your teacher resumes it.',
        ),
      );
    }

    if (question.status === 'correct' && question.answer) {
      const answer = el('div', 'your-answer');
      answer.append(el('span', 'your-answer-label', 'Your answer'), el('pre', java ? 'sql java-text' : 'sql', question.answer));
      card.append(answer);
      const next = data.questions.find((q) => q.number === question.number + 1 && !q.locked);
      if (next) {
        const button = el('button', 'ghost next', `Next: question ${next.number} →`);
        button.type = 'button';
        button.addEventListener('click', () => select(next.id));
        card.append(button);
      } else if (data.questions.every((q) => q.status === 'correct')) {
        card.append(el('p', 'all-done', '🎉 You have finished every question in this practical.'));
      }
    } else if (change) {
      const start = question.startsFrom ? `a copy of ${question.startsFrom}` : 'an empty database';
      card.append(
        el(
          'p',
          'question-help muted small',
          `Work in your own workspace, ${question.database} (${start}). Run your statements; your tables are checked after every run. When they are right, press Submit to save them and go on.`,
        ),
      );
      if (question.workspaceProblem) card.append(el('p', 'verdict verdict-wrong', question.workspaceProblem));
      if (data.practical.paused) return;
      const resetButton = el('button', 'ghost', '↺ Reset tables to the start of this question');
      resetButton.type = 'button';
      resetButton.addEventListener('click', () => resetWorkspace(question, resetButton));
      card.append(resetButton);
    } else if (java) {
      card.append(javaTests(question));
      const compared = question.match === 'last-line' ? 'the last line your program prints' : 'everything your program prints';
      card.append(
        el(
          'p',
          'question-help muted small',
          `Write your program below and press Run tests: it runs on every input above and compares ${compared} with the right answer. When every test passes, press Submit to save it and go on.`,
        ),
      );
    } else {
      card.append(
        el('p', 'question-help muted small', 'Write your query below and press Run. When the result is right, press Submit to save it and go on.'),
      );
    }
  }

  // The inputs a Java question's program is run on, read-only.
  function javaTests(question) {
    const box = el('div', 'test-inputs');
    const inputs = question.testInputs ?? [];
    inputs.forEach((input, i) => {
      const item = el('div', 'test-input');
      item.append(el('span', 'test-input-label', `Test ${i + 1} input`));
      item.append(el('pre', input.trim() === '' ? 'muted' : '', input.trim() === '' ? '(no input)' : input.replace(/\n+$/, '')));
      box.append(item);
    });
    return box;
  }

  async function resetWorkspace(question, button) {
    if (!window.confirm(`Undo every change you made to the tables for question ${question.number}?`)) return;
    button.disabled = true;
    try {
      const result = await api('/api/workspace/reset', { method: 'POST', body: { questionId: question.id } });
      const block = el('article', 'run submitted');
      block.append(el('p', 'note', `Your tables are back to how they were at the start of question ${question.number}.`));
      output.prepend(block);
      checked = null;
      onWorkspaceReset(result.database);
      await refresh({ force: true });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        stop();
        onSessionEnded();
        return;
      }
      output.prepend(renderError('', error.message));
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) await refresh({ force: true });
    } finally {
      button.disabled = false;
      updateSubmit();
      focusEditor();
    }
  }

  function render() {
    if (!data.practical || data.questions.length === 0) {
      rail.hidden = true;
      card.hidden = true;
      rail.replaceChildren();
      card.replaceChildren();
      selectedId = null;
      checked = null;
      updateSubmit();
      onRender?.();
      return;
    }
    rail.hidden = false;
    renderRail();
    renderCard();
    updateSubmit();
    onRender?.();
  }

  // Shows another question in the same SQL box: what was typed for the old
  // question is kept, and the box gets what was typed for the new one.
  function select(questionId, { keepText = false } = {}) {
    const previous = selected();
    if (previous && previous.id === questionId) return;
    if (previous) drafts.set(previous.id, getSql());
    selectedId = questionId;
    checked = null;
    const question = selected();
    if (question && !keepText) setSql(drafts.get(question.id) ?? question.lastRun ?? starterFor?.(question) ?? '');
    if (question) onQuestionDatabase(question.database);
    render();
    focusEditor();
  }

  // Which practical runs, whether it is paused and which databases its
  // questions use. A change means the Database list may be out of date.
  function shape(next) {
    if (!next.practical) return '';
    return JSON.stringify([next.practical.id, Boolean(next.practical.paused), next.questions.map((q) => q.database ?? null)]);
  }

  // force: redraw even if nothing changed (after the student's own action).
  function apply(next, { force = false } = {}) {
    const text = JSON.stringify(next);
    if (text === lastText && !force) return;
    lastText = text;
    const nextShape = shape(next);
    const practicalChanged = nextShape !== lastShape;
    lastShape = nextShape;
    if (practicalChanged) onPracticalChanged?.();
    const runningNow = Boolean(next.practical && !next.practical.paused);
    if (runningNow && (next.practical.language ?? 'sql') !== page && onOtherPage) {
      stop();
      onOtherPage(next.practical.language);
      return;
    }
    onPracticalRunning?.(runningNow);
    data = next;
    const current = selected();
    if (current && !current.locked) {
      render();
      return;
    }
    const fallback = defaultQuestion();
    if (!fallback) {
      selectedId = null;
      render();
      return;
    }
    // On the first load, keep whatever is already typed in the box; an empty
    // box gets the last query run for the question.
    select(fallback.id, { keepText: selectedId === null && !isBlank(getSql()) });
  }

  async function refresh({ force = false } = {}) {
    try {
      apply(await api('/api/worksheet'), { force });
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

  // The open question a run should be checked against, or null. A question
  // that changes tables is finished once it is correct: later questions
  // carry on in the same workspace.
  function activeQuestion() {
    const question = selected();
    if (!question || question.locked) return null;
    if (question.kind === 'change' && question.status === 'correct') return null;
    return question;
  }

  // Called by the console after a checked run of the selected question.
  function runChecked(question, sql, verdict) {
    if (question.id !== selectedId) return;
    checked = verdict?.status === 'correct' ? { questionId: question.id, sql } : null;
    updateSubmit();
  }

  function textChanged() {
    if (checked) updateSubmit();
  }

  async function submit() {
    const question = selected();
    if (!question || !checked || submitting) return;
    const sql = checked.sql;
    submitting = true;
    submitButton.disabled = true;
    submitButton.classList.add('busy');
    try {
      const result = await api('/api/submit', { method: 'POST', body: { questionId: question.id, sql } });
      const status = result.verdict?.status;
      const block = el('article', 'run submitted');
      if (status === 'correct') {
        block.append(el('p', 'verdict verdict-correct', `✓ Question ${question.number} submitted`));
      } else {
        // The data changed between Run and Submit, or the teacher re-checked.
        const line = verdictLine(status, result.verdict?.reason, { java: page === 'java' });
        if (line) block.append(line);
      }
      output.prepend(block);
      checked = null;
      const next = await api('/api/worksheet');
      data = next;
      const following = data.questions.find((q) => q.number === question.number + 1 && !q.locked);
      if (status === 'correct' && following) select(following.id);
      else apply(next);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        stop();
        onSessionEnded();
        return;
      }
      output.prepend(renderError(sql, error.message));
      // The practical may have ended or the worksheet changed.
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) await refresh({ force: true });
    } finally {
      submitting = false;
      submitButton.disabled = false;
      submitButton.classList.remove('busy');
      updateSubmit();
      focusEditor();
    }
  }

  submitButton.addEventListener('click', submit);

  function onVisibility() {
    if (document.visibilityState === 'visible') refresh();
  }

  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, pollMs);
  }

  function start() {
    stop();
    refresh();
    schedule();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', refresh);
  }

  // Live updates connected: poll rarely, as a safety net. Disconnected:
  // poll often.
  function setLive(connected) {
    const next = connected ? POLL_SLOW_MS : POLL_FAST_MS;
    if (next === pollMs) return;
    pollMs = next;
    if (timer) schedule();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', refresh);
    lastText = '';
    lastShape = '';
    data = { practical: null, questions: [] };
    drafts.clear();
    render();
  }

  return {
    start,
    stop,
    // After the console's own action: always redraw.
    refresh: () => refresh({ force: true }),
    // A timer or a live hint: redraw only if something changed.
    poll: () => refresh(),
    setLive,
    activeQuestion,
    // The running practical as last loaded, or null.
    practical: () => data.practical,
    runChecked,
    textChanged,
  };
}
