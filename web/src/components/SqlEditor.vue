<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  toggleComment,
} from '@codemirror/commands';
import {
  HighlightStyle,
  bracketMatching,
  defaultHighlightStyle,
  syntaxHighlighting,
} from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { MySQL, sql, type SQLNamespace } from '@codemirror/lang-sql';
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import type { SchemaTree } from '@sql-scratchpad/shared';
import { extractStatementAtCursor, HIDDEN_CHARS_RE } from '../utils/sql-statement';
import { createLazyLoader, loadChunk } from '../utils/lazy-load';

const props = defineProps<{
  tabId: string;
  modelValue: string;
  cursor?: number;
  schema: SchemaTree | null;
  errorLine: number | null;
  theme: 'light' | 'dark';
  running: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
  'update:cursor': [offset: number];
  'run-script': [sql: string, lineOffset: number];
  'run-statement': [sql: string, startLine: number];
  stop: [];
  'load-error': [message: string];
}>();

const hostEl = ref<HTMLDivElement | null>(null);
let view: EditorView | null = null;
let updatingFromProp = false;

/** Undo history, selection and scroll position of the tabs that are not shown. */
const hiddenTabs = new Map<string, { state: EditorState; scroll: StateEffect<unknown> }>();
let newNameOfTab: string | null = null;

const sqlCompartment = new Compartment();
const themeCompartment = new Compartment();

const setErrorLineEffect = StateEffect.define<number | null>();

const errorLineDecoration = Decoration.line({
  attributes: { class: 'cm-error-line', 'data-error-line': 'true' },
});

const errorLineField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    let next = tr.docChanged ? Decoration.none : decorations;
    for (const effect of tr.effects) {
      if (effect.is(setErrorLineEffect)) {
        const lineNum = effect.value;
        if (lineNum !== null && lineNum >= 1 && lineNum <= tr.state.doc.lines) {
          const line = tr.state.doc.line(lineNum);
          next = Decoration.set([errorLineDecoration.range(line.from)]);
        } else {
          next = Decoration.none;
        }
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function buildSqlNamespace(schema: SchemaTree | null): SQLNamespace | undefined {
  if (!schema) return undefined;
  const ns: Record<string, string[]> = {};
  for (const table of schema.tables) {
    ns[table.name] = table.columns.map((c) => c.name);
  }
  for (const v of schema.views) {
    if (!ns[v.name]) ns[v.name] = [];
  }
  return ns;
}

function buildSqlExtension(schema: SchemaTree | null) {
  return sql({
    dialect: MySQL,
    schema: buildSqlNamespace(schema),
    upperCaseKeywords: true,
  });
}

// Dark-mode token colours, each >= 4.5:1 on the dark editor surface (#151b23) and on
// the active-line tint. Light mode keeps CodeMirror's default style.
const darkHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: '#ff7b72' },
  { tag: [t.string, t.special(t.string)], color: '#a5d6ff' },
  { tag: [t.number, t.bool, t.null, t.atom], color: '#79c0ff' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: '#8b949e', fontStyle: 'italic' },
  { tag: [t.typeName, t.standard(t.name), t.function(t.variableName)], color: '#d2a8ff' },
  { tag: [t.propertyName, t.special(t.name)], color: '#ffa657' },
  { tag: t.invalid, color: '#ff9492' },
]);

function buildThemeExtension(theme: 'light' | 'dark') {
  const isDark = theme === 'dark';
  return [
    EditorView.theme(
      {
        '&': {
          height: '100%',
          fontSize: 'var(--code-font-size, 13px)',
          fontFamily: 'var(--font-mono)',
          backgroundColor: 'var(--bg-surface)',
          color: 'var(--text-primary)',
        },
        '.cm-scroller': {
          overflow: 'auto',
          fontFamily: 'var(--font-mono)',
        },
        '.cm-content': {
          caretColor: 'var(--accent)',
          padding: '6px 0',
        },
        '.cm-gutters': {
          backgroundColor: 'var(--bg-header)',
          color: 'var(--text-muted)',
          borderRight: '1px solid var(--border-subtle)',
        },
        '.cm-activeLineGutter': {
          backgroundColor: 'var(--bg-subtle)',
          color: 'var(--text-primary)',
        },
        '.cm-activeLine': {
          backgroundColor: isDark ? 'rgba(20, 184, 166, 0.08)' : 'rgba(13, 148, 136, 0.05)',
        },
        '.cm-error-line': {
          backgroundColor: 'var(--error-line-bg)',
          textDecoration: 'underline wavy var(--danger)',
        },
        '.cm-tooltip': {
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border)',
          color: 'var(--text-primary)',
        },
        '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
          backgroundColor: 'var(--accent-fill)',
          color: 'var(--accent-text)',
        },
      },
      { dark: isDark },
    ),
    isDark
      ? syntaxHighlighting(darkHighlightStyle)
      : syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  ];
}

