// The Java page: a Java box, an Input box and terminal-style output. Login,
// the name question and "the lab server is off" live on the SQL page, so
// this page sends the student there and they come back after logging in.
//
// During a Java practical the page shows its questions (worksheet.js) above
// the Java box, with each question's test inputs. The Input box and Run are
// hidden then: Run tests (also Ctrl+Enter) runs the program on those inputs.
// While the practical is paused the page is free practice again. During an SQL practical the page
// goes to the SQL page, where that practical is.
import './styles.css';
import { api, API_BASE, ApiError } from './api.js';
import { createEditor, showModifierKeys } from './editor.js';
import { createHistory } from './history.js';
import { renderJavaCheck, renderJavaFailure, renderJavaRun } from './java-render.js';
import { connectLive } from './live.js';
import { createWorksheet, verdictLine } from './worksheet.js';

const LOGIN_PAGE = '/?next=java';
// Spread a class's checks after a hint, as the SQL page does.
const HINT_SPREAD_MS = 1500;
const STARTER = `import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);

    }
}
`;

const output = document.getElementById('output');
const runButton = document.getElementById('run');
const checkButton = document.getElementById('check');
const pageSwitch = document.getElementById('page-switch');
const input = document.getElementById('java-input');
const inputBox = document.querySelector('.java-input');
let editor = null;
let history = null;
let running = false;

const worksheet = createWorksheet({
  page: 'java',
  rail: document.getElementById('q-rail'),
  card: document.getElementById('question-card'),
  submitButton: document.getElementById('submit'),
  output,
  getSql: () => editor?.getText() ?? '',
  // A question's own starter code, or the plain one.
  setSql: (text) => editor?.setText(text === '' ? STARTER : text),
  starterFor: (question) => question.starter ?? STARTER,
  isBlank: (text) => text.trim() === '' || text === STARTER,
  focusEditor: () => editor?.focus(),
  onQuestionDatabase: () => {},
  onWorkspaceReset: () => {},
  onSessionEnded: toLogin,
  onPracticalRunning: (practicalRunning) => {
    // Students stay on the practical: no SQL | Java switch while it runs.
    pageSwitch.hidden = practicalRunning;
  },
  onOtherPage: () => window.location.replace('/'),
  renderError: (_source, message) => renderJavaFailure(message),
  onRender: () => updateCheck(),
});

function toLogin() {
  window.location.replace(LOGIN_PAGE);
}

// The open Java question being answered, or null (free practice).
function answering() {
  const question = worksheet.activeQuestion();
  const practical = worksheet.practical();
  return question && question.kind === 'java' && practical && !practical.paused ? question : null;
}

// While a question is answered, Run tests replaces Run and the Input box.
function updateCheck() {
  const question = answering();
  checkButton.hidden = !question;
  runButton.hidden = Boolean(question);
  inputBox.hidden = Boolean(question);
  if (question) checkButton.textContent = `Run tests for question ${question.number}`;
}

function setBusy(busy) {
  running = busy;
  runButton.disabled = busy;
  checkButton.disabled = busy;
}

async function withBusy(button, work) {
  setBusy(true);
  button.classList.add('busy');
  try {
    await work();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      toLogin();
      return;
    }
    output.prepend(renderJavaFailure(error.message));
    // 404 or 409: the practical started, ended or changed.
    if (error instanceof ApiError && (error.status === 404 || error.status === 409)) await worksheet.refresh();
  } finally {
    button.classList.remove('busy');
    setBusy(false);
    updateCheck();
    editor?.focus();
  }
}

// Compiles and runs the program on the lab server with what the student
// typed in the Input box. The program stays in the box.
async function run(source) {
  if (running) return;
  if (source.trim() === '') {
    editor.focus();
    return;
  }
  history.add(source);
  const typed = input.value;
  await withBusy(runButton, async () => {
    const result = await api('/api/java/run', { method: 'POST', body: { source, input: typed } });
    output.prepend(renderJavaRun(result, typed));
  });
}

// Runs the program on the selected question's test inputs. When every test
// passes, Submit appears.
async function check() {
  const question = answering();
  const source = editor?.getText() ?? '';
  if (running || !question) return;
  if (source.trim() === '') {
    editor?.focus();
    return;
  }
  history.add(source);
  await withBusy(checkButton, async () => {
    const result = await api('/api/check', { method: 'POST', body: { questionId: question.id, sql: source } });
    const line = verdictLine(result.verdict.status, result.verdict.reason, { java: true });
    if (line && result.verdict.status === 'correct') line.textContent += ' · press Submit to save it and go on';
    output.prepend(renderJavaCheck(result, question.number, line));
    worksheet.runChecked(question, source, result.verdict);
  });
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
    // Ctrl+Enter runs the tests while a question is answered.
    onRun: (source) => (answering() ? check() : run(source)),
    onChange: () => worksheet.textChanged(),
    history,
  });
  document.getElementById('loading-view').hidden = true;
  document.getElementById('console-view').hidden = false;
  document.getElementById('who').hidden = false;
  editor.focus();
  worksheet.start();
  connectLive({
    base: API_BASE,
    role: 'student',
    onHint: (topic) => {
      if (topic === 'worksheet' || topic === 'power') setTimeout(() => worksheet.poll(), Math.random() * HINT_SPREAD_MS);
    },
    onReconnect: () => worksheet.poll(),
    onStateChange: (connected) => worksheet.setLive(connected),
    onSessionEnded: toLogin,
  });
}

runButton.addEventListener('click', () => editor?.getFormattedText().then(run));
checkButton.addEventListener('click', () => editor?.getFormattedText().then(check));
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
    document.getElementById('loading-view').replaceChildren(renderJavaFailure(error.message));
    return;
  }
  // A student who has not typed their name yet is asked on the SQL page.
  if (!me.name) {
    toLogin();
    return;
  }
  const current = await api('/api/worksheet').catch((error) => {
    console.error('Could not check for a running practical', error);
    return null;
  });
  if (current?.practical && !current.practical.paused && current.practical.language !== 'java') {
    window.location.replace('/');
    return;
  }
  pageSwitch.hidden = Boolean(current?.practical && !current.practical.paused);
  start(me);
}

showModifierKeys();
init();
