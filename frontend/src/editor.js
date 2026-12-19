import { defaultKeymap, history as undoHistory, historyKeymap, indentWithTab, insertNewlineAndIndent } from '@codemirror/commands';
import { java } from '@codemirror/lang-java';
import { python } from '@codemirror/lang-python';
import { MySQL, sql } from '@codemirror/lang-sql';
import {
  bracketMatching,
  getIndentation,
  getIndentUnit,
  HighlightStyle,
  IndentContext,
  indentOnInput,
  indentString,
  indentUnit,
  matchBrackets,
  syntaxHighlighting,
} from '@codemirror/language';
import { countColumn, EditorSelection, EditorState, Prec } from '@codemirror/state';
import { drawSelection, EditorView, keymap, placeholder } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { formatCode } from './format.js';

// GitHub's colour scheme (Primer): red keywords and primitive types, dark
// blue strings, blue numbers and constants, purple method names, orange
// class and type names, grey comments. The colours come from CSS variables,
// so the editor follows light and dark mode.
const codeHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.self, tags.standard(tags.typeName)], color: 'var(--syn-keyword)' },
  { tag: [tags.string, tags.special(tags.string), tags.character], color: 'var(--syn-string)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--syn-number)' },
  { tag: [tags.lineComment, tags.blockComment], color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--syn-operator)' },
  // Java: class names (Scanner, String, Math); SQL: types such as INT.
  { tag: [tags.typeName, tags.className, tags.definition(tags.typeName), tags.standard(tags.name)], color: 'var(--syn-type)' },
  // Java: method names (println, nextInt, main).
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--syn-function)' },
  // SQL: names in backquotes; Java: annotations such as @Override.
  { tag: tags.special(tags.name), color: 'var(--syn-identifier)' },
  { tag: [tags.annotation, tags.meta], color: 'var(--syn-function)' },
]);

const editorTheme = EditorView.theme({
  '&': { fontSize: '16px', backgroundColor: 'var(--editor-bg)', color: 'var(--text)' },
  '.cm-content': { fontFamily: 'var(--mono)', padding: '12px 0', minHeight: '120px', caretColor: 'var(--text)' },
  '.cm-line': { padding: '0 12px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { maxHeight: '45vh', overflow: 'auto' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--selection) !important' },
  '.cm-cursor': { borderLeftColor: 'var(--text)', borderLeftWidth: '2px' },
  '.cm-placeholder': { color: 'var(--muted)' },
  '.cm-matchingBracket': { backgroundColor: 'var(--bracket)', outline: 'none' },
});

// Enter starts a new line indented like the line before it. The SQL
// language only knows indentation inside brackets (it says 0 everywhere
// else), so on its own it would drop the indentation the student typed after
// the first line. After an opening bracket the next line goes a step
// deeper, and the bracket rule wins when it is deeper still;
// after a line that ends a statement (;) the bracket rule alone decides.
function newlineKeepIndent(view) {
  const { state } = view;
  const changes = state.changeByRange((range) => {
    const line = state.doc.lineAt(range.from);
    const before = state.sliceDoc(line.from, range.from);
    // Whitespace around the cursor is replaced by the new indentation.
    const from = line.from + before.replace(/\s+$/, '').length;
    const after = state.sliceDoc(range.to, state.doc.lineAt(range.to).to);
    const to = range.to + (after.length - after.replace(/^\s+/, '').length);
    const cx = new IndentContext(state, { simulateBreak: from });
    const language = getIndentation(cx, from) ?? 0;
    const own = countColumn(/^\s*/.exec(line.text)[0], state.tabSize);
    const endsStatement = /;\s*$/.test(before);
    // A line that opens a bracket indents the next one a step deeper.
    const opens = /[([{]\s*$/.test(before) ? getIndentUnit(state) : 0;
    const indent = endsStatement ? language : Math.max(language, own + opens);
    const insert = `\n${indentString(state, indent)}`;
    return { changes: { from, to, insert }, range: EditorSelection.cursor(from + insert.length) };
  });
  view.dispatch(changes, { scrollIntoView: true, userEvent: 'input' });
  return true;
}

// A closing bracket typed at the start of a line lines up with the line
// that opened the bracket. (The SQL language does not do this itself.)
const dedentClosingBracket = EditorView.inputHandler.of((view, from, to, text) => {
  if (!/^[)\]}]$/.test(text)) return false;
  const { state } = view;
  const line = state.doc.lineAt(from);
  if (state.sliceDoc(line.from, from).trim() !== '') return false;
  const typed = state.update({ changes: { from, to, insert: text } }).state;
  const match = matchBrackets(typed, from + 1, -1);
  if (!match?.matched || !match.end) return false;
  const opener = typed.doc.lineAt(match.end.from);
  const indent = countColumn(/^\s*/.exec(opener.text)[0], state.tabSize);
  const insert = indentString(state, indent) + text;
  view.dispatch({
    changes: { from: line.from, to, insert },
    selection: { anchor: line.from + insert.length },
    userEvent: 'input.type',
  });
  return true;
});