function runSelectionOrScript(): boolean {
  if (!view) return false;
  const sel = view.state.selection.main;
  if (!sel.empty) {
    const selectedText = view.state.sliceDoc(sel.from, sel.to);
    const startLine = view.state.doc.lineAt(sel.from).number;
    emit('run-script', selectedText, startLine - 1);
  } else {
    emit('run-script', view.state.doc.toString(), 0);
  }
  return true;
}

function runCurrentStatement(): boolean {
  if (!view) return false;
  const docText = view.state.doc.toString();
  const offset = view.state.selection.main.head;
  const stmt = extractStatementAtCursor(docText, offset);
  if (!stmt) return true;
  emit('run-statement', stmt.sql, stmt.startLine);
  return true;
}

// sql-formatter is only used by Format, so it is a separate chunk loaded on first use.
const loadFormatter = createLazyLoader(() => import('../utils/sql-format'));

function formatDocument(): boolean {
  if (!view) return false;
  const raw = view.state.doc.toString();
  if (!raw.trim()) return true;
  void loadChunk(loadFormatter, (msg) => emit('load-error', msg)).then((mod) => {
    // Skip if the chunk failed, the editor is gone, or the text changed while loading.
    if (!mod || !view || view.state.doc.toString() !== raw) return;
    try {
      const formatted = mod.formatSql(raw);
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: formatted },
      });
    } catch {
      // Keep original SQL if the formatter cannot parse incomplete syntax
    }
  });
  return true;
}

function insertText(text: string): void {
  if (!view) return;
  const sel = view.state.selection.main;
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: text },
    selection: { anchor: sel.from + text.length },
  });
  view.focus();
}

function getRunPayload(): { sql: string; lineOffset: number } {
  if (!view) return { sql: props.modelValue, lineOffset: 0 };
  const sel = view.state.selection.main;
  if (!sel.empty) {
    return {
      sql: view.state.sliceDoc(sel.from, sel.to),
      lineOffset: view.state.doc.lineAt(sel.from).number - 1,
    };
  }
  return { sql: view.state.doc.toString(), lineOffset: 0 };
}

function getStatementPayload(): { sql: string; startLine: number } | null {
  const docText = view ? view.state.doc.toString() : props.modelValue;
  const offset = view ? view.state.selection.main.head : (props.cursor ?? 0);
  const stmt = extractStatementAtCursor(docText, offset);
  return stmt ? { sql: stmt.sql, startLine: stmt.startLine } : null;
}

function getExplainPayload(): { sql: string; startLine: number } | null {
  if (view) {
    const sel = view.state.selection.main;
    if (!sel.empty) {
      return {
        sql: view.state.sliceDoc(sel.from, sel.to),
        startLine: view.state.doc.lineAt(sel.from).number,
      };
    }
  }
  return getStatementPayload();
}

/** The shown tab gets another id. It is the same text, so the cursor and undo history stay. */
function renameShownTab(id: string): void {
  newNameOfTab = id;
}

defineExpose({
  renameShownTab,
  formatDocument,
  insertText,
  getRunPayload,
  getStatementPayload,
  getExplainPayload,
  focus: () => view?.focus(),
});

let staleSelection = false;

