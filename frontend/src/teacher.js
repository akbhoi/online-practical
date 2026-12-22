import './styles.css';
import { api, API_BASE, ApiError } from './api.js';
import { fillDatabaseSelect } from './database-picker.js';
import { createEditor, showModifierKeys } from './editor.js';
import { createHistory } from './history.js';
import { connectLive } from './live.js';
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
// Classes and students as last loaded, the class filter of the Students list
// ('' every class, 'none' students without a class, or a class id) and the
// student open in the editor.
let classes = [];
// Students whose data one new season request deletes.
const SEASON_BATCH = 5;
let seasonBusy = false;
let students = [];
let classFilter = '';
let editingStudent = null;
// Storage above this many bytes is shown in red.
let quotaBytes = Infinity;
// The live-update socket while the panel is open (live.js), and the timer
// that reloads the open list when live updates are not connected.
let live = null;
let fallbackTimer = null;
const FALLBACK_POLL_MS = 30000;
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
  stopLive();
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
  classList: () => classes,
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

function option(value, label) {
  const node = document.createElement('option');
  node.value = String(value);
  node.textContent = label;
  return node;
}

function actionButton(label, onClick, className = '') {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  if (className) node.className = className;
  node.addEventListener('click', onClick);
  return node;
}

function showDetails(listId, details) {
  const list = $(listId);
  list.replaceChildren(
    ...(details ?? []).map((detail) => {
      const li = document.createElement('li');
      li.textContent = detail;
      return li;
    }),
  );
  list.hidden = !details?.length;
}

function filteredStudents() {
  if (classFilter === '') return students;
  if (classFilter === 'none') return students.filter((s) => s.classId === null);
  return students.filter((s) => s.classId === Number(classFilter));
}

function filterLabel() {
  if (classFilter === '') return 'every class';
  if (classFilter === 'none') return 'students with no class';
  return classes.find((c) => c.id === Number(classFilter))?.name ?? 'this class';
}

function renderClassFilter(unassigned) {
  const select = $('student-class-filter');
  select.replaceChildren(option('', `All classes (${students.length})`));
  for (const c of classes) select.append(option(c.id, `${c.name} (${c.students})`));
  select.append(option('none', `No class (${unassigned})`));
  if (![...select.options].some((o) => o.value === classFilter)) classFilter = '';
  select.value = classFilter;
}

function renderClasses() {
  const body = $('classes');
  body.replaceChildren();
  $('class-count').textContent = `(${classes.length})`;
  if (classes.length === 0) {
    const tr = document.createElement('tr');
    const td = cell('No classes yet. Add one above, or give a class column in the CSV.', 'muted');
    td.colSpan = 3;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const c of classes) {
    const tr = document.createElement('tr');
    const actions = document.createElement('td');
    actions.className = 'actions';
    actions.append(
      actionButton('Show students', () => {
        classFilter = String(c.id);
        $('student-class-filter').value = classFilter;
        renderStudentRows();
      }),
      actionButton('Rename', () => renameClass(c)),
      actionButton('Delete', () => deleteClass(c), 'danger'),
    );
    if (c.students > 0) actions.lastChild.disabled = true;
    actions.lastChild.title = c.students > 0 ? 'Move or delete its students first' : '';
    tr.append(cell(c.name), cell(String(c.students)), actions);
    body.append(tr);
  }
}

function renderSeasonClasses() {
  const select = $('season-class');
  const previous = select.value;
  select.replaceChildren(option('', 'Choose…'), option('all', `All students (${students.length})`));
  for (const c of classes) select.append(option(c.id, `${c.name} (${c.students})`));
  const unassigned = students.filter((s) => s.classId === null).length;
  if (unassigned > 0) select.append(option('none', `No class (${unassigned})`));
  if ([...select.options].some((o) => o.value === previous)) select.value = previous;
  updateSeasonButton();
}

function updateSeasonButton() {
  $('season-reset').disabled = seasonBusy || $('season-class').value === '' || $('season-confirm').value.trim() !== 'DELETE';
}

