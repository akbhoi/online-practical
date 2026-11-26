import './styles.css';
import { api, ApiError } from './api.js';
import { createEditor } from './editor.js';
import { createHistory } from './history.js';
import { renderFailure, renderRun } from './render.js';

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
const loginForm = document.getElementById('login-form');
const loginError = document.getElementById('login-error');
const loginSubmit = document.getElementById('login-submit');

let editor = null;
let history = null;
let running = false;

function show(name) {
  for (const [key, view] of Object.entries(views)) view.hidden = key !== name;
  who.hidden = name !== 'console';
}

function setDatabase(database) {
  whoDb.textContent = database ?? '(none)';
  prompt.textContent = `mysql [${database ?? '(none)'}]>`;
}

function showLogin(message) {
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
  setDatabase(me.database);
  history = createHistory(me.roll);
  output.replaceChildren();
  document.getElementById('editor').replaceChildren();
  editor = createEditor(document.getElementById('editor'), { onRun: runSql, history });
  show('console');
  editor.focus();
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
    const result = await api('/api/query', { method: 'POST', body: { sql } });
    output.prepend(renderRun({ sql, results: result.results }));
    if (result.database !== undefined) setDatabase(result.database);
    editor.setText('');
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

init();
