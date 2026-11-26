// Command history for the up/down arrows, like a terminal. Kept in
// sessionStorage so it survives a page reload but not closing the tab on a
// shared lab computer. Storage can be unavailable (private mode, blocked site
// data); history then simply lasts until the page is reloaded.

const MAX_ENTRIES = 200;

function load(key) {
  try {
    const raw = sessionStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((e) => typeof e === 'string') : [];
  } catch {
    return [];
  }
}

function save(key, entries) {
  try {
    sessionStorage.setItem(key, JSON.stringify(entries));
  } catch {
    // Storage full or blocked: history keeps working in memory.
  }
}

export function createHistory(owner) {
  const key = `mysql-console-history:${owner}`;
  const entries = load(key);
  let position = entries.length;
  let draft = '';

  return {
    add(text) {
      const trimmed = text.trim();
      if (trimmed === '') return;
      if (entries[entries.length - 1] !== trimmed) {
        entries.push(trimmed);
        if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
        save(key, entries);
      }
      position = entries.length;
      draft = '';
    },
    previous(current) {
      if (entries.length === 0 || position === 0) return null;
      if (position === entries.length) draft = current;
      position -= 1;
      return entries[position];
    },
    next() {
      if (position >= entries.length) return null;
      position += 1;
      return position === entries.length ? draft : entries[position];
    },
  };
}
