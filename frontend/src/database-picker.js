// The "Database" list above the SQL box. Queries run in the database chosen
// here; a USE typed in the box moves the list to that database.

function option(name, label = name) {
  const node = document.createElement('option');
  node.value = name;
  node.textContent = label;
  return node;
}

// groups: [{ label, names }]. current: the selected database, or null when
// none is selected (then a "(none)" entry is shown).
export function fillDatabaseSelect(select, groups, current) {
  select.replaceChildren();
  const known = new Set(groups.flatMap((group) => group.names));
  if (current === null) select.append(option('', '(none)'));
  else if (!known.has(current)) select.append(option(current));
  for (const group of groups) {
    if (group.names.length === 0) continue;
    const optgroup = document.createElement('optgroup');
    optgroup.label = group.label;
    optgroup.append(...group.names.map((name) => option(name)));
    select.append(optgroup);
  }
  select.value = current ?? '';
}

// Whether the SQL may have added or removed a database, so the list needs
// refreshing after it runs.
export function changesDatabases(sql) {
  return /\b(CREATE|DROP)\s+(DATABASE|SCHEMA)\b/i.test(sql);
}