// Deletes the data of every student of the chosen class, a few at a time so
// no request runs too long. If it stops half way it can be run again.
async function resetSeason() {
  const choice = $('season-class').value;
  const label = $('season-class').selectedOptions[0].textContent;
  const inScope = (classId) => choice === 'all' || classId === (choice === 'none' ? null : Number(choice));
  seasonBusy = true;
  updateSeasonButton();
  try {
    setStatus('season-status', 'Checking…');
    const current = await guarded('season-status', async () => ({
      ...(await api('/api/teacher/students')),
      running: (await api('/api/teacher/sessions')).running,
    }));
    if (!current) return;
    // Checked for the whole choice first, so it does not stop half way.
    const busy = current.running.find((s) => s.classId === null || inScope(s.classId));
    if (busy) {
      setStatus('season-status', `"${busy.title}" is running for ${busy.className ?? 'all classes'}. Stop it first.`, 'bad');
      return;
    }
    const ids = current.students.filter((s) => inScope(s.classId)).map((s) => s.studentId);
    if (ids.length === 0) {
      setStatus('season-status', 'There are no students to reset.', 'bad');
      return;
    }
    if (!window.confirm(`Delete all data of ${label}? Tables, answers, marks, history and names are deleted for good. Usernames and passwords stay.`)) {
      setStatus('season-status', '');
      return;
    }
    for (let done = 0; done < ids.length; done += SEASON_BATCH) {
      setStatus('season-status', `Deleting… ${done} of ${ids.length} students done. Keep this page open.`);
      const result = await guarded('season-status', () =>
        api('/api/teacher/season/reset', { method: 'POST', body: { studentIds: ids.slice(done, done + SEASON_BATCH) } }),
      );
      if (!result) {
        const reason = $('season-status').textContent;
        setStatus('season-status', `${reason} ${done} of ${ids.length} students were done; press the button again to finish.`, 'bad');
        return;
      }
    }
    $('season-confirm').value = '';
    setStatus('season-status', `Ready for the new season: data of ${ids.length} ${ids.length === 1 ? 'student' : 'students'} deleted.`, 'good');
    await loadStudents({ quiet: true });
  } finally {
    seasonBusy = false;
    updateSeasonButton();
  }
}

function renderStudentRows() {
  const body = $('students');
  body.replaceChildren();
  const shown = filteredStudents();
  $('student-count').textContent = classFilter === '' ? `(${students.length})` : `(${shown.length} of ${students.length})`;
  $('reset-all').textContent = classFilter === '' ? 'Reset all databases' : `Reset databases of ${filterLabel()}`;
  $('reset-all').disabled = shown.length === 0;
  if (shown.length === 0) {
    const tr = document.createElement('tr');
    const td = cell(students.length === 0 ? 'No students yet. Import a CSV above.' : 'No students in this class.', 'muted');
    td.colSpan = 8;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const student of shown) {
    const tr = document.createElement('tr');
    if (editingStudent?.studentId === student.studentId) tr.className = 'selected';
    const storage = cell(formatBytes(student.storageBytes), student.storageBytes > quotaBytes ? 'bad' : '');
    const actions = document.createElement('td');
    actions.className = 'actions';
    const reset = actionButton('Reset', () => resetStudent(student, reset));
    const remove = actionButton('Delete', () => deleteStudent(student, remove), 'danger');
    actions.append(actionButton('Edit', () => openStudentEditor(student)), reset, remove);
    tr.append(
      cell(student.username),
      cell(student.name ?? 'Asked at next login', student.name ? '' : 'muted'),
      cell(student.className ?? '—', student.className ? '' : 'muted'),
      cell(student.database, 'mono'),
      storage,
      cell(formatTime(student.lastLoginAt)),
      cell(formatTime(student.lastResetAt)),
      actions,
    );
    body.append(tr);
  }
}

// quiet: a reload the teacher did not ask for, so a student being edited
// keeps what the teacher has typed.
function renderStudents(data, { quiet = false } = {}) {
  students = data.students;
  classes = data.classes;
  quotaBytes = data.quotaBytes;
  $('tab-student-count').textContent = `(${students.length})`;
  renderClasses();
  renderClassFilter(data.unassigned);
  renderStudentRows();
  progress.classesChanged();
  renderSeasonClasses();
  if (editingStudent) {
    const fresh = students.find((s) => s.studentId === editingStudent.studentId);
    if (!fresh) closeStudentEditor();
    else if (quiet) editingStudent = fresh;
    else fillStudentEditor(fresh);
  }
}

async function loadStudents({ quiet = false } = {}) {
  if (!quiet) setStatus('students-status', 'Loading…');
  const data = await guarded('students-status', () => api('/api/teacher/students'));
  if (!data) return;
  renderStudents(data, { quiet });
  if (!quiet) setStatus('students-status', '');
}

