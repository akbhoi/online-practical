import './styles.css';
import { api, API_BASE, ApiError } from './api.js';
import { changesDatabases, fillDatabaseSelect } from './database-picker.js';
import { createEditor, showModifierKeys } from './editor.js';
import { createHistory } from './history.js';
import { connectLive } from './live.js';
import { renderJavaFailure, renderJavaRun } from './java-render.js';
import { renderFailure, renderRun } from './render.js';
import { createWorksheet, looksLikeSelect, verdictLine } from './worksheet.js';

const views = {
  loading: document.getElementById('loading-view'),
  login: document.getElementById('login-view'),
  name: document.getElementById('name-view'),
  console: document.getElementById('console-view'),
};
const who = document.getElementById('who');
const whoRoll = document.getElementById('who-roll');
const whoDb = document.getElementById('who-db');
const prompt = document.getElementById('prompt');
const output = document.getElementById('output');
const runButton = document.getElementById('run');
const databaseSelect = document.getElementById('database');
const refreshDatabases = document.getElementById('refresh-databases');
const loginForm = document.getElementById('login-form');
const loginError = document.getElementById('login-error');
const loginSubmit = document.getElementById('login-submit');

let editor = null;
let history = null;
// The Java box, its own up/down history, and which box is showing.
let javaEditor = null;
let javaHistory = null;
let mode = 'sql';
const MODE_KEY = 'mysql-console-mode';
const JAVA_STARTER = `import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        
    }
}
`;
const javaInput = document.getElementById('java-input');
const worksheet = createWorksheet({
  rail: document.getElementById('q-rail'),
  card: document.getElementById('question-card'),
  submitButton: document.getElementById('submit'),
  output,
  getSql: () => editor?.getText() ?? '',
  setSql: (text) => editor?.setText(text),
  focusEditor: () => editor?.focus(),
  onQuestionDatabase: (database) => {
    if (database && database !== currentDatabase) setDatabase(database);
  },
  onWorkspaceReset: (database) => {
    setDatabase(database);
    loadDatabases();
  },
  onSessionEnded: () => showLogin('Your session has ended. Please log in again.'),
  // A practical started, ended, paused or resumed: its databases and the
  // student's class may have changed too.
  onPracticalChanged: () => {
    if (!views.console.hidden) {
      loadDatabases({ quiet: true });
      reloadProfile();
    }
  },
});
// The live-update socket while the console is open, and the timer that
// watches for the lab server to come on while the login page says it is off.
let live = null;
let labWatch = null;
const LAB_WATCH_MS = 20000;
// Spread a class's reloads over this long after a hint, so 40 pages do not
// hit the lab server in the same instant.
const HINT_SPREAD_MS = 1500;
let running = false;
// Database the next query runs in (null: none selected) and the lists the
// picker offers.
let currentDatabase = null;
let databases = { own: [], practical: [] };

function show(name) {
  for (const [key, view] of Object.entries(views)) view.hidden = key !== name;
  who.hidden = name !== 'console';
}

function showDatabase(database) {
  whoDb.textContent = database ?? '(none)';
  prompt.textContent = `mysql [${database ?? '(none)'}]>`;
}

function setDatabase(database) {
  currentDatabase = database;
  showDatabase(database);
  fillDatabaseSelect(
    databaseSelect,
    [
      { label: 'My databases', names: databases.own },
      { label: 'Practical databases (read-only)', names: databases.practical },
    ],
    database,
  );
}

// quiet: a reload the student did not ask for; a failure is only logged.
async function loadDatabases({ quiet = false } = {}) {
  refreshDatabases.disabled = true;
  try {
    databases = await api('/api/databases');
    setDatabase(currentDatabase);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your session has ended. Please log in again.');
      return;
    }
    if (quiet) {
      console.error('Could not reload the list of databases', error);
      return;
    }
    output.prepend(renderFailure('', `Could not load the list of databases: ${error.message}`));
  } finally {
    refreshDatabases.disabled = false;
  }
}

