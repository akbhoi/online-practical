import { defaultKeymap, history as undoHistory, historyKeymap, insertNewlineAndIndent } from '@codemirror/commands';
import { MySQL, sql } from '@codemirror/lang-sql';
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { EditorState, Prec } from '@codemirror/state';
import { drawSelection, EditorView, keymap, placeholder } from '@codemirror/view';
import { tags } from '@lezer/highlight';

// Colours come from CSS variables so the editor follows light and dark mode.
const sqlHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--syn-keyword)', fontWeight: '600' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--syn-string)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--syn-number)' },
  { tag: [tags.lineComment, tags.blockComment], color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--syn-operator)' },
  { tag: [tags.typeName, tags.standard(tags.name)], color: 'var(--syn-type)' },
  { tag: tags.special(tags.name), color: 'var(--syn-identifier)' },
]);

const editorTheme = EditorView.theme({
  '&': { fontSize: '16px', backgroundColor: 'var(--editor-bg)', color: 'var(--text)' },
  '.cm-content': { fontFamily: 'var(--mono)', padding: '10px 0', caretColor: 'var(--text)' },
  '.cm-line': { padding: '0 12px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { minHeight: '96px', maxHeight: '40vh', overflow: 'auto' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--selection) !important' },
  '.cm-cursor': { borderLeftColor: 'var(--text)', borderLeftWidth: '2px' },
  '.cm-placeholder': { color: 'var(--muted)' },
  '.cm-matchingBracket': { backgroundColor: 'var(--bracket)', outline: 'none' },
});

function endsWithSemicolon(text) {
  return /;\s*$/.test(text) && text.trim() !== ';';
}

// Creates the SQL input. onRun receives the full text; history is an object
// with previous(current) / next(current) that returns text or null.
// enterRuns: Enter runs a finished statement like the mysql client; turn it
// off where people write longer scripts and run them with Ctrl+Enter.
export function createEditor(
  parent,
  { onRun, history, enterRuns = true, placeholderText = 'Type an SQL statement, e.g. SHOW TABLES;' },
) {
  const setText = (view, text) => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } });
  };

  const run = (view) => {
    onRun(view.state.doc.toString());
    return true;
  };

  const consoleKeys = keymap.of([
    { key: 'Mod-Enter', run },
    { key: 'Shift-Enter', run: insertNewlineAndIndent },
    {
      // Like the mysql client: Enter runs once the statement ends with ";"
      // and the cursor is at the end; otherwise it starts a new line.
      key: 'Enter',
      run: (view) => {
        const { state } = view;
        const text = state.doc.toString();
        const cursor = state.selection.main;
        const atEnd = cursor.empty && text.slice(cursor.head).trim() === '';
        if (enterRuns && atEnd && endsWithSemicolon(text)) return run(view);
        return insertNewlineAndIndent(view);
      },
    },
    {
      key: 'ArrowUp',
      run: (view) => {
        const { state } = view;
        const cursor = state.selection.main;
        if (!cursor.empty || state.doc.lineAt(cursor.head).number !== 1) return false;
        const text = history.previous(state.doc.toString());
        if (text === null) return false;
        setText(view, text);
        return true;
      },
    },
    {
      key: 'ArrowDown',
      run: (view) => {
        const { state } = view;
        const cursor = state.selection.main;
        if (!cursor.empty || state.doc.lineAt(cursor.head).number !== state.doc.lines) return false;
        const text = history.next();
        if (text === null) return false;
        setText(view, text);
        return true;
      },
    },
  ]);

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: '',
      extensions: [
        Prec.highest(consoleKeys),
        undoHistory(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        sql({ dialect: MySQL }),
        syntaxHighlighting(sqlHighlight),
        editorTheme,
        placeholder(placeholderText),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': 'SQL statement', spellcheck: 'false', autocapitalize: 'off' }),
        keymap.of([...defaultKeymap, ...historyKeymap]),
      ],
    }),
  });

  return {
    view,
    getText: () => view.state.doc.toString(),
    setText: (text) => setText(view, text),
    focus: () => view.focus(),
  };
}
