// Teacher page: add worksheet questions from a file (Excel, CSV, tab-
// separated text or JSON). The file is read in the browser and every row is
// checked; the teacher sees a preview with the problems in each row, then
// adds the good rows to the worksheet being edited. Saving the worksheet
// runs each answer query on the server, as for questions typed by hand.

import {
  ACCEPTED_EXTENSIONS,
  checkRows,
  javaTemplateCsv,
  javaTemplateXlsx,
  MAX_QUESTIONS,
  QuestionFileError,
  readQuestionFile,
  templateCsv,
  templateXlsx,
} from './question-file.js';

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function plural(count, word, many = `${word}s`) {
  return `${count} ${count === 1 ? word : many}`;
}

function download(name, data, type) {
  const url = URL.createObjectURL(new Blob(data, { type }));
  const link = el('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// practicalNames(): the prac_* databases that exist now.
// questionCount(): questions already in the worksheet that are not blank.
// onImport(questions, title): add the questions to the worksheet.
export function createQuestionImport({ practicalNames, questionCount, onImport }) {
  const input = $('ws-import-file');
  const box = $('ws-import-preview');
  let loaded = null; // { name, title, rows, lineLabel, sheet }
  let defaultDatabase = '';

  input.accept = ACCEPTED_EXTENSIONS.map((ext) => `.${ext}`).join(',');

  function setStatus(message, kind = '') {
    const node = $('ws-import-status');
    node.textContent = message;
    node.className = `status ${kind}`;
  }

  function reset() {
    loaded = null;
    input.value = '';
    box.hidden = true;
    box.replaceChildren();
    setStatus('');
  }

  function databaseSelect(names) {
    const wrap = el('div', 'row');
    const id = 'ws-import-default-db';
    const label = el('label', 'inline', 'Database for rows that leave it blank');
    label.htmlFor = id;
    const select = el('select');
    select.id = id;
    for (const name of names) {
      const opt = el('option', '', name);
      opt.value = name;
      select.append(opt);
    }
    select.value = defaultDatabase;
    select.addEventListener('change', () => {
      defaultDatabase = select.value;
      render();
    });
    wrap.append(label, select);
    return wrap;
  }

  function render() {
    box.replaceChildren();
    if (!loaded) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const names = practicalNames();
    if (!names.includes(defaultDatabase)) defaultDatabase = names[0] ?? '';

    let checked;
    try {
      checked = checkRows(loaded.rows, { practicalNames: names, defaultDatabase });
    } catch (error) {
      if (!(error instanceof QuestionFileError)) throw error;
      setStatus(`${loaded.name}: ${error.message}`, 'bad');
      box.hidden = true;
      return;
    }
    const { questions, warnings } = checked;
    const ready = questions.filter((q) => q.errors.length === 0);
    const broken = questions.length - ready.length;
    const room = MAX_QUESTIONS - questionCount();
    const tooMany = ready.length > room;

    const source = loaded.sheet ? `${loaded.name} (sheet "${loaded.sheet}")` : loaded.name;
    setStatus(
      `${source}: ${plural(questions.length, 'question')} found, ${ready.length} ready${broken ? `, ${broken} with problems` : ''}.`,
      broken || tooMany ? 'bad' : 'good',
    );

    if (names.length > 0 && questions.some((q) => q.usedDefault)) {
      box.append(databaseSelect(names));
    }
    for (const warning of warnings) box.append(el('p', 'import-warning small', warning));
    if (tooMany) {
      box.append(
        el(
          'p',
          'form-error',
          `A worksheet holds at most ${MAX_QUESTIONS} questions and this one already has ${questionCount()}, so only ${Math.max(room, 0)} more fit. Split the file into more than one worksheet.`,
        ),
      );
    }

    const scroll = el('div', 'table-scroll');
    const table = el('table', 'grid import-preview');
    const head = el('tr');
    const java = questions.some((q) => q.kind === 'java');
    const columns = java
      ? [loaded.lineLabel, 'Question', 'Type', 'Test inputs', 'Output must match', 'Check']
      : [loaded.lineLabel, 'Question', 'Type', 'Database', 'Order matters', 'Check'];
    for (const name of columns) head.append(el('th', '', name));
    const thead = el('thead');
    thead.append(head);
    table.append(thead);
    const body = el('tbody');
    for (const q of questions) {
      const tr = el('tr', q.errors.length ? 'import-bad' : '');
      tr.append(el('td', 'num', String(q.line)), el('td', 'import-prompt', q.prompt || '—'));
      if (q.kind === 'java') {
        const inputs = q.tests.map((t) => (t.trim() === '' ? '(none)' : t.replace(/\n/g, ' ⏎ '))).join(' | ');
        tr.append(el('td', '', 'Java program'), el('td', 'mono', inputs), el('td', '', q.match === 'last-line' ? 'last line' : 'exact'));
      } else {
        tr.append(
          el('td', '', q.kind === 'change' ? 'change tables' : 'select'),
          el('td', 'mono', q.database === null ? '(empty)' : q.database || '—'),
          el('td', '', q.kind === 'change' ? '—' : q.orderMatters ? 'yes' : 'no'),
        );
      }
      const check = el('td', 'import-check');
      if (q.errors.length) {
        check.append(el('span', 'mark-wrong', '✗ '), document.createTextNode(q.errors.join('; ')));
      } else {
        check.append(el('span', 'mark-correct', '✓ Ready'));
        if (q.duplicateOf !== undefined) {
          check.append(el('span', 'import-note', ` · same question as ${loaded.lineLabel.toLowerCase()} ${q.duplicateOf}`));
        }
      }
      tr.append(check);
      tr.title = q.referenceSql;
      body.append(tr);
    }
    table.append(body);
    scroll.append(table);
    box.append(scroll);

    const actions = el('div', 'row');
    const add = el(
      'button',
      'primary',
      ready.length === 0
        ? 'No questions to add'
        : `Add ${plural(ready.length, 'question')}${broken ? ` (skip ${broken} with problems)` : ''}`,
    );
    add.type = 'button';
    add.id = 'ws-import-add';
    add.disabled = ready.length === 0 || tooMany;
    add.addEventListener('click', () => {
      onImport(
        ready.map((q) => ({
          kind: q.kind,
          prompt: q.prompt,
          database: q.database,
          referenceSql: q.referenceSql,
          orderMatters: q.orderMatters,
          ...(q.kind === 'java' ? { tests: q.tests, match: q.match, starter: q.starter } : {}),
        })),
        loaded.title,
      );
      const count = ready.length;
      reset();
      setStatus(`Added ${plural(count, 'question')}. Press Save worksheet to run the answers and save.`, 'good');
    });
    const cancel = el('button', '', 'Cancel import');
    cancel.type = 'button';
    cancel.addEventListener('click', reset);
    actions.append(add, cancel);
    box.append(actions);
    box.append(el('p', 'muted small', 'Hover over a row to see its answer. Every answer is run when you save the worksheet.'));
  }

  async function load(file) {
    loaded = null;
    box.hidden = true;
    box.replaceChildren();
    setStatus(`Reading ${file.name}…`);
    try {
      const read = await readQuestionFile(file);
      loaded = { name: file.name, ...read };
    } catch (error) {
      if (!(error instanceof QuestionFileError)) {
        console.error('Could not read the question file', error);
        setStatus(`${file.name} could not be read: ${error.message}`, 'bad');
        return;
      }
      setStatus(`${file.name}: ${error.message}`, 'bad');
      return;
    } finally {
      input.value = '';
    }
    render();
  }

  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file) load(file);
  });
  $('ws-import-choose').addEventListener('click', () => input.click());
  $('ws-template-xlsx').addEventListener('click', async () => {
    try {
      const bytes = await templateXlsx(practicalNames());
      download('questions-template.xlsx', [bytes], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    } catch (error) {
      console.error('Could not make the Excel template', error);
      setStatus(`Could not make the Excel template: ${error.message}`, 'bad');
    }
  });
  $('ws-template-csv').addEventListener('click', () => {
    // A byte order mark makes Excel read the file as UTF-8.
    download('questions-template.csv', ['﻿', templateCsv(practicalNames())], 'text/csv;charset=utf-8');
  });
  $('ws-java-template-xlsx').addEventListener('click', async () => {
    try {
      const bytes = await javaTemplateXlsx();
      download('java-questions-template.xlsx', [bytes], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    } catch (error) {
      console.error('Could not make the Java Excel template', error);
      setStatus(`Could not make the Excel template: ${error.message}`, 'bad');
    }
  });
  $('ws-java-template-csv').addEventListener('click', () => {
    download('java-questions-template.csv', ['﻿', javaTemplateCsv()], 'text/csv;charset=utf-8');
  });

  return {
    reset,
    // Opens the file chooser; call from a click handler.
    choose() {
      input.click();
    },
    // The list of practical databases changed: check the rows again.
    practicalsChanged() {
      if (loaded) render();
    },
  };
}