// A student with no name on file types it once before the console opens.
function startSession(me) {
  if (me.name) {
    startConsole(me);
    return;
  }
  show('name');
  document.getElementById('name-error').hidden = true;
  document.getElementById('full-name').value = '';
  document.getElementById('name-confirm').checked = false;
  document.getElementById('full-name').focus();
}

function showProfile(me) {
  const username = me.username ?? me.roll;
  whoRoll.textContent = [me.name, me.className, username].filter(Boolean).join(' · ');
  whoRoll.title = `Username ${username}`;
}

// The teacher renamed the student, moved them to another class, changed
// their login or deleted them. A changed login or a deleted account answers
// 401, which ends the session.
async function reloadProfile() {
  try {
    const me = await api('/api/me');
    if (!views.console.hidden) showProfile(me);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your teacher changed your login. Please log in again.');
      return;
    }
    console.error('Could not reload your details', error);
  }
}

// The console may have closed (log out, session ended) during the wait.
function spread(fn) {
  setTimeout(() => {
    if (!views.console.hidden) fn();
  }, Math.random() * HINT_SPREAD_MS);
}

function onHint(topic) {
  if (views.console.hidden) return;
  if (topic === 'worksheet') spread(() => worksheet.poll());
  else if (topic === 'databases') spread(() => loadDatabases({ quiet: true }));
  else if (topic === 'profile') spread(reloadProfile);
  else if (topic === 'power') spread(reloadAll);
}

function reloadAll() {
  if (views.console.hidden) return;
  worksheet.poll();
  loadDatabases({ quiet: true });
  reloadProfile();
}

function startLive() {
  live?.close();
  live = connectLive({
    base: API_BASE,
    role: 'student',
    onHint,
    onReconnect: () => spread(reloadAll),
    onStateChange: (connected) => worksheet.setLive(connected),
    onSessionEnded: () => showLogin('Your session has ended. Please log in again.'),
  });
}

function stopLabWatch() {
  clearInterval(labWatch);
  labWatch = null;
}

// The login page said the lab server is off or starting. Check every 20 s
// and open the console (or say "log in now") once it is up, so nobody has
// to keep reloading.
function watchForLab() {
  if (labWatch) return;
  labWatch = setInterval(async () => {
    if (document.visibilityState !== 'visible') return;
    let status;
    try {
      status = await api('/api/power/status');
    } catch (error) {
      console.error('Could not check whether the lab server is on', error);
      return;
    }
    if (status.configured && status.state !== 'ready') {
      if (status.state === 'starting') {
        loginError.textContent = 'The lab server is starting. This page opens by itself when it is ready.';
        loginError.hidden = false;
      }
      return;
    }
    stopLabWatch();
    await init({ labJustCameOn: true });
  }, LAB_WATCH_MS);
}

function isLabDown(error) {
  return error instanceof ApiError && (error.code === 'lab_off' || error.code === 'lab_starting');
}

function showLogin(message) {
  live?.close();
  live = null;
  stopLabWatch();
  worksheet.stop();
  editor = null;
  javaEditor = null;
  javaInput.value = '';
  output.replaceChildren();
  document.getElementById('editor').replaceChildren();
  document.getElementById('java-editor').replaceChildren();
  show('login');
  loginError.hidden = !message;
  loginError.textContent = message ?? '';
  document.getElementById('roll').focus();
}

function startConsole(me) {
  stopLabWatch();
  showProfile(me);
  databases = { own: [me.database], practical: [] };
  setDatabase(me.database);
  history = createHistory(me.roll);
  output.replaceChildren();
  document.getElementById('editor').replaceChildren();
  editor = createEditor(document.getElementById('editor'), {
    onRun: runSql,
    onChange: () => worksheet.textChanged(),
    history,
  });
  javaHistory = createHistory(`${me.roll}:java`);
  document.getElementById('java-editor').replaceChildren();
  javaEditor = createEditor(document.getElementById('java-editor'), {
    language: 'java',
    doc: JAVA_STARTER,
    onRun: runJava,
    history: javaHistory,
  });
  show('console');
  setMode(savedMode());
  loadDatabases();
  worksheet.start();
  startLive();
}

