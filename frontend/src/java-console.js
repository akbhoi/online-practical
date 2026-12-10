// The Java page: a Java box, an Input box and terminal-style output. Login,
// the name question and "the lab server is off" live on the SQL page, so
// this page sends the student there and they come back after logging in.
import './styles.css';
import { api, ApiError } from './api.js';
import { createEditor, showModifierKeys } from './editor.js';
import { createHistory } from './history.js';
import { renderJavaFailure, renderJavaRun } from './java-render.js';

const LOGIN_PAGE = '/?next=java';
const STARTER = `import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        
    }
}
`;

const output = document.getElementById('output');
const runButton = document.getElementById('run');
const input = document.getElementById('java-input');
let editor = null;
let history = null;
let running = false;

function toLogin() {
  window.location.replace(LOGIN_PAGE);
}

function setBusy(busy) {
  running = busy;
  runButton.disabled = busy;
  runButton.classList.toggle('busy', busy);
}

// Compiles and runs the program on the lab server with what the student
// typed in the Input box. The program stays in the box.
async function run(source) {
  if (running) return;
  if (source.trim() === '') {
    editor.focus();
    return;
  }
  setBusy(true);
  history.add(source);
  const typed = input.value;
  try {
    const result = await api('/api/java/run', { method: 'POST', body: { source, input: typed } });
    output.prepend(renderJavaRun(result, typed));
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      toLogin();
      return;
    }
    output.prepend(renderJavaFailure(error.message));
  } finally {
    setBusy(false);
    editor.focus();
  }
}

function start(me) {
  const username = me.username ?? me.roll;
  const whoName = document.getElementById('who-name');
  whoName.textContent = [me.name, me.className, username].filter(Boolean).join(' · ');
  whoName.title = `Username ${username}`;
  history = createHistory(`${me.roll}:java`);
  editor = createEditor(document.getElementById('editor'), {
    language: 'java',
    doc: STARTER,
    onRun: run,
    history,
  });
  document.getElementById('loading-view').hidden = true;
  document.getElementById('console-view').hidden = false;
  document.getElementById('who').hidden = false;
  document.getElementById('page-switch').hidden = false;
  editor.focus();
}

runButton.addEventListener('click', () => editor && run(editor.getText()));
// Ctrl+Enter in the Input box runs the program too.
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && editor) {
    event.preventDefault();
    run(editor.getText());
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
    document.getElementById('loading-view').replaceChildren(renderJavaFailure(error.message));
    return;
  }
  // A student who has not typed their name yet is asked on the SQL page.
  if (!me.name) {
    toLogin();
    return;
  }
  start(me);
}

showModifierKeys();
init();