async function addClass() {
  const name = $('class-name').value.trim();
  if (name === '') {
    setStatus('classes-status', 'Type the class name first, for example XII A.', 'bad');
    $('class-name').focus();
    return;
  }
  $('class-add').disabled = true;
  const saved = await guarded('classes-status', () => api('/api/teacher/class/save', { method: 'POST', body: { name } }));
  $('class-add').disabled = false;
  if (!saved) return;
  $('class-name').value = '';
  await loadStudents();
  setStatus('classes-status', `Added ${saved.class.name}.`, 'good');
}

async function renameClass(c) {
  const name = window.prompt(`New name for ${c.name}`, c.name);
  if (name === null || name.trim() === '' || name.trim() === c.name) return;
  const saved = await guarded('classes-status', () =>
    api('/api/teacher/class/save', { method: 'POST', body: { id: c.id, name } }),
  );
  if (!saved) return;
  await loadStudents();
  setStatus('classes-status', `Renamed ${c.name} to ${saved.class.name}.`, 'good');
}

async function deleteClass(c) {
  if (!window.confirm(`Delete the class ${c.name}? Its past practicals keep the name.`)) return;
  const done = await guarded('classes-status', () => api('/api/teacher/class/delete', { method: 'POST', body: { id: c.id } }));
  if (!done) return;
  if (classFilter === String(c.id)) classFilter = '';
  await loadStudents();
  setStatus('classes-status', `Deleted ${c.name}.`, 'good');
}

function fillStudentEditor(student) {
  editingStudent = student;
  $('student-editor-title').textContent = `Edit ${student.name ?? student.username}`;
  $('edit-username').value = student.username;
  $('edit-name').value = student.name ?? '';
  const select = $('edit-class');
  select.replaceChildren(option('', 'No class'), ...classes.map((c) => option(c.id, c.name)));
  select.value = student.classId === null ? '' : String(student.classId);
}

function openStudentEditor(student) {
  fillStudentEditor(student);
  $('edit-password').value = '';
  setStatus('student-editor-status', '');
  $('student-editor').hidden = false;
  renderStudentRows();
  $('student-editor').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  $('edit-username').focus();
}

function closeStudentEditor() {
  editingStudent = null;
  $('student-editor').hidden = true;
  $('edit-password').value = '';
  renderStudentRows();
}

// Sends only what the teacher changed.
async function saveStudent() {
  const student = editingStudent;
  if (!student) return;
  const changes = {};
  const username = $('edit-username').value.trim();
  if (username !== student.username) changes.username = username;
  const name = $('edit-name').value.trim().replace(/\s+/g, ' ');
  if (name !== (student.name ?? '')) changes.name = name === '' ? null : name;
  const classId = $('edit-class').value === '' ? null : Number($('edit-class').value);
  if (classId !== student.classId) changes.classId = classId;
  const password = $('edit-password').value;
  if (password !== '') changes.password = password;
  if (Object.keys(changes).length === 0) {
    setStatus('student-editor-status', 'Nothing changed.');
    return;
  }
  if (changes.name === null && !window.confirm(`Clear the name of ${student.username}? They will be asked for it at their next login.`)) {
    return;
  }
  $('student-save').disabled = true;
  setStatus('student-editor-status', 'Saving…');
  const saved = await guarded('student-editor-status', () =>
    api('/api/teacher/student/update', { method: 'POST', body: { studentId: student.studentId, changes } }),
  );
  $('student-save').disabled = false;
  if (!saved) return;
  const loggedOut = changes.username !== undefined || changes.password !== undefined;
  closeStudentEditor();
  await loadStudents();
  setStatus(
    'students-status',
    `Saved ${saved.student.username}.${loggedOut ? ' They have been logged out and must use the new login.' : ''}`,
    'good',
  );
}

async function resetStudent(student, button) {
  if (!window.confirm(`Reset the database of ${student.username}? All their tables and extra databases are deleted.`)) return;
  button.disabled = true;
  setStatus('students-status', `Resetting ${student.username}…`);
  const done = await guarded('students-status', () =>
    api('/api/teacher/reset', { method: 'POST', body: { studentId: student.studentId } }),
  );
  button.disabled = false;
  if (done) {
    await loadStudents();
    setStatus('students-status', `Reset ${student.username}.`, 'good');
  }
}