// A SELECT for the open practical question, in that question's database, is
// checked against it: the student sees the result and whether it is right.
// For a question that changes tables, anything run in the student's
// workspace runs there and the tables are checked afterwards. Anything else
// (SHOW TABLES, DESCRIBE, a query in another database) runs as a normal
// console query.
async function runForQuestion(question, sql) {
  const result = await api('/api/check', { method: 'POST', body: { questionId: question.id, sql } });
  const block = renderRun({ sql, results: result.results });
  const line = verdictLine(result.verdict?.status, result.verdict?.reason);
  if (line) {
    if (result.verdict.status === 'correct') line.textContent += ' · press Submit to save it and go on';
    block.prepend(line);
  }
  const label = question.kind === 'change'
    ? `Ran in your workspace · tables checked against question ${question.number}`
    : `Checked against question ${question.number}`;
  block.prepend(el('p', 'answer-label', label));
  output.prepend(block);
  if (result.database !== undefined) setDatabase(result.database);
  worksheet.runChecked(question, sql, result.verdict);
  if (changesDatabases(sql)) await loadDatabases();
}

function checksQuestion(question, sql) {
  if (!question || currentDatabase !== question.database) return false;
  return question.kind === 'change' || looksLikeSelect(sql);
}

async function runConsole(sql, { keepText }) {
  const result = await api('/api/query', { method: 'POST', body: { sql, database: currentDatabase ?? undefined } });
  output.prepend(renderRun({ sql, results: result.results }));
  if (result.database !== undefined) setDatabase(result.database);
  if (!keepText) editor.setText('');
  if (changesDatabases(sql)) await loadDatabases();
}

function savedMode() {
  try {
    return sessionStorage.getItem(MODE_KEY) === 'java' ? 'java' : 'sql';
  } catch {
    return 'sql';
  }
}

// Shows the SQL box or the Java box. Each keeps its own text and history.
function setMode(next) {
  mode = next;
  const isJava = mode === 'java';
  views.console.classList.toggle('java-mode', isJava);
  document.getElementById('editor').hidden = isJava;
  document.getElementById('java-editor').hidden = !isJava;
  document.getElementById('java-input-box').hidden = !isJava;
  for (const node of document.querySelectorAll('.sql-only')) node.hidden = isJava;
  for (const button of document.querySelectorAll('.lang')) {
    button.setAttribute('aria-pressed', String(button.dataset.lang === mode));
  }
  try {
    sessionStorage.setItem(MODE_KEY, mode);
  } catch {
    // Storage blocked: the choice lasts until the page is reloaded.
  }
  (isJava ? javaEditor : editor)?.focus();
}

function setBusy(busy) {
  running = busy;
  runButton.disabled = busy;
  runButton.classList.toggle('busy', busy);
}

