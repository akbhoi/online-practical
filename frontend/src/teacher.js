import './styles.css';
import { api, ApiError } from './api.js';
import { fillDatabaseSelect } from './database-picker.js';
import { createEditor, showModifierKeys } from './editor.js';
import { createHistory } from './history.js';
import { setupTabs } from './teacher-tabs.js';
import { renderFailure, renderRun } from './render.js';
import { createPowerControl } from './teacher-power.js';
import { createProgressPanel } from './teacher-progress.js';
import { mountTurnstile } from './turnstile.js';

const $ = (id) => document.getElementById(id);
const views = { loading: $('loading-view'), login: $('login-view'), panel: $('panel-view') };
let currentIp = '';
let editor = null;
let teacherHistory = null;
let running = false;
// Database the teacher's next run uses (null: none) and the practical
// databases that exist.
let currentDatabase = null;
let practicalNames = [];
// The login form's Turnstile widget, rendered the first time the form shows.
let humanCheck = null;
let humanCheckLoading = false;

function show(name) {
  for (const [key, view] of Object.entries(views)) view.hidden = key !== name;
  $('who').hidden = name !== 'panel';
}

function setStatus(id, message, kind = '') {
  const node = $(id);
  node.textContent = message;
  node.className = `status ${kind}`;
}

function showLogin(message) {
  progress.stop();
  power.setLoggedIn(false);
  editor = null;
  $('editor').replaceChildren();
  $('output').replaceChildren();
  show('login');
  $('login-error').hidden = !message;
  $('login-error').textContent = message ?? '';
  $('password').focus();
  prepareHumanCheck();
}

// Log in stays disabled until Turnstile has a token for this attempt.
function prepareHumanCheck() {
  if (humanCheck) {
    humanCheck.reset();
    return;
  }
  if (humanCheckLoading) return;
  humanCheckLoading = true;
  $('login-submit').disabled = true;
  mountTurnstile($('turnstile'), {
    action: 'teacher-login',
    onChange: (ready) => {
      $('login-submit').disabled = !ready;
    },
  })
    .then((check) => {
      humanCheck = check;
    })
    .catch((error) => {
      console.error('Turnstile failed to load', error);
      showLoginError(error.message);
    })
    .finally(() => {
      humanCheckLoading = false;
    });
}

// Every action goes through here so an expired session sends the teacher
// back to the login form instead of showing a confusing error.
// detailsId names a list that shows the gateway's per-line problems.
async function guarded(statusId, action, detailsId) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your session has ended. Please log in again.');
      return undefined;
    }
    setStatus(statusId, error.message, 'bad');
    if (detailsId && error.details?.length) {
      const list = $(detailsId);
      list.replaceChildren(
        ...error.details.map((detail) => {
          const li = document.createElement('li');
          li.textContent = detail;
          return li;
        }),
      );
      list.hidden = false;
    }
    return undefined;
  }
}

const progress = createProgressPanel({
  guarded,
  setStatus,
  practicalNames: () => practicalNames,
  powerWarning: () => power.notReadyMessage(),
});

const power = createPowerControl({
  onSessionEnded: () => showLogin('Your session has ended. Please log in again.'),
  // The VM finished starting: reload the panel, whose lists failed to load
  // while it was off.
  onReady: async () => {
    if (!views.panel.hidden) {
      setStatus('session-status', 'The lab server is on.', 'good');
      await Promise.all([loadSettings(), loadStudents(), loadPracticals()]);
      await progress.load();
    }
  },
});

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(value) {
  if (!value) return '—';
  // The gateway returns MySQL DATETIME text in the server's time zone (IST).
  return value.slice(0, 16);
}

