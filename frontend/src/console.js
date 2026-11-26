import './styles.css';
import { api, ApiError } from './api.js';
import { changesDatabases, fillDatabaseSelect } from './database-picker.js';
import { createEditor, showModifierKeys } from './editor.js';
import { createHistory } from './history.js';
import { renderFailure, renderRun } from './render.js';
import { createWorksheet } from './worksheet.js';

const views = {
  loading: document.getElementById('loading-view'),
  login: document.getElementById('login-view'),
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
const worksheet = createWorksheet({
  panel: document.getElementById('worksheet'),
  output,
  getSql: () => editor?.getText() ?? '',
  onSessionEnded: () => showLogin('Your session has ended. Please log in again.'),
  focusEditor: () => editor?.focus(),
});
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

async function loadDatabases() {
  refreshDatabases.disabled = true;
  try {
    databases = await api('/api/databases');
    setDatabase(currentDatabase);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your session has ended. Please log in again.');
      return;
    }
    output.prepend(renderFailure('', `Could not load the list of databases: ${error.message}`));
  } finally {
    refreshDatabases.disabled = false;
  }
}

function showLogin(message) {
  worksheet.stop();
  editor = null;
  output.replaceChildren();
  document.getElementById('editor').replaceChildren();
  show('login');
  loginError.hidden = !message;
  loginError.textContent = message ?? '';
  document.getElementById('roll').focus();
}

function startConsole(me) {
  whoRoll.textContent = me.name ? `${me.name} (Roll ${me.roll})` : `Roll ${me.roll}`;
  databases = { own: [me.database], practical: [] };
  setDatabase(me.database);
  history = createHistory(me.roll);
  output.replaceChildren();
  document.getElementById('editor').replaceChildren();
  editor = createEditor(document.getElementById('editor'), { onRun: runSql, history });
  show('console');
  editor.focus();
  loadDatabases();
  worksheet.start();
}

async function runSql(sql) {
  if (running) return;
  if (sql.trim() === '') {
    editor.focus();
    return;
  }
  running = true;
  runButton.disabled = true;
  runButton.classList.add('busy');
  history.add(sql);
  try {
    const result = await api('/api/query', { method: 'POST', body: { sql, database: currentDatabase ?? undefined } });
    output.prepend(renderRun({ sql, results: result.results }));
    if (result.database !== undefined) setDatabase(result.database);
    editor.setText('');
    if (changesDatabases(sql)) await loadDatabases();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin('Your session has ended. Please log in again.');
      return;
    }
    // Keep the statement in the editor so the student can try again.
    output.prepend(renderFailure(sql, error.message));
  } finally {
    running = false;
    runButton.disabled = false;
    runButton.classList.remove('busy');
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
    const me = await api('/api/login', { method: 'POST', body: { roll, password } });
    document.getElementById('password').value = '';
    startConsole(me);
  } catch (error) {
    loginError.textContent = error.message;
    loginError.hidden = false;
  } finally {
    loginSubmit.disabled = false;
  }
});

document.getElementById('logout').addEventListener('click', async () => {
  try {
    await api('/api/logout', { method: 'POST', body: {} });
  } catch (error) {
    console.error('Logout request failed', error);
  }
  showLogin();
});

runButton.addEventListener('click', () => editor && runSql(editor.getText()));
databaseSelect.addEventListener('change', () => {
  currentDatabase = databaseSelect.value || null;
  showDatabase(currentDatabase);
});
refreshDatabases.addEventListener('click', loadDatabases);
document.getElementById('clear').addEventListener('click', () => {
  output.replaceChildren();
  editor?.focus();
});
for (const example of document.querySelectorAll('.example')) {
  example.addEventListener('click', () => {
    editor.setText(example.textContent);
    editor.focus();
  });
}

async function init() {
  try {
    startConsole(await api('/api/me'));
  } catch (error) {
    showLogin(error instanceof ApiError && error.status === 401 ? undefined : error.message);
  }
}

showModifierKeys();
init();