// Compiles and runs the Java program on the lab server with what the
// student typed in the Input box. The program stays in the box.
async function runJava(source) {
  if (running) return;
  if (source.trim() === '') {
    javaEditor.focus();
    return;
  }
  setBusy(true);
  javaHistory.add(source);
  const input = javaInput.value;
  try {
    const result = await api('/api/java/run', { method: 'POST', body: { source, input } });
    output.prepend(renderJavaRun(result, input));
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your session has ended. Please log in again.');
      return;
    }
    output.prepend(renderJavaFailure(error.message));
  } finally {
    setBusy(false);
    javaEditor?.focus();
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

async function runSql(sql) {
  if (running) return;
  if (sql.trim() === '') {
    editor.focus();
    return;
  }
  setBusy(true);
  history.add(sql);
  const question = worksheet.activeQuestion();
  try {
    if (checksQuestion(question, sql)) {
      await runForQuestion(question, sql);
    } else {
      // During a practical the text stays in the box, to build the answer on.
      await runConsole(sql, { keepText: question !== null });
      if (question && question.kind === 'change') {
        output.firstElementChild?.append(
          el('p', 'note', `Not checked: question ${question.number} is done in your workspace ${question.database}. Pick it in the Database list to work on the question.`),
        );
      } else if (question && looksLikeSelect(sql)) {
        output.firstElementChild?.append(
          el('p', 'note', `Not checked: question ${question.number} runs in ${question.database}. Pick it in the Database list to check your answer.`),
        );
      }
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your session has ended. Please log in again.');
      return;
    }
    // Keep the statement in the editor so the student can try again.
    output.prepend(renderFailure(sql, error.message));
    if (question && error instanceof ApiError && (error.status === 404 || error.status === 409)) {
      await worksheet.refresh();
    }
  } finally {
    setBusy(false);
    editor?.focus();
  }
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  loginError.hidden = true;
  loginSubmit.disabled = true;
  const roll = document.getElementById('roll').value.trim();
  const password = document.getElementById('password').value;
  try {
    const me = await api('/api/login', { method: 'POST', body: { username: roll, password } });
    document.getElementById('password').value = '';
    startSession(me);
  } catch (error) {
    loginError.textContent = isLabDown(error) ? `${error.message} This page tells you when it is on.` : error.message;
    loginError.hidden = false;
    if (isLabDown(error)) watchForLab();
  } finally {
    loginSubmit.disabled = false;
  }
});

async function logOut() {
  try {
    await api('/api/logout', { method: 'POST', body: {} });
  } catch (error) {
    console.error('Logout request failed', error);
  }
  showLogin();
}

document.getElementById('logout').addEventListener('click', logOut);
document.getElementById('name-logout').addEventListener('click', logOut);

document.getElementById('name-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const nameError = document.getElementById('name-error');
  const submit = document.getElementById('name-submit');
  nameError.hidden = true;
  submit.disabled = true;
  try {
    const name = document.getElementById('full-name').value;
    startConsole(await api('/api/name', { method: 'POST', body: { name } }));
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your session has ended. Please log in again.');
      return;
    }
    // 409: the name was saved meanwhile (another tab); open the console.
    if (error instanceof ApiError && error.status === 409) {
      await init();
      return;
    }
    nameError.textContent = error.message;
    nameError.hidden = false;
  } finally {
    submit.disabled = false;
  }
});

runButton.addEventListener('click', () => {
  if (mode === 'java') {
    if (javaEditor) runJava(javaEditor.getText());
  } else if (editor) {
    runSql(editor.getText());
  }
});
for (const button of document.querySelectorAll('.lang')) {
  button.addEventListener('click', () => setMode(button.dataset.lang));
}
// Ctrl+Enter in the Input box runs the program too.
javaInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    if (javaEditor) runJava(javaEditor.getText());
  }
});
databaseSelect.addEventListener('change', () => {
  currentDatabase = databaseSelect.value || null;
  showDatabase(currentDatabase);
});
refreshDatabases.addEventListener('click', loadDatabases);
document.getElementById('clear').addEventListener('click', () => {
  output.replaceChildren();
  (mode === 'java' ? javaEditor : editor)?.focus();
});
for (const example of document.querySelectorAll('.example')) {
  example.addEventListener('click', () => {
    editor.setText(example.textContent);
    editor.focus();
  });
}

async function init({ labJustCameOn = false } = {}) {
  try {
    startSession(await api('/api/me'));
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin(labJustCameOn ? 'The lab server is on. Log in to start.' : undefined);
      return;
    }
    if (isLabDown(error)) {
      showLogin(`${error.message} This page opens by itself when it is on.`);
      watchForLab();
      return;
    }
    showLogin(error.message);
  }
}

showModifierKeys();
init();
