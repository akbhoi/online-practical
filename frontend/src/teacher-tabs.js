// Splits the teacher page into tabs. Every card in the panel names its tab
// with data-tab="<name>"; a card without data-tab is shown on every tab, so
// nothing disappears if a new card is added without one. The open tab is kept
// in the URL (#students, #practicals, ...) so a reload or bookmark returns to it.

export function setupTabs({ nav, panel, onChange }) {
  const buttons = [...nav.querySelectorAll('[role="tab"]')];
  const names = buttons.map((button) => button.dataset.tab);
  let current = null;

  function select(requested, { focus = false } = {}) {
    const name = names.includes(requested) ? requested : names[0];
    for (const button of buttons) {
      const selected = button.dataset.tab === name;
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
      if (selected && focus) button.focus();
    }
    for (const card of panel.querySelectorAll(':scope > [data-tab]')) {
      card.hidden = card.dataset.tab !== name;
    }
    if (window.location.hash !== `#${name}`) {
      window.history.replaceState(null, '', `#${name}`);
    }
    if (name !== current) {
      current = name;
      onChange?.(name);
    }
  }

  for (const button of buttons) {
    button.addEventListener('click', () => select(button.dataset.tab));
  }
  // Arrow keys move between tabs, as in other tab lists.
  nav.addEventListener('keydown', (event) => {
    const index = names.indexOf(current);
    const moves = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: names.length - 1 };
    if (!(event.key in moves)) return;
    event.preventDefault();
    const next = (moves[event.key] + names.length) % names.length;
    select(names[next], { focus: true });
  });
  window.addEventListener('hashchange', () => select(window.location.hash.slice(1)));

  select(window.location.hash.slice(1));
  return { select, current: () => current };
}