function createState(): EditorState {
  const customKeymap = keymap.of([
    { key: 'F9', run: () => runSelectionOrScript() },
    { key: 'Mod-Shift-Enter', run: () => runSelectionOrScript() },
    { key: 'Mod-Enter', run: () => runCurrentStatement() },
    { key: 'Mod-/', run: toggleComment },
    { key: 'Mod-Shift-f', run: () => formatDocument() },
    {
      key: 'Escape',
      run: () => {
        if (props.running) {
          emit('stop');
          return true;
        }
        return false;
      },
    },
  ]);

  const initialCursor = Math.min(props.cursor ?? 0, props.modelValue.length);

  return EditorState.create({
    doc: props.modelValue,
    selection: { anchor: initialCursor },
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      highlightSpecialChars({ addSpecialChars: HIDDEN_CHARS_RE }),
      history(),
      drawSelection(),
      bracketMatching(),
      closeBrackets(),
      highlightSelectionMatches(),
      autocompletion(),
      errorLineField,
      EditorView.contentAttributes.of({ 'aria-label': 'SQL editor', tabindex: '0' }),
      sqlCompartment.of(buildSqlExtension(props.schema)),
      themeCompartment.of(buildThemeExtension(props.theme)),
      customKeymap,
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...completionKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (updatingFromProp) return;
        if (update.docChanged) {
          emit('update:modelValue', update.state.doc.toString());
        }
        if (update.selectionSet || update.docChanged) {
          emit('update:cursor', update.state.selection.main.head);
        }
      }),
    ],
  });
}

onMounted(() => {
  if (!hostEl.value) return;

  view = new EditorView({
    state: createState(),
    parent: hostEl.value,
  });

  // The browser keeps the selection of the tab that was shown before. Without this, the first
  // focus with the keyboard would move the cursor there.
  view.contentDOM.addEventListener('focus', () => {
    if (staleSelection) view?.focus();
    staleSelection = false;
  });

  if (props.errorLine !== null) {
    view.dispatch({ effects: setErrorLineEffect.of(props.errorLine) });
  }
});

watch(
  () => [props.tabId, props.modelValue] as const,
  ([tabId, nextValue], [previousId]) => {
    if (!view) return;
    if (tabId !== previousId && tabId === newNameOfTab) {
      newNameOfTab = null;
    } else if (tabId !== previousId) {
      hiddenTabs.set(previousId, { state: view.state, scroll: view.scrollSnapshot() });
      const hidden = hiddenTabs.get(tabId);
      hiddenTabs.delete(tabId);
      view.setState(hidden?.state ?? createState());
      staleSelection = true;
      if (hidden) {
        view.dispatch({
          effects: [
            sqlCompartment.reconfigure(buildSqlExtension(props.schema)),
            themeCompartment.reconfigure(buildThemeExtension(props.theme)),
            setErrorLineEffect.of(null), // it was about another run
            hidden.scroll,
          ],
        });
      }
    }
    const current = view.state.doc.toString();
    if (current === nextValue) return;
    const { from, to } = view.state.selection.main;
    const allSelected = current !== '' && from === 0 && to === current.length;
    updatingFromProp = true;
    try {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: nextValue },
        selection: allSelected
          ? { anchor: 0, head: nextValue.length } // the next key still replaces everything
          : { anchor: Math.min(props.cursor ?? 0, nextValue.length) },
      });
    } finally {
      updatingFromProp = false; // otherwise nothing that is typed would be saved
    }
  },
);

watch(
  () => props.schema,
  (nextSchema) => {
    if (!view) return;
    view.dispatch({
      effects: sqlCompartment.reconfigure(buildSqlExtension(nextSchema)),
    });
  },
);

watch(
  () => props.theme,
  (nextTheme) => {
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.reconfigure(buildThemeExtension(nextTheme)),
    });
  },
);

watch(
  () => props.errorLine,
  (lineNum) => {
    if (!view) return;
    view.dispatch({
      effects: setErrorLineEffect.of(lineNum),
    });
    if (lineNum !== null && lineNum >= 1 && lineNum <= view.state.doc.lines) {
      const line = view.state.doc.line(lineNum);
      view.dispatch({
        effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
      });
    }
  },
);

onBeforeUnmount(() => {
  view?.destroy();
  view = null;
});
</script>

<template>
  <div ref="hostEl" class="sql-editor-host" data-testid="sql-editor" />
</template>

<style scoped>
.sql-editor-host {
  width: 100%;
  height: 100%;
  overflow: hidden;
}
</style>