// What differs between the SQL, Java and Python boxes. Java's and Python's
// own grammars know where every line should be indented (Python: a step
// deeper after a line ending in ':'), so Enter simply uses them.
const LANGUAGES = {
  sql: {
    extensions: () => [dedentClosingBracket, sql({ dialect: MySQL }), indentUnit.of('  ')],
    newline: newlineKeepIndent,
    label: 'SQL statement',
    placeholder: 'Type an SQL statement, e.g. SHOW TABLES;',
  },
  java: {
    extensions: () => [java(), indentUnit.of('    ')],
    newline: insertNewlineAndIndent,
    label: 'Java program',
    placeholder: 'Type a Java program with a main method',
  },
  python: {
    extensions: () => [python(), indentUnit.of('    ')],
    newline: insertNewlineAndIndent,
    label: 'Python program',
    placeholder: 'Type a Python program, e.g. print("Hello")',
  },
};

// Creates a code input. language is 'sql', 'java' or 'python'. Running (Ctrl+Enter,
// or getFormattedText from a Run button) first tidies the code in the box;
// onRun then receives the full, tidied text; history is an object with previous(current) / next(current)
// that returns text or null. Enter always starts a new line, indented; Tab
// and Shift+Tab indent and unindent; Ctrl+Enter, or Cmd+Enter on a
// Mac, runs everything in the box.
export function createEditor(
  parent,
  { onRun, onChange, history, language = 'sql', doc = '', placeholderText } = {},
) {
  const lang = LANGUAGES[language];
  if (!lang) throw new Error(`Unknown editor language: ${language}`);
  const setText = (view, text) => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } });
  };

  // Formats the code in the box (one undo step) and resolves to the text
  // to run. Code the formatter cannot parse is left as typed, and so is
  // anything typed while the formatter was loading.
  const getFormattedText = async () => {
    const text = view.state.doc.toString();
    const formatted = await formatCode(language, text);
    if (formatted !== null && formatted !== text && view.state.doc.toString() === text) {
      view.dispatch({
        changes: { from: 0, to: text.length, insert: formatted },
        selection: { anchor: formatted.length },
        userEvent: 'format',
      });
    }
    return view.state.doc.toString();
  };

  const run = () => {
    getFormattedText().then(onRun);
    return true;
  };

  const consoleKeys = keymap.of([
    { key: 'Mod-Enter', run },
    { key: 'Enter', run: lang.newline, shift: lang.newline },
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
      doc,
      extensions: [
        Prec.highest(consoleKeys),
        undoHistory(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        ...lang.extensions(),
        syntaxHighlighting(codeHighlight),
        editorTheme,
        placeholder(placeholderText ?? lang.placeholder),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': lang.label, spellcheck: 'false', autocapitalize: 'off' }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && onChange) onChange(update.state.doc.toString());
        }),
        // Tab indents. Escape then Tab still moves focus out of the box.
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
      ],
    }),
  });

  return {
    view,
    getText: () => view.state.doc.toString(),
    getFormattedText,
    setText: (text) => setText(view, text),
    focus: () => view.focus(),
  };
}

const boxTheme = EditorView.theme({
  '&': {
    fontSize: '14px',
    backgroundColor: 'var(--editor-bg)',
    color: 'var(--text)',
    border: '1px solid var(--border-strong)',
    borderRadius: 'var(--radius-sm)',
  },
  '&.cm-focused': { outline: 'none', borderColor: 'var(--accent)', boxShadow: 'var(--ring)' },
  '.cm-content': { fontFamily: 'var(--mono)', padding: '8px 0', caretColor: 'var(--text)' },
  '.cm-line': { padding: '0 10px' },
  '.cm-scroller': { maxHeight: '40vh', overflow: 'auto' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--selection) !important' },
  '.cm-cursor': { borderLeftColor: 'var(--text)' },
  '.cm-placeholder': { color: 'var(--muted)' },
  '.cm-matchingBracket': { backgroundColor: 'var(--bracket)', outline: 'none' },
});

// A plain code box with the same colours as the console, for the teacher's
// answer programs and queries. id goes on the editable area, so a label
// can point at it; onChange receives the text after every edit.
export function createCodeBox(parent, { language = 'sql', doc = '', id, label, placeholderText, minLines = 3, onChange } = {}) {
  const lang = LANGUAGES[language];
  if (!lang) throw new Error(`Unknown editor language: ${language}`);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        Prec.highest(keymap.of([{ key: 'Enter', run: lang.newline, shift: lang.newline }])),
        undoHistory(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        ...lang.extensions(),
        syntaxHighlighting(codeHighlight),
        boxTheme,
        EditorView.theme({ '.cm-content': { minHeight: `${minLines * 1.5 + 1}em` } }),
        placeholder(placeholderText ?? ''),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          ...(id ? { id } : {}),
          'aria-label': label ?? lang.label,
          spellcheck: 'false',
          autocapitalize: 'off',
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && onChange) onChange(update.state.doc.toString());
        }),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
      ],
    }),
  });
  return { view, getText: () => view.state.doc.toString(), focus: () => view.focus() };
}

// Shortcut labels on the page say Ctrl; on a Mac the key is Cmd.
export function showModifierKeys() {
  const platform = navigator.userAgentData?.platform ?? navigator.platform ?? '';
  if (!/mac|iphone|ipad/i.test(platform)) return;
  for (const node of document.querySelectorAll('.mod-key')) node.textContent = '⌘';
}