function cell(text, className = '') {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function renderStudents({ students, quotaBytes }) {
  const body = $('students');
  body.replaceChildren();
  $('student-count').textContent = `(${students.length})`;
  $('tab-student-count').textContent = `(${students.length})`;
  if (students.length === 0) {
    const tr = document.createElement('tr');
    const td = cell('No students yet. Import a CSV above.', 'muted');
    td.colSpan = 7;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const student of students) {
    const tr = document.createElement('tr');
    const storage = cell(formatBytes(student.storageBytes), student.storageBytes > quotaBytes ? 'bad' : '');
    const actions = document.createElement('td');
    actions.className = 'actions';
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.textContent = 'Reset';
    reset.addEventListener('click', () => resetStudent(student.roll, reset));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'danger';
    remove.textContent = 'Delete';
    remove.addEventListener('click', () => deleteStudent(student.roll, remove));
    actions.append(reset, remove);
    tr.append(
      cell(student.roll),
      cell(student.name ?? '—'),
      cell(student.database, 'mono'),
      storage,
      cell(formatTime(student.lastLoginAt)),
      cell(formatTime(student.lastResetAt)),
      actions,
    );
    body.append(tr);
  }
}

async function loadStudents() {
  setStatus('students-status', 'Loading…');
  const data = await guarded('students-status', () => api('/api/teacher/students'));
  if (!data) return;
  renderStudents(data);
  setStatus('students-status', '');
}

async function resetStudent(roll, button) {
  if (!window.confirm(`Reset the database of roll ${roll}? All their tables and extra databases are deleted.`)) return;
  button.disabled = true;
  setStatus('students-status', `Resetting ${roll}…`);
  const done = await guarded('students-status', () => api('/api/teacher/reset', { method: 'POST', body: { roll } }));
  button.disabled = false;
  if (done) {
    setStatus('students-status', `Reset ${roll}.`, 'good');
    await loadStudents();
    setStatus('students-status', `Reset ${roll}.`, 'good');
  }
}

async function deleteStudent(roll, button) {
  if (!window.confirm(`Delete roll ${roll}? Their login and all their databases are removed permanently.`)) return;
  button.disabled = true;
  const done = await guarded('students-status', () => api('/api/teacher/delete', { method: 'POST', body: { roll } }));
  button.disabled = false;
  if (done) {
    await loadStudents();
    setStatus('students-status', `Deleted ${roll}.`, 'good');
  }
}

async function loadSettings() {
  const settings = await guarded('settings-status', () => api('/api/teacher/settings'));
  if (!settings) return;
  $('restrict').checked = settings.restrictToAllowedNetworks;
  $('ranges').value = settings.allowedRanges.map((r) => r.replace(/\/(32|128)$/, '')).join('\n');
}

async function saveSettings() {
  const policy = {
    restrictToAllowedNetworks: $('restrict').checked,
    allowedRanges: $('ranges').value.split(/[\s,]+/).filter(Boolean),
  };
  setStatus('settings-status', 'Saving…');
  const saved = await guarded('settings-status', () =>
    api('/api/teacher/settings', { method: 'POST', body: { policy } }),
  );
  if (!saved) return;
  $('ranges').value = saved.allowedRanges.map((r) => r.replace(/\/(32|128)$/, '')).join('\n');
  setStatus(
    'settings-status',
    saved.restrictToAllowedNetworks ? 'Saved. Only the listed networks can use the console.' : 'Saved. Students can use the console from anywhere.',
    'good',
  );
}

async function importCsv() {
  const file = $('csv-file').files[0];
  $('import-errors').hidden = true;
  if (!file) {
    setStatus('import-status', 'Choose a CSV file first.', 'bad');
    return;
  }
  if (file.size > 256 * 1024) {
    setStatus('import-status', 'That file is too large for a class list (over 256 KB).', 'bad');
    return;
  }
  const csv = await file.text();
  $('import').disabled = true;
  setStatus('import-status', 'Importing… this takes a few seconds per 10 students.');
  try {
    const result = await api('/api/teacher/import', { method: 'POST', body: { csv } });
    setStatus('import-status', `Done: ${result.created} added, ${result.updated} updated.`, 'good');
    $('csv-file').value = '';
    await loadStudents();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your session has ended. Please log in again.');
      return;
    }
    setStatus('import-status', error.message, 'bad');
    if (error.details?.length) {
      const list = $('import-errors');
      list.replaceChildren(
        ...error.details.map((detail) => {
          const li = document.createElement('li');
          li.textContent = detail;
          return li;
        }),
      );
      list.hidden = false;
    }
  } finally {
    $('import').disabled = false;
  }
}

function setDatabase(database) {
  currentDatabase = database;
  $('prompt').textContent = `mysql [${database ?? '(none)'}]>`;
  fillDatabaseSelect($('database'), [{ label: 'Practical databases', names: practicalNames }], database);
}

function renderPracticals(databases) {
  const body = $('practicals');
  body.replaceChildren();
  $('practical-count').textContent = `(${databases.length})`;
  if (databases.length === 0) {
    const tr = document.createElement('tr');
    const td = cell('No practical databases yet. Create one with the SQL box below.', 'muted');
    td.colSpan = 2;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const database of databases) {
    const tables = database.tables.length === 0
      ? 'no tables yet'
      : database.tables.map((t) => (t.view ? `${t.name} (view)` : `${t.name} (${t.rows ?? '?'})`)).join(', ');
    const tr = document.createElement('tr');
    tr.append(cell(database.name), cell(tables, database.tables.length === 0 ? 'muted' : ''));
    body.append(tr);
  }
}

async function loadPracticals() {
  setStatus('practicals-status', 'Loading…');
  const data = await guarded('practicals-status', () => api('/api/teacher/practicals'));
  if (!data) return;
  renderPracticals(data.databases);
  practicalNames = data.databases.map((d) => d.name);
  setDatabase(currentDatabase);
  progress.practicalsChanged();
  setStatus('practicals-status', '');
}

