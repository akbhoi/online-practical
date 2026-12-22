// Teacher page: practical sessions, worksheets, the live class view with the
// answer grid, each student's query history, the end-of-class CSV and the
// history storage settings. Every value is inserted with textContent.

import { api } from './api.js';
import { throttle } from './live.js';
import { createCodeBox } from './editor.js';
import { createQuestionImport } from './question-import.js';

// The live class view reloads by itself: at once (at most every 3 s) when
// live updates say a student did something, otherwise on this timer.
const POLL_MS = 15000;
const POLL_LIVE_MS = 60000;
const PROGRESS_THROTTLE_MS = 3000;
const STUCK_ERRORS = 3;
const IDLE_MINUTES = 10;
// Every Java question has exactly this many test inputs (java-check.js).
const JAVA_TESTS = 4;

const $ = (id) => document.getElementById(id);

// A highlighted code box (editor.js) in a div, for answers and starter code.
// Its label is not a form field's label, so clicking it focuses the box.
function codeBox(options) {
  const wrap = document.createElement('div');
  wrap.className = 'code-box';
  createCodeBox(wrap, options);
  return wrap;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function button(label, onClick, className = '') {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function option(value, label) {
  const node = document.createElement('option');
  node.value = String(value);
  node.textContent = label;
  return node;
}

// The gateway returns MySQL time text in IST ("2026-11-26 10:42:07.123").
function parseIst(value) {
  if (typeof value !== 'string' || value.length < 19) return null;
  const date = new Date(`${value.slice(0, 19).replace(' ', 'T')}+05:30`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function clock(value) {
  return typeof value === 'string' ? value.slice(11, 16) : '—';
}

// "2026-12-04 10:42" (a stopped practical may be resumed days later).
function dayClock(value) {
  return typeof value === 'string' ? `${value.slice(0, 10)} ${clock(value)}` : '—';
}

function minutesSince(value) {
  const date = parseIst(value);
  return date ? (Date.now() - date.getTime()) / 60000 : null;
}

function plural(count, word, many = `${word}s`) {
  return `${count} ${count === 1 ? word : many}`;
}

const ANSWER_MARKS = {
  correct: { text: '✓', className: 'mark-correct', title: 'Correct' },
  wrong: { text: '✗', className: 'mark-wrong', title: 'Wrong result' },
  error: { text: '!', className: 'mark-error', title: 'The query gave an error' },
};

// State of a student during a running practical, for the Status column.
function activityState(student, running) {
  if (student.queries === 0 && Object.keys(student.answers).length === 0) {
    return { label: 'Not started', className: 'state-idle' };
  }
  if (student.errorStreak >= STUCK_ERRORS) {
    return { label: `Stuck (${student.errorStreak} errors in a row)`, className: 'state-stuck' };
  }
  const idle = minutesSince(student.lastAt);
  if (running && idle !== null && idle >= IDLE_MINUTES) {
    return { label: `Idle ${Math.floor(idle)} min`, className: 'state-idle' };
  }
  return { label: running ? 'Working' : 'Took part', className: 'state-ok' };
}

export function createProgressPanel({ guarded, setStatus, practicalNames, classList = () => [], powerWarning = () => null }) {
  let sessions = [];
  // Practicals running now: one per class, or one for every student.
  let runningSessions = [];
  let classChosen = false; // the teacher picked a class for the next practical
  let selectedSessionId = null;
  let worksheets = [];
  let pollTimer = null;
  let liveConnected = false;
  let detailStudentId = null;
  let editing = null; // { id, title, questions: [...] } while the editor is open

  // ------------------------------------------------------------ sessions

  function classLabel(session) {
    return session.classId === null ? 'All classes' : (session.className ?? 'Deleted class');
  }

  function banner(session, stopped, ...buttons) {
    const box = el('div', stopped ? 'running-banner stopped' : 'running-banner');
    const text = el('div');
    const worksheet = session.worksheetTitle ? ` · Worksheet: ${session.worksheetTitle}` : ' · No worksheet';
    text.append(
      el('strong', '', `${stopped ? 'Stopped' : 'Running'} for ${classLabel(session)}: ${session.title}`),
      el(
        'div',
        'muted small',
        stopped
          ? `Started ${dayClock(session.startedAt)} · Stopped ${dayClock(session.endedAt)}${worksheet}. Students' work is kept; resume it to let them carry on.`
          : `Started ${dayClock(session.startedAt)}${worksheet}`,
      ),
    );
    const actions = el('div', 'banner-actions');
    actions.append(...buttons);
    box.append(text, actions);
    return box;
  }

  function renderRunning() {
    $('session-running-list').replaceChildren(
      ...runningSessions.map((running) => {
        const stop = button('■ Stop practical', () => stopSession(running, stop), 'danger');
        return banner(running, false, stop);
      }),
    );
  }

  // Resume and Delete for the practical picked under Show, once it is stopped.
  function renderStopped() {
    const session = sessions.find((s) => s.id === selectedSessionId);
    const box = $('session-stopped');
    if (!session || session.running) {
      box.replaceChildren();
      return;
    }
    const resume = button('▶ Resume practical', () => resumeSession(session, resume), 'primary');
    const remove = button('Delete practical', () => deleteSession(session, remove), 'danger');
    box.replaceChildren(banner(session, true, resume, remove));
  }

  function renderClassSelect() {
    const select = $('session-class');
    const previous = select.value;
    const busy = new Set(runningSessions.map((s) => s.classId));
    select.replaceChildren(
      ...classList().map((c) => option(c.id, `${c.name}${busy.has(c.id) ? ' (running)' : ''}`)),
      option('', `All classes${busy.has(null) ? ' (running)' : ''}`),
    );
    if (classChosen && [...select.options].some((o) => o.value === previous)) {
      select.value = previous;
    } else {
      // Until the teacher picks one, offer the first class with nothing running.
      const free = classList().find((c) => !busy.has(c.id));
      select.value = free ? String(free.id) : '';
    }
  }

  function renderSessionControls() {
    renderRunning();
    renderStopped();
    renderClassSelect();
    // A practical for every student runs on its own.
    $('session-start').hidden = runningSessions.some((s) => s.classId === null);
    const select = $('session-select');
    select.replaceChildren();
    if (sessions.length === 0) select.append(option('', 'No practicals yet'));
    for (const s of sessions) {
      const day = String(s.startedAt).slice(0, 10);
      select.append(option(s.id, `${s.running ? '● ' : ''}${day} ${clock(s.startedAt)} · ${classLabel(s)} · ${s.title}`));
    }
    if (selectedSessionId !== null) select.value = String(selectedSessionId);
    $('session-view').hidden = selectedSessionId === null;
  }

  function renderWorksheetSelect() {
    const select = $('session-worksheet');
    const previous = select.value;
    select.replaceChildren(option('', 'No worksheet (history only)'));
    for (const w of worksheets) select.append(option(w.id, `${w.title} (${plural(w.questions, 'question')})`));
    if ([...select.options].some((o) => o.value === previous)) select.value = previous;
  }

  async function loadSessions() {
    const data = await guarded('session-status', () => api('/api/teacher/sessions'));
    if (!data) return;
    sessions = data.sessions;
    runningSessions = Array.isArray(data.running) ? data.running : [data.running].filter(Boolean);
    if (selectedSessionId === null || !sessions.some((s) => s.id === selectedSessionId)) {
      selectedSessionId = runningSessions[0]?.id ?? sessions[0]?.id ?? null;
    }
    renderSessionControls();
    schedulePolling();
    await loadOverview();
  }

  async function startSession() {
    const powerProblem = powerWarning();
    if (powerProblem) {
      setStatus('session-status', powerProblem, 'bad');
      return;
    }
    const title = $('session-title').value.trim();
    if (title === '') {
      setStatus('session-status', 'Give the practical a title, for example "Practical 4: GROUP BY".', 'bad');
      $('session-title').focus();
      return;
    }
    const worksheetId = $('session-worksheet').value === '' ? null : Number($('session-worksheet').value);
    const classId = $('session-class').value === '' ? null : Number($('session-class').value);
    if (classId === null && classList().length > 0 &&
        !window.confirm('Start this practical for ALL classes? Every student will see it.')) {
      return;
    }
    $('session-start-button').disabled = true;
    setStatus('session-status', 'Starting… the worksheet answers are being checked.');
    hideDetails('session-errors');
    const started = await guarded('session-status', () =>
      api('/api/teacher/session/start', { method: 'POST', body: { title, worksheetId, classId } }),
      'session-errors',
    );
    $('session-start-button').disabled = false;
    if (!started) return;
    $('session-title').value = '';
    selectedSessionId = started.id;
    setStatus('session-status', `Practical started for ${classLabel(started)}. Its students see the worksheet within seconds.`, 'good');
    await loadSessions();
  }

  async function stopSession(running, stopButton) {
    if (!window.confirm(`Stop "${running.title}" for ${classLabel(running)}? Students can no longer check or submit answers. Their work is kept, and you can resume the practical later.`)) {
      return;
    }
    stopButton.disabled = true;
    const done = await guarded('session-status', () =>
      api('/api/teacher/session/end', { method: 'POST', body: { sessionId: running.id } }),
    );
    stopButton.disabled = false;
    if (!done) return;
    // Show the stopped practical, with its Resume and Delete buttons.
    select(running.id);
    setStatus('session-status', `Practical stopped for ${classLabel(running)}. Resume it below when the class is back, or download the CSV for your records.`, 'good');
    await loadSessions();
  }

  async function resumeSession(session, resumeButton) {
    const powerProblem = powerWarning();
    if (powerProblem) {
      setStatus('session-status', powerProblem, 'bad');
      return;
    }
    resumeButton.disabled = true;
    setStatus('session-status', 'Resuming… the worksheet answers are being checked.');
    hideDetails('session-errors');
    const done = await guarded(
      'session-status',
      () => api('/api/teacher/session/resume', { method: 'POST', body: { sessionId: session.id } }),
      'session-errors',
    );
    resumeButton.disabled = false;
    if (!done) return;
    setStatus('session-status', `Practical resumed for ${classLabel(session)}. Students carry on where they stopped within seconds.`, 'good');
    await loadSessions();
  }

  async function deleteSession(session, deleteButton) {
    if (!window.confirm(`Delete "${session.title}" for ${classLabel(session)}? Every student's answers and marks in it are deleted. This cannot be undone.`)) {
      return;
    }
    deleteButton.disabled = true;
    const done = await guarded('session-status', () =>
      api('/api/teacher/session/delete', { method: 'POST', body: { sessionId: session.id } }),
    );
    deleteButton.disabled = false;
    if (!done) return;
    if (selectedSessionId === session.id) select(null);
    setStatus('session-status', `Deleted "${session.title}".`, 'good');
    await loadSessions();
  }

  // Picks the practical shown below; an open student belongs to the old one.
  function select(sessionId) {
    if (sessionId === selectedSessionId) return;
    selectedSessionId = sessionId;
    detailStudentId = null;
    $('detail').hidden = true;
  }

  async function recheck() {
    if (selectedSessionId === null) return;
    $('session-recheck').disabled = true;
    setStatus('session-status', 'Checking every answer again…');
    hideDetails('session-errors');
    const done = await guarded(
      'session-status',
      () => api('/api/teacher/session/recheck', { method: 'POST', body: { sessionId: selectedSessionId } }),
      'session-errors',
    );
    $('session-recheck').disabled = false;
    if (!done) return;
    setStatus('session-status', `Checked ${plural(done.rechecked, 'answer')} again.`, 'good');
    await loadOverview();
  }

  async function exportCsv() {
    if (selectedSessionId === null) return;
    const data = await guarded('session-status', () =>
      api('/api/teacher/session/export', { method: 'POST', body: { sessionId: selectedSessionId } }),
    );
    if (!data) return;
    // A byte order mark makes Excel read the names as UTF-8.
    const blob = new Blob(['\ufeff', data.csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = el('a');
    link.href = url;
    link.download = data.filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ----------------------------------------------------------- overview

  function renderOverview(data) {
    const { running } = data.session;
    $('session-recheck').hidden = data.questions.length === 0;
    const head = $('overview-head');
    const headRow = el('tr');
    headRow.append(el('th', '', 'Username'), el('th', '', 'Name'), el('th', '', 'Status'), el('th', 'num', 'Queries'),
      el('th', 'num', 'Errors'), el('th', '', 'Last'));
    for (const q of data.questions) {
      const th = el('th', 'q', `Q${q.number}`);
      th.title = q.prompt;
      headRow.append(th);
    }
    if (data.questions.length > 0) headRow.append(el('th', 'num', 'Score'));
    head.replaceChildren(headRow);

    const counts = { started: 0, stuck: 0 };
    const answeredPerQuestion = new Map(data.questions.map((q) => [q.id, { correct: 0, answered: 0 }]));
    const body = $('overview-body');
    body.replaceChildren();
    for (const s of data.students) {
      const state = activityState(s, running);
      if (state.label !== 'Not started') counts.started += 1;
      if (state.className === 'state-stuck') counts.stuck += 1;
      const tr = el('tr', detailStudentId === s.studentId ? 'selected' : '');
      tr.dataset.studentId = s.studentId;
      tr.tabIndex = 0;
      tr.title = 'Show answers and history';
      const open = () => openDetail(s.studentId);
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      });
      const last = el('td', 'last-query');
      if (s.lastSql) {
        last.append(el('span', 'when', clock(s.lastAt)), el('code', s.lastOutcome === 'error' ? 'bad' : '', s.lastSql));
        if (s.lastOutcome === 'error' && s.lastError) last.title = s.lastError;
      } else {
        last.textContent = '—';
      }
      tr.append(
        el('td', '', s.username ?? s.roll),
        el('td', '', s.name ?? '—'),
        el('td', state.className, state.label),
        el('td', 'num', String(s.queries)),
        el('td', s.errors > 0 ? 'num bad' : 'num', String(s.errors)),
        last,
      );
      for (const q of data.questions) {
        const answer = s.answers[q.id];
        const td = el('td', 'q');
        if (answer) {
          const mark = ANSWER_MARKS[answer.status];
          td.className = `q ${mark.className}`;
          td.textContent = mark.text;
          td.title = `${mark.title} · ${plural(answer.attempts, 'attempt')} · ${clock(answer.submittedAt)}`;
          const stats = answeredPerQuestion.get(q.id);
          stats.answered += 1;
          if (answer.status === 'correct') stats.correct += 1;
        } else {
          td.textContent = '·';
          td.classList.add('muted');
          td.title = 'Not submitted';
        }
        tr.append(td);
      }
      if (data.questions.length > 0) tr.append(el('td', 'num', `${s.correct}/${data.questions.length}`));
      body.append(tr);
    }

    // Footer: how the class is doing on each question.
    const foot = $('overview-foot');
    foot.replaceChildren();
    if (data.questions.length > 0 && data.students.length > 0) {
      const tr = el('tr');
      const label = el('td', '', 'Correct / answered');
      label.colSpan = 6;
      tr.append(label);
      for (const q of data.questions) {
        const stats = answeredPerQuestion.get(q.id);
        tr.append(el('td', 'q small', `${stats.correct}/${stats.answered}`));
      }
      tr.append(el('td'));
      foot.append(tr);
    }

    const list = $('question-list');
    list.replaceChildren(
      ...data.questions.map((q) => {
        const li = el('li');
        const where = q.kind === 'java'
          ? ' · Java program'
          : q.kind === 'change' ? ` · changes tables, starting from ${q.database ?? 'an empty database'}` : ` in ${q.database}`;
        li.append(el('span', '', q.prompt), el('span', 'question-db', where));
        return li;
      }),
    );
    $('question-list-box').hidden = data.questions.length === 0;
    $('overview-summary').textContent = `${counts.started} of ${data.students.length} students have started${
      counts.stuck > 0 ? ` · ${counts.stuck} may be stuck` : ''
    }${running ? (liveConnected ? ' · updates live' : ` · refreshes every ${POLL_MS / 1000} s`) : ' · stopped'}`;
  }

  async function loadOverview() {
    if (selectedSessionId === null) return;
    const sessionId = selectedSessionId;
    const data = await guarded('overview-status', () =>
      api('/api/teacher/session/overview', { method: 'POST', body: { sessionId } }),
    );
    if (!data || sessionId !== selectedSessionId) return;
    setStatus('overview-status', '');
    renderOverview(data);
    if (detailStudentId !== null) await loadDetail(detailStudentId, { quiet: true });
  }

  function schedulePolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    if (runningSessions.some((s) => s.id === selectedSessionId)) {
      // Only while the page and the Practical session tab are on screen.
      pollTimer = setInterval(() => {
        if (overviewOnScreen()) loadOverview();
      }, liveConnected ? POLL_LIVE_MS : POLL_MS);
    }
  }

  function overviewOnScreen() {
    return document.visibilityState === 'visible' && !$('session-view').hidden && !$('session-view').closest('[data-tab]')?.hidden;
  }

  // Many students submitting at once cause one reload every 3 s at most.
  const progressChanged = throttle(() => {
    if (overviewOnScreen()) loadOverview();
  }, PROGRESS_THROTTLE_MS);

  // ------------------------------------------------------ student detail

  async function openDetail(studentId) {
    detailStudentId = studentId;
    for (const tr of $('overview-body').children) tr.classList.toggle('selected', tr.dataset.studentId === studentId);
    await loadDetail(studentId);
    $('detail').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function loadDetail(studentId, { quiet = false } = {}) {
    if (!quiet) setStatus('detail-status', 'Loading…');
    const data = await guarded('detail-status', () =>
      api('/api/teacher/student-activity', { method: 'POST', body: { sessionId: selectedSessionId, studentId } }),
    );
    if (!data || studentId !== detailStudentId) return;
    setStatus('detail-status', '');
    $('detail').hidden = false;
    const username = data.username ?? data.roll;
    $('detail-title').textContent = [data.name ?? username, data.className, data.name ? username : null]
      .filter(Boolean)
      .join(' · ');

    const answers = $('detail-answers');
    answers.replaceChildren();
    $('detail-answers-box').hidden = data.answers.length === 0;
    for (const a of data.answers) {
      const mark = ANSWER_MARKS[a.status];
      const item = el('li', 'answer');
      const top = el('div', 'answer-top');
      top.append(
        el('strong', '', `Q${a.number}`),
        el('span', mark.className, `${mark.text} ${mark.title}`),
        el('span', 'muted small', `${plural(a.attempts, 'attempt')} · last at ${clock(a.submittedAt)}`),
      );
      item.append(top, el('pre', 'sql', a.sql));
      if (a.reason) item.append(el('p', 'muted small', a.reason));
      answers.append(item);
    }

    const history = $('detail-history');
    history.replaceChildren();
    if (data.history.length === 0) {
      history.append(el('li', 'muted', 'No queries recorded.'));
    }
    for (const h of data.history) {
      const item = el('li', h.outcome === 'error' ? 'history-error' : '');
      const meta = el('div', 'history-meta');
      // Java and Python runs have no database; their text is the program.
      const where = { java: 'Java', python: 'Python' }[h.language] ?? h.database ?? '(none)';
      meta.append(el('span', '', String(h.ranAt).slice(0, 19)), el('span', 'mono', where));
      if (h.questionId !== null) meta.append(el('span', 'tag', 'answer'));
      if (h.outcome === 'error') meta.append(el('span', 'bad', 'error'));
      item.append(meta, el('pre', 'sql', h.sql));
      if (h.error) item.append(el('p', 'bad small', h.error));
      history.append(item);
    }
    $('detail-history-note').textContent = data.history.length >= 500 ? 'Showing the latest 500 queries.' : '';
  }

  function hideDetails(id) {
    $(id).hidden = true;
    $(id).replaceChildren();
  }

  // ---------------------------------------------------------- worksheets

  async function loadWorksheets() {
    const data = await guarded('worksheet-status', () => api('/api/teacher/worksheets'));
    if (!data) return;
    worksheets = data.worksheets;
    renderWorksheetSelect();
    const body = $('worksheet-list');
    body.replaceChildren();
    if (worksheets.length === 0) {
      const tr = el('tr');
      const td = el('td', 'muted', 'No worksheets yet. Press New worksheet.');
      td.colSpan = 3;
      tr.append(td);
      body.append(tr);
    }
    for (const w of worksheets) {
      const tr = el('tr');
      const actions = el('td', 'actions');
      actions.append(button('Edit', () => editWorksheet(w.id)), button('Delete', () => deleteWorksheet(w), 'danger'));
      const title = el('td', '', w.title);
      if (w.language === 'java') title.append(el('span', 'badge badge-change', 'Java'));
      tr.append(title, el('td', 'num', String(w.questions)), actions);
      body.append(tr);
    }
  }

  const isBlank = (q) => q.id === null && q.prompt.trim() === '' && q.referenceSql.trim() === '';

  // Questions from a file go after the ones already written; blank new
  // questions (the one a new worksheet starts with) are replaced.
  const importer = createQuestionImport({
    practicalNames,
    questionCount: () => (editing === null ? 0 : editing.questions.filter((q) => !isBlank(q)).length),
    onImport(questions, title) {
      if (editing === null) return;
      editing.title = $('worksheet-title').value;
      if (editing.title.trim() === '' && title) editing.title = title.slice(0, 200);
      editing.questions = [...editing.questions.filter((q) => !isBlank(q)), ...questions.map((q) => ({ id: null, ...q }))];
      renderEditor();
    },
  });

  function blankQuestion(kind = 'select') {
    if (kind === 'java') {
      return {
        id: null, kind, prompt: '', database: null, referenceSql: '', orderMatters: false,
        match: 'exact', tests: Array(JAVA_TESTS).fill(''), starter: null,
      };
    }
    const names = practicalNames();
    return { id: null, kind, prompt: '', database: names[0] ?? '', referenceSql: '', orderMatters: false };
  }

  // Adds an empty question of this kind. When the worksheet holds only the
  // untouched question a new worksheet starts with, that one is replaced, so
  // a Java worksheet does not begin with an empty SQL question.
  function addQuestion(kind) {
    if (editing.questions.length === 1 && isBlank(editing.questions[0]) && editing.questions[0].kind !== kind) {
      editing.questions = [];
    }
    editing.questions.push(blankQuestion(kind));
    renderEditor();
    $(`ws-prompt-${editing.questions.length - 1}`)?.focus();
  }

  function renderEditor() {
    const box = $('worksheet-editor');
    box.hidden = editing === null;
    if (editing === null) {
      importer.reset();
      return;
    }
    $('worksheet-editor-title').textContent = editing.id === null ? 'New worksheet' : 'Edit worksheet';
    $('worksheet-title').value = editing.title;
    const list = $('worksheet-questions');
    list.replaceChildren();
    const names = practicalNames();
    editing.questions.forEach((q, index) => {
      const item = el('li', 'ws-question');
      const head = el('div', 'row spread');
      head.append(el('strong', '', `Question ${index + 1}`));
      const tools = el('div', 'row');
      const up = button('↑', () => moveQuestion(index, -1), 'icon');
      up.disabled = index === 0;
      up.setAttribute('aria-label', 'Move up');
      const down = button('↓', () => moveQuestion(index, 1), 'icon');
      down.disabled = index === editing.questions.length - 1;
      down.setAttribute('aria-label', 'Move down');
      tools.append(up, down, button('Remove', () => removeQuestion(index), 'danger'));
      head.append(tools);

      const promptId = `ws-prompt-${index}`;
      const prompt = el('textarea');
      prompt.id = promptId;
      prompt.rows = 2;
      prompt.maxLength = 1000;
      prompt.value = q.prompt;
      prompt.placeholder = 'Display the names of employees who earn more than 50000.';
      prompt.addEventListener('input', () => {
        q.prompt = prompt.value;
      });
      prompt.classList.add('prose');

      const change = q.kind === 'change';
      const kindId = `ws-kind-${index}`;
      const kind = el('select');
      kind.id = kindId;
      kind.append(
        option('select', 'Students answer with one SELECT query'),
        option('change', 'Students change tables (CREATE, ALTER, INSERT, UPDATE, DELETE)'),
        option('java', 'Students write a Java program (its output is checked)'),
      );
      kind.value = q.kind ?? 'select';
      kind.addEventListener('change', () => {
        q.kind = kind.value;
        if (q.kind === 'select' && !q.database && names.length > 0) q.database = names[0];
        if (q.kind === 'java') {
          q.match ??= 'exact';
          q.tests ??= Array(JAVA_TESTS).fill('');
        }
        renderEditor();
      });

      const promptLabel = el('label', '', 'Question shown to students');
      promptLabel.htmlFor = promptId;
      const kindLabel = el('label', '', 'Type');
      kindLabel.htmlFor = kindId;
      if (q.kind === 'java') {
        prompt.placeholder = 'Write a program that reads a number n and prints its factorial as "Factorial = 120".';
        item.append(head, promptLabel, prompt, kindLabel, kind, ...javaFields(q, index));
        list.append(item);
        return;
      }

      const dbId = `ws-db-${index}`;
      const db = el('select');
      db.id = dbId;
      // A question added before any practical database existed gets the
      // first one as soon as there is one. A question that changes tables
      // may start from an empty database instead.
      if (!q.database && names.length > 0 && !change) q.database = names[0];
      const choices = new Set(names);
      if (q.database) choices.add(q.database);
      if (change) db.append(option('', '(empty database: students start with no tables)'));
      else if (choices.size === 0) db.append(option('', 'Create a practical database first'));
      for (const name of choices) db.append(option(name, name));
      db.value = q.database ?? '';
      db.addEventListener('change', () => {
        q.database = db.value;
      });

      const sqlId = `ws-sql-${index}`;
      const sql = codeBox({
        language: 'sql',
        id: sqlId,
        doc: q.referenceSql,
        minLines: change ? 4 : 3,
        placeholderText: change
          ? 'ALTER TABLE EMP ADD BONUS DECIMAL(8,2);\nUPDATE EMP SET BONUS = 5000 WHERE DEPTNO = 10;'
          : 'SELECT ENAME FROM EMP WHERE SAL > 50000;',
        onChange: (text) => {
          q.referenceSql = text;
        },
      });

      const orderLabel = el('label', 'switch-row small-switch');
      const order = el('input');
      order.type = 'checkbox';
      order.checked = q.orderMatters;
      order.addEventListener('change', () => {
        q.orderMatters = order.checked;
      });
      orderLabel.append(order, el('span', '', 'Row order matters (the question asks for ORDER BY)'));

      const dbLabel = el('label', '', change ? 'Students start from' : 'Database');
      dbLabel.htmlFor = dbId;
      const sqlLabel = el(
        'label',
        '',
        change
          ? 'Your answer statements (students see only the question)'
          : 'Your answer query (students see only the question)',
      );
      sqlLabel.htmlFor = sqlId;
      sqlLabel.addEventListener('click', () => $(sqlId)?.focus());
      item.append(head, promptLabel, prompt, kindLabel, kind, dbLabel, db, sqlLabel, sql);
      if (change) {
        item.append(
          el(
            'p',
            'muted small',
            'Each student works in their own copy of this database, so nothing they do touches it. They are correct when their tables (columns, types, NOT NULL, keys, defaults and rows) end up the same as after your statements. Questions that start from the same database carry on in the same copy, in order.',
          ),
        );
      } else {
        item.append(orderLabel);
      }
      if (q.referenceRows !== null && q.referenceRows !== undefined) {
        item.append(el('p', 'muted small', `The answer currently returns ${plural(q.referenceRows, 'row')}.`));
      }
      if (q.referenceTables !== null && q.referenceTables !== undefined) {
        item.append(el('p', 'muted small', `After your statements the database has ${plural(q.referenceTables, 'table')}.`));
      }
      list.append(item);
    });
  }

  // The parts of a Java question: the teacher's program, the starter code
  // students begin with, how outputs are compared and the four test inputs.
  // The program's output for each input is shown once the worksheet is saved.
  function javaFields(q, index) {
    const programId = `ws-java-${index}`;
    const program = codeBox({
      language: 'java',
      id: programId,
      doc: q.referenceSql,
      minLines: 8,
      placeholderText: 'import java.util.Scanner;\n\npublic class Factorial {\n    public static void main(String[] args) {\n        ...\n    }\n}',
      onChange: (text) => {
        q.referenceSql = text;
      },
    });
    const programLabel = el('label', '', 'Your answer program (students never see it)');
    programLabel.htmlFor = programId;
    programLabel.addEventListener('click', () => $(programId)?.focus());

    const starterId = `ws-starter-${index}`;
    const starter = codeBox({
      language: 'java',
      id: starterId,
      doc: q.starter ?? '',
      minLines: 6,
      placeholderText: 'import java.util.Scanner;\n\npublic class Factorial {\n    public static void main(String[] args) {\n        Scanner in = new Scanner(System.in);\n        // read n and print its factorial\n    }\n}',
      onChange: (text) => {
        q.starter = text;
      },
    });
    const starterLabel = el('label', '', 'Starter code students begin with (optional; blank gives a plain class with main)');
    starterLabel.htmlFor = starterId;
    starterLabel.addEventListener('click', () => $(starterId)?.focus());

    const matchId = `ws-match-${index}`;
    const match = el('select');
    match.id = matchId;
    match.append(
      option('exact', 'Exactly the same output, line by line'),
      option('last-line', 'Only the last line printed (prompts like "Enter n:" do not count)'),
    );
    match.value = q.match ?? 'exact';
    match.addEventListener('change', () => {
      q.match = match.value;
    });
    const matchLabel = el('label', '', 'Correct when the student program prints');
    matchLabel.htmlFor = matchId;

    const tests = el('div', 'java-tests');
    const inputs = Array.from({ length: JAVA_TESTS }, (_, t) => q.tests?.[t] ?? '');
    q.tests = inputs;
    inputs.forEach((value, t) => {
      const row = el('div', 'java-test-row');
      const inputId = `ws-test-${index}-${t}`;
      const label = el('label', '', `Test ${t + 1} input`);
      label.htmlFor = inputId;
      const box = el('textarea');
      box.id = inputId;
      box.rows = 2;
      box.spellcheck = false;
      box.classList.add('code');
      box.value = value;
      box.placeholder = t === 0 ? 'What the program reads, one value per line (leave empty if it reads nothing)' : '';
      box.addEventListener('input', () => {
        inputs[t] = box.value;
      });
      row.append(label, box);
      const expected = q.expectedOutputs?.[t];
      if (typeof expected === 'string' && q.savedTests?.[t] === value) {
        row.append(el('span', 'muted small', 'Your program prints:'), el('pre', 'java-output', expected === '' ? '(nothing)' : expected));
      }
      tests.append(row);
    });
    const help = el(
      'p',
      'muted small',
      `Students see the ${JAVA_TESTS} test inputs. Their program is run on each one and must print what yours prints. Any class name works. Spaces at the end of a line and blank lines at the end are ignored, and numbers may differ by up to 0.01 (12.5 matches 12.50). Students see what their own program printed, never your output.`,
    );
    return [programLabel, program, starterLabel, starter, matchLabel, match, tests, help];
  }

  function moveQuestion(index, delta) {
    const [q] = editing.questions.splice(index, 1);
    editing.questions.splice(index + delta, 0, q);
    renderEditor();
  }

  function removeQuestion(index) {
    const q = editing.questions[index];
    if (q.id !== null && !window.confirm('Remove this question? Answers students gave to it are deleted when you save.')) return;
    editing.questions.splice(index, 1);
    renderEditor();
  }

  function newWorksheet() {
    editing = { id: null, title: '', questions: [blankQuestion()] };
    importer.reset();
    hideDetails('worksheet-errors');
    setStatus('worksheet-status', '');
    renderEditor();
    $('worksheet-title').focus();
  }

  async function editWorksheet(id) {
    const data = await guarded('worksheet-status', () => api('/api/teacher/worksheet/get', { method: 'POST', body: { id } }));
    if (!data) return;
    // The test inputs as saved, so expected outputs show only for inputs
    // that have not been edited since.
    editing = { ...data, questions: data.questions.map((q) => ({ ...q, savedTests: q.tests ? [...q.tests] : null })) };
    importer.reset();
    hideDetails('worksheet-errors');
    setStatus('worksheet-status', '');
    renderEditor();
    $('worksheet-editor').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function saveWorksheet() {
    editing.title = $('worksheet-title').value;
    hideDetails('worksheet-errors');
    if (practicalNames().length === 0 && editing.questions.some((q) => q.kind === 'select')) {
      setStatus(
        'worksheet-status',
        'Create a practical database first (Practical databases tab), then pick it for each question.',
        'bad',
      );
      return;
    }
    const worksheet = {
      title: editing.title,
      questions: editing.questions.map((q) => ({
        id: q.id,
        kind: q.kind ?? 'select',
        prompt: q.prompt,
        database: q.kind === 'change' && !q.database ? null : q.database,
        referenceSql: q.referenceSql,
        orderMatters: q.kind === 'select' && q.orderMatters,
        ...(q.kind === 'java'
          ? { database: null, match: q.match ?? 'exact', tests: q.tests ?? Array(JAVA_TESTS).fill(''), starter: q.starter ?? null }
          : {}),
      })),
    };
    $('worksheet-save').disabled = true;
    setStatus('worksheet-status', 'Running the answers and saving…');
    hideDetails('worksheet-errors');
    const saved = await guarded(
      'worksheet-status',
      () => api('/api/teacher/worksheet/save', { method: 'POST', body: { id: editing.id, worksheet } }),
      'worksheet-errors',
    );
    $('worksheet-save').disabled = false;
    if (!saved) return;
    editing = null;
    renderEditor();
    setStatus('worksheet-status', `Saved "${saved.title}".`, 'good');
    await loadWorksheets();
    if (runningSessions.some((s) => s.worksheetId === saved.id)) await loadOverview();
  }

  async function deleteWorksheet(w) {
    if (!window.confirm(`Delete the worksheet "${w.title}"? Answers students gave to it are deleted too.`)) return;
    const done = await guarded('worksheet-status', () =>
      api('/api/teacher/worksheet/delete', { method: 'POST', body: { id: w.id } }),
    );
    if (!done) return;
    if (editing?.id === w.id) {
      editing = null;
      renderEditor();
    }
    setStatus('worksheet-status', `Deleted "${w.title}".`, 'good');
    await Promise.all([loadWorksheets(), loadSessions()]);
  }

  // ------------------------------------------------------------ history

  async function loadHistoryStats() {
    const data = await guarded('history-status', () => api('/api/teacher/history/stats'));
    if (!data) return;
    const size = data.bytes < 1024 * 1024 ? `${Math.max(1, Math.round(data.bytes / 1024))} KB` : `${(data.bytes / 1048576).toFixed(1)} MB`;
    $('history-stats').textContent = `${data.rows.toLocaleString('en-IN')} queries stored, using ${size}${
      data.oldest ? `, oldest from ${String(data.oldest).slice(0, 10)}` : ''
    }.`;
    $('history-days').value = String(data.retentionDays);
  }

  async function saveRetention() {
    const days = Number($('history-days').value);
    setStatus('history-status', 'Saving…');
    const saved = await guarded('history-status', () =>
      api('/api/teacher/history/retention', { method: 'POST', body: { days } }),
    );
    if (!saved) return;
    setStatus('history-status', `Saved. History older than ${plural(saved.days, 'day')} is deleted automatically (${plural(saved.purged, 'query', 'queries')} removed now).`, 'good');
    await loadHistoryStats();
  }

  async function clearHistory() {
    if (!window.confirm('Delete the query history of every student? Worksheet answers and marks are kept.')) return;
    const done = await guarded('history-status', () =>
      api('/api/teacher/history/clear', { method: 'POST', body: { confirm: true } }),
    );
    if (!done) return;
    setStatus('history-status', `Deleted ${plural(done.deleted, 'query', 'queries')}.`, 'good');
    await Promise.all([loadHistoryStats(), loadOverview()]);
  }

  // -------------------------------------------------------------- wiring

  $('session-start-button').addEventListener('click', startSession);
  $('session-class').addEventListener('change', () => {
    classChosen = true;
  });
  $('session-recheck').addEventListener('click', recheck);
  $('session-export').addEventListener('click', exportCsv);
  $('session-refresh').addEventListener('click', loadSessions);
  $('session-select').addEventListener('change', async () => {
    select($('session-select').value === '' ? null : Number($('session-select').value));
    renderSessionControls();
    schedulePolling();
    await loadOverview();
  });
  $('detail-close').addEventListener('click', () => {
    detailStudentId = null;
    $('detail').hidden = true;
    for (const tr of $('overview-body').children) tr.classList.remove('selected');
  });
  $('worksheet-new').addEventListener('click', newWorksheet);
  $('worksheet-import-new').addEventListener('click', () => {
    newWorksheet();
    importer.choose();
  });
  $('worksheet-title').addEventListener('input', () => {
    if (editing !== null) editing.title = $('worksheet-title').value;
  });
  $('worksheet-add-question').addEventListener('click', () => addQuestion('select'));
  $('worksheet-add-java').addEventListener('click', () => addQuestion('java'));
  $('worksheet-save').addEventListener('click', saveWorksheet);
  $('worksheet-cancel').addEventListener('click', () => {
    editing = null;
    renderEditor();
  });
  $('history-save').addEventListener('click', saveRetention);
  $('history-clear').addEventListener('click', clearHistory);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && pollTimer && !$('session-view').closest('[data-tab]')?.hidden) {
      loadOverview();
    }
  });

  return {
    async load() {
      await loadWorksheets();
      await Promise.all([loadSessions(), loadHistoryStats()]);
    },
    // A tab was opened: reload what it shows.
    tabOpened(tab) {
      if (tab === 'progress') loadSessions();
      if (tab === 'worksheets') loadWorksheets();
      if (tab === 'settings') loadHistoryStats();
    },
    stop() {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    },
    // A live-update hint (live.js) for this panel.
    hint(topic) {
      if (topic === 'sessions') loadSessions();
      else if (topic === 'progress') progressChanged();
      else if (topic === 'worksheets') loadWorksheets();
      else if (topic === 'history' && document.activeElement !== $('history-days')) loadHistoryStats();
    },
    // Live updates (dis)connected: poll the class view less (more) often.
    setLive(connected) {
      if (connected === liveConnected) return;
      liveConnected = connected;
      schedulePolling();
    },
    // Live updates came back after a gap: hints may have been missed.
    async reloadAll() {
      await loadWorksheets();
      await loadSessions();
    },
    // The classes changed: refresh the class choice for a new practical.
    classesChanged() {
      renderClassSelect();
    },
    // The list of practical databases changed: refresh the editor's choices.
    practicalsChanged() {
      if (editing !== null) renderEditor();
      importer.practicalsChanged();
    },
  };
}
