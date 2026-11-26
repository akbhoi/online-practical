// Turns gateway results into DOM, using the same wording as the mysql
// command-line client ("3 rows in set (0.00 sec)", "Query OK, 1 row
// affected"). Every value is inserted with textContent, never innerHTML.

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function seconds(ms) {
  return `(${(Math.max(0, ms ?? 0) / 1000).toFixed(2)} sec)`;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function renderRows(result) {
  const box = el('div', 'result rows');
  if (result.rowCount === 0) {
    box.append(el('p', 'summary', `Empty set ${seconds(result.timeMs)}`));
    return box;
  }
  const scroller = el('div', 'table-scroll');
  const table = el('table', 'grid');
  const head = el('thead');
  const headRow = el('tr');
  for (const column of result.columns) headRow.append(el('th', '', column));
  head.append(headRow);
  const body = el('tbody');
  for (const row of result.rows) {
    const tr = el('tr');
    for (const value of row) {
      tr.append(value === null ? el('td', 'null', 'NULL') : el('td', '', value));
    }
    body.append(tr);
  }
  table.append(head, body);
  scroller.append(table);
  box.append(scroller);
  box.append(el('p', 'summary', `${plural(result.rowCount, 'row')} in set ${seconds(result.timeMs)}`));
  if (result.truncated) {
    box.append(el('p', 'note', `Only the first ${result.rows.length} rows are shown. Add a WHERE clause or LIMIT to see fewer.`));
  }
  return box;
}

function renderOk(result) {
  const box = el('div', 'result ok');
  if (result.databaseChanged) {
    box.append(el('p', 'success', 'Database changed'));
    return box;
  }
  box.append(el('p', 'success', `Query OK, ${plural(result.affectedRows, 'row')} affected ${seconds(result.timeMs)}`));
  if (result.info) box.append(el('p', 'info', result.info));
  if (result.warnings?.length) {
    const list = el('ul', 'warnings');
    for (const warning of result.warnings) {
      list.append(el('li', '', `${warning.level} (Code ${warning.code}): ${warning.message}`));
    }
    box.append(list);
  }
  return box;
}

function renderError(result) {
  const box = el('div', 'result error');
  const prefix = result.code ? `ERROR ${result.code} (${result.sqlState}): ` : 'ERROR: ';
  box.append(el('p', 'error-text', `${prefix}${result.message}`));
  if (result.hint) box.append(el('p', 'hint', result.hint));
  return box;
}

function renderResult(result) {
  switch (result.kind) {
    case 'rows':
      return renderRows(result);
    case 'ok':
      return renderOk(result);
    case 'error':
      return renderError(result);
    case 'note':
      return el('p', 'note', result.message);
    default:
      return el('p', 'note', 'The server returned a result this page does not understand.');
  }
}

function echo(statement) {
  const line = el('pre', 'echo');
  line.append(el('span', 'echo-prompt', 'mysql> '), document.createTextNode(`${statement};`));
  return line;
}

// One block per run: each statement is echoed above its result.
export function renderRun({ sql, results }) {
  const block = el('article', 'run');
  let lastStatement = null;
  for (const result of results) {
    const statement = result.statement ?? (lastStatement === null ? sql.trim().replace(/;\s*$/, '') : null);
    if (statement && statement !== lastStatement) {
      block.append(echo(statement));
      lastStatement = statement;
    }
    block.append(renderResult(result));
  }
  return block;
}

export function renderFailure(sql, message) {
  const block = el('article', 'run');
  if (sql.trim()) block.append(echo(sql.trim().replace(/;\s*$/, '')));
  block.append(renderError({ message }));
  return block;
}