async function deleteStudent(student, button) {
  if (!window.confirm(`Delete ${student.username}? Their login, all their databases and their marks are removed permanently.`)) return;
  button.disabled = true;
  const done = await guarded('students-status', () =>
    api('/api/teacher/delete', { method: 'POST', body: { studentId: student.studentId } }),
  );
  button.disabled = false;
  if (done) {
    if (editingStudent?.studentId === student.studentId) closeStudentEditor();
    await loadStudents();
    setStatus('students-status', `Deleted ${student.username}.`, 'good');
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
    const madeClasses = result.classesCreated ? `, ${result.classesCreated} new class(es)` : '';
    setStatus('import-status', `Done: ${result.created} added, ${result.updated} updated${madeClasses}.`, 'good');
    $('csv-file').value = '';
    await loadStudents();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your session has ended. Please log in again.');
      return;
    }
    setStatus('import-status', error.message, 'bad');
    showDetails('import-errors', error.details);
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

async function loadPracticals({ quiet = false } = {}) {
  if (!quiet) setStatus('practicals-status', 'Loading…');
  const data = await guarded('practicals-status', () => api('/api/teacher/practicals'));
  if (!data) return;
  renderPracticals(data.databases);
  practicalNames = data.databases.map((d) => d.name);
  setDatabase(currentDatabase);
  progress.practicalsChanged();
  if (!quiet) setStatus('practicals-status', '');
}

// ------------------------------------------------------------ live updates

function onHint(topic) {
  if (views.panel.hidden) return;
  if (topic === 'students') loadStudents({ quiet: true });
  else if (topic === 'practicals') loadPracticals({ quiet: true });
  else if (topic === 'power') power.refresh();
  else progress.hint(topic);
}

async function reloadPanel() {
  if (views.panel.hidden) return;
  await Promise.all([loadStudents({ quiet: true }), loadPracticals({ quiet: true })]);
  await progress.reloadAll();
}

function startLive() {
  stopLive();
  live = connectLive({
    base: API_BASE,
    role: 'teacher',
    onHint,
    onReconnect: reloadPanel,
    onStateChange: (connected) => progress.setLive(connected),
    onSessionEnded: () => showLogin('Your session has ended. Please log in again.'),
  });
  // Without live updates, the open Students or Practicals list reloads
  // every 30 s so new logins and new practical databases still show.
  fallbackTimer = setInterval(() => {
    if (live?.connected() || views.panel.hidden || document.visibilityState !== 'visible') return;
    const tab = tabs.current();
    if (tab === 'students') loadStudents({ quiet: true });
    if (tab === 'practicals') loadPracticals({ quiet: true });
  }, FALLBACK_POLL_MS);
}

function stopLive() {
  live?.close();
  live = null;
  clearInterval(fallbackTimer);
  fallbackTimer = null;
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
  startLive();
  await Promise.all([loadSettings(), loadStudents(), loadPracticals()]);
  await progress.load();
}

// Opening a tab reloads what it shows, so lists are current after switching.
// The panel's first load (openPanel) happens before any switch.
let panelLoaded = false;
const tabs = setupTabs({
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
$('run').addEventListener('click', () => editor?.getFormattedText().then(runSql));
$('clear').addEventListener('click', () => {
  $('output').replaceChildren();
  editor?.focus();
});
$('database').addEventListener('change', () => {
  currentDatabase = $('database').value || null;
  $('prompt').textContent = `mysql [${currentDatabase ?? '(none)'}]>`;
});
// Resets the students the class filter shows.
$('reset-all').addEventListener('click', async () => {
  const count = filteredStudents().length;
  const who = classFilter === '' ? `EVERY student (${count}) in every class` : `all ${count} of ${filterLabel()}`;
  if (!window.confirm(`Reset the databases of ${who} to empty? Their work is lost.`)) return;
  const body = { all: true };
  if (classFilter === 'none') body.classId = null;
  else if (classFilter !== '') body.classId = Number(classFilter);
  $('reset-all').disabled = true;
  setStatus('students-status', `Resetting ${count} students… this can take a minute.`);
  const done = await guarded('students-status', () => api('/api/teacher/reset', { method: 'POST', body }));
  $('reset-all').disabled = false;
  if (done) {
    await loadStudents();
    setStatus('students-status', `Reset ${done.reset} students.`, 'good');
  }
});
$('student-class-filter').addEventListener('change', () => {
  classFilter = $('student-class-filter').value;
  renderStudentRows();
});
$('class-add').addEventListener('click', addClass);
$('season-class').addEventListener('change', updateSeasonButton);
$('season-confirm').addEventListener('input', updateSeasonButton);
$('season-reset').addEventListener('click', resetSeason);
$('class-name').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    addClass();
  }
});
$('student-editor').addEventListener('submit', (event) => {
  event.preventDefault();
  saveStudent();
});
$('student-cancel').addEventListener('click', closeStudentEditor);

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