async function runSql(sql) {
  if (running || !editor) return;
  if (sql.trim() === '') {
    editor.focus();
    return;
  }
  running = true;
  $('run').disabled = true;
  $('run').classList.add('busy');
  teacherHistory.add(sql);
  try {
    const result = await api('/api/teacher/query', { method: 'POST', body: { sql, database: currentDatabase ?? undefined } });
    $('output').prepend(renderRun({ sql, results: result.results }));
    if (result.database !== undefined) setDatabase(result.database);
    // Keep the script in the box if anything failed so it can be fixed and run again.
    if (result.results.every((r) => r.kind !== 'error' && r.kind !== 'note')) editor.setText('');
    await loadPracticals();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your session has ended. Please log in again.');
      return;
    }
    $('output').prepend(renderFailure(sql, error.message));
  } finally {
    running = false;
    $('run').disabled = false;
    $('run').classList.remove('busy');
    editor?.focus();
  }
}

function startEditor() {
  $('editor').replaceChildren();
  $('output').replaceChildren();
  teacherHistory = createHistory('teacher');
  editor = createEditor($('editor'), {
    onRun: runSql,
    history: teacherHistory,
    placeholderText: 'CREATE DATABASE prac_school; USE prac_school; CREATE TABLE ...',
  });
  setDatabase(null);
}

async function openPanel(me) {
  currentIp = me.ip;
  power.setLoggedIn(true);
  $('my-ip').textContent = currentIp ? `This computer's public IP right now: ${currentIp}` : '';
  show('panel');
  startEditor();
  await Promise.all([loadSettings(), loadStudents(), loadPracticals()]);
  await progress.load();
}

// Opening a tab reloads what it shows, so lists are current after switching.
// The panel's first load (openPanel) happens before any switch.
let panelLoaded = false;
setupTabs({
  nav: $('tabs'),
  panel: $('panel-view'),
  onChange: (tab) => {
    if (!panelLoaded) {
      panelLoaded = true;
      return;
    }
    if (tab === 'students') loadStudents();
    if (tab === 'practicals') {
      loadPracticals();
      // The SQL box was measured while hidden; let CodeMirror re-measure.
      editor?.view.requestMeasure();
    }
    if (tab === 'settings') loadSettings();
    progress.tabOpened(tab);
  },
});

function showLoginError(message) {
  $('login-error').textContent = message;
  $('login-error').hidden = false;
}

async function logIn(password) {
  const turnstileToken = humanCheck?.token() ?? '';
  if (turnstileToken === '') {
    showLoginError('Wait for the "verify you are human" check to finish, then log in.');
    return;
  }
  $('login-submit').disabled = true;
  $('login-error').hidden = true;
  try {
    await api('/api/teacher/login', { method: 'POST', body: { password, turnstileToken } });
    $('password').value = '';
    await openPanel(await api('/api/teacher/me'));
  } catch (error) {
    showLoginError(error.message);
  } finally {
    // The token is used up either way; the widget fetches a new one and
    // enables Log in again.
    humanCheck.reset();
  }
}

$('login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  logIn($('password').value);
});

$('logout').addEventListener('click', async () => {
  try {
    await api('/api/teacher/logout', { method: 'POST', body: {} });
  } catch (error) {
    console.error('Logout request failed', error);
  }
  showLogin();
});

$('add-my-ip').addEventListener('click', () => {
  if (!currentIp) return;
  const lines = $('ranges').value.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.includes(currentIp)) lines.push(currentIp);
  $('ranges').value = lines.join('\n');
});
$('save-settings').addEventListener('click', saveSettings);
$('import').addEventListener('click', importCsv);
$('refresh').addEventListener('click', loadStudents);
$('refresh-practicals').addEventListener('click', loadPracticals);
$('run').addEventListener('click', () => editor && runSql(editor.getText()));
$('clear').addEventListener('click', () => {
  $('output').replaceChildren();
  editor?.focus();
});
$('database').addEventListener('change', () => {
  currentDatabase = $('database').value || null;
  $('prompt').textContent = `mysql [${currentDatabase ?? '(none)'}]>`;
});
$('reset-all').addEventListener('click', async () => {
  if (!window.confirm('Reset EVERY student database to empty? All student work is lost.')) return;
  $('reset-all').disabled = true;
  setStatus('students-status', 'Resetting all students… this can take a minute.');
  const done = await guarded('students-status', () => api('/api/teacher/reset', { method: 'POST', body: { all: true } }));
  $('reset-all').disabled = false;
  if (done) {
    await loadStudents();
    setStatus('students-status', `Reset ${done.reset} students.`, 'good');
  }
});

async function init() {
  try {
    await openPanel(await api('/api/teacher/me'));
  } catch (error) {
    showLogin(error instanceof ApiError && error.status === 401 ? undefined : error.message);
  }
}

showModifierKeys();
power.refresh();
init();
