// The Python page: a Python box, an Input box and terminal-style output, for
// free practice. Login, the name question and "the lab server is off" live
// on the SQL page, so this page sends the student there and they come back
// after logging in.
//
// There are no Python practicals. While an SQL or Java practical runs (not
// paused) the page sends the student to that practical's page, as the SQL
// and Java pages do for each other.
import './styles.css';
import { api, API_BASE, ApiError } from './api.js';
import { createEditor, showModifierKeys } from './editor.js';
import { createHistory } from './history.js';
import { renderJavaFailure as renderFailure, renderPythonRun } from './java-render.js';
import { connectLive } from './live.js';

const LOGIN_PAGE = '/?next=python';
const PRACTICAL_PAGES = { sql: '/', java: '/java.html' };
// Spread a class's checks after a hint, as the other pages do.
const HINT_SPREAD_MS = 1500;
// Without live updates the page still notices a practical starting.
const POLL_MS = 30000;
const STARTER = `name = input("Your name: ")
print("Hello,", name)
`;

const output = document.getElementById('output');
const runButton = document.getElementById('run');
const input = document.getElementById('python-input');
let editor = null;
let history = null;
let running = false;
let pollTimer = null;

function toLogin() {
  window.location.replace(LOGIN_PAGE);
}

// The page a running practical (not paused) is on, or null.
function practicalPage(current) {
  const practical = current?.practical;
  if (!practical || practical.paused) return null;
  return PRACTICAL_PAGES[practical.language ?? 'sql'] ?? PRACTICAL_PAGES.sql;
}

// Goes to the running practical's page, if one runs. Resolves true when it
// does.
async function followPractical() {
  let current;
  try {
    current = await api('/api/worksheet');
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      toLogin();
      return true;
    }
    console.error('Could not check for a running practical', error);
    return false;
  }
  const page = practicalPage(current);
  if (page) window.location.replace(page);
  return Boolean(page);
}

// Runs the program on the lab server with what the student typed in the
// Input box. The program stays in the box.
async function run(source) {
  if (running) return;
  if (source.trim() === '') {
    editor.focus();
    return;
  }
  history.add(source);
  const typed = input.value;
  running = true;
  runButton.disabled = true;
  runButton.classList.add('busy');
  try {
    const result = await api('/api/python/run', { method: 'POST', body: { source, input: typed } });
    output.prepend(renderPythonRun(result, typed));
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      toLogin();
      return;
    }
    output.prepend(renderFailure(error.message));
    // 409: a practical started; its page is where the student goes now.
    if (error instanceof ApiError && error.status === 409) await followPractical();
  } finally {
    runButton.classList.remove('busy');
    runButton.disabled = false;
    running = false;
    editor?.focus();
  }
}

function start(me) {
  const username = me.username ?? me.roll;
  const whoName = document.getElementById('who-name');
  whoName.textContent = [me.name, me.className, username].filter(Boolean).join(' · ');
  whoName.title = `Username ${username}`;
  history = createHistory(`${me.roll}:python`);
  editor = createEditor(document.getElementById('editor'), {
    language: 'python',
    doc: STARTER,
    onRun: run,
    history,
  });
  document.getElementById('loading-view').hidden = true;
  document.getElementById('console-view').hidden = false;
  document.getElementById('who').hidden = false;
  document.getElementById('page-switch').hidden = false;
  editor.focus();
  pollTimer = setInterval(followPractical, POLL_MS);
  connectLive({
    base: API_BASE,
    role: 'student',
    onHint: (topic) => {
      if (topic === 'worksheet' || topic === 'power') setTimeout(followPractical, Math.random() * HINT_SPREAD_MS);
    },
    onReconnect: followPractical,
    onSessionEnded: () => {
      clearInterval(pollTimer);
      toLogin();
    },
  });
}

runButton.addEventListener('click', () => editor?.getFormattedText().then(run));
// Ctrl+Enter in the Input box runs the program too.
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && editor) {
    event.preventDefault();
    editor.getFormattedText().then(run);
  }
});
document.getElementById('clear').addEventListener('click', () => {
  output.replaceChildren();
  editor?.focus();
});
document.getElementById('logout').addEventListener('click', async () => {
  try {
    await api('/api/logout', { method: 'POST', body: {} });
  } catch (error) {
    console.error('Logout request failed', error);
  }
  window.location.replace('/');
});

async function init() {
  let me;
  try {
    me = await api('/api/me');
  } catch (error) {
    // Not logged in, or the lab server is off or starting: the SQL page
    // handles all of these and sends the student back here.
    if (error instanceof ApiError && (error.status === 401 || error.code === 'lab_off' || error.code === 'lab_starting')) {
      toLogin();
      return;
    }
    document.getElementById('loading-view').replaceChildren(renderFailure(error.message));
    return;
  }
  // A student who has not typed their name yet is asked on the SQL page.
  if (!me.name) {
    toLogin();
    return;
  }
  if (await followPractical()) return;
  start(me);
}

showModifierKeys();
init();
