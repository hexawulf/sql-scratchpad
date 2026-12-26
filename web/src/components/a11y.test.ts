import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { SchemaTree as SchemaTreeData } from '@sql-scratchpad/shared';
import SchemaTree from './SchemaTree.vue';
import TabBar from './TabBar.vue';
import StatusLog from './StatusLog.vue';
import SqlEditor from './SqlEditor.vue';
import { syncSplitterAria } from '../utils/splitter-aria';

// WCAG 2.1 AA regressions found with axe-core on the running app (2026-12-02).

function luminance(hex: string): number {
  const n = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(n.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

function tokens(block: 'light' | 'dark'): Record<string, string> {
  const css = readFileSync(resolve(import.meta.dirname, '../styles/theme.css'), 'utf8');
  const start =
    block === 'light' ? css.indexOf(':root {') : css.indexOf(":root[data-theme='dark']");
  const body = css.slice(start, css.indexOf('}', start));
  return Object.fromEntries(
    [...body.matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{6});/g)].map((m) => [m[1]!, m[2]!]),
  );
}

const tree: SchemaTreeData = {
  database: 'ws_1234567890ab',
  txOpen: false,
  engine: 'mariadb',
  tables: [
    {
      name: 'Loans',
      columns: [
        { name: 'loan_id', type: 'int(11)', nullable: false, key: 'PRI', default: null, extra: '' },
      ],
      indexes: [{ name: 'PRIMARY', columns: ['loan_id'], unique: true }],
      foreignKeys: [],
      triggers: ['trg_loans'],
    },
  ],
  views: [{ name: 'ActiveLoans' }],
};

describe('accessibility (WCAG 2.1 AA)', () => {
  it('accent text meets 4.5:1 on every light and dark surface it is used on', () => {
    for (const mode of ['light', 'dark'] as const) {
      const t = tokens(mode);
      for (const bg of ['bg-surface', 'bg-header', 'bg-app', 'bg-elevated']) {
        expect(
          contrast(t.accent!, t[bg]!),
          `${mode} --accent on --${bg} (${t.accent} on ${t[bg]})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('SchemaTree: every list item inside a tree group is a treeitem', async () => {
    const wrapper = mount(SchemaTree, { props: { schema: tree, loading: false } });
    for (const label of ['Indexes', 'Triggers', 'Views']) {
      const btn = wrapper.findAll('button.tree-row').find((b) => b.text().includes(label));
      await btn!.trigger('click');
    }
    await flushPromises();
    const items = wrapper.findAll('[role="tree"] li');
    expect(items.length).toBeGreaterThan(6);
    for (const li of items) {
      expect(li.attributes('role'), li.text()).toBe('treeitem');
      expect(li.element.parentElement?.getAttribute('role')).toMatch(/^(tree|group)$/);
    }
  });

  it('TabBar: the tablist holds only tabs; the add button sits outside it', () => {
    const wrapper = mount(TabBar, {
      props: {
        tabs: [
          { id: 't1', title: 'query_1.sql', sql: '', cursor: 0, edited: 0 },
          { id: 't2', title: 'query_2.sql', sql: '', cursor: 0, edited: 0 },
        ],
        activeTabId: 't1',
      },
    });
    const list = wrapper.get('[role="tablist"]');
    expect(list.attributes('aria-label')).toBe('SQL files');
    for (const child of Array.from(list.element.children)) {
      expect(child.getAttribute('role')).toBe('tab');
    }
    expect(list.find('[data-testid="add-tab-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="add-tab-btn"]').exists()).toBe(true);
  });

  it('StatusLog: the scrollable log is keyboard-focusable and named', () => {
    const wrapper = mount(StatusLog, {
      props: {
        entries: [{ id: 1, timestamp: '12:00:00', level: 'info', message: '[12:00:00] ok' }],
      },
    });
    const body = wrapper.get('.status-body');
    expect(body.attributes('tabindex')).toBe('0');
    expect(body.attributes('aria-label')).toBe('Status log');
  });

  it('splitters expose aria-valuenow/min/max and a name', () => {
    document.body.innerHTML = `
      <div class="splitpanes splitpanes--vertical">
        <div class="splitpanes__pane" style="width: 20%"></div>
        <div class="splitpanes__splitter" role="separator" tabindex="0" aria-orientation="vertical"></div>
        <div class="splitpanes__pane" style="width: 80%">
          <div class="splitpanes splitpanes--horizontal">
            <div class="splitpanes__pane" style="height: 44.4%"></div>
            <div class="splitpanes__splitter" role="separator" tabindex="0" aria-orientation="horizontal"></div>
            <div class="splitpanes__pane" style="height: 55.6%"></div>
          </div>
        </div>
      </div>`;
    syncSplitterAria(document.body);
    const [v, h] = Array.from(document.querySelectorAll('.splitpanes__splitter'));
    expect(v!.getAttribute('aria-valuenow')).toBe('20');
    expect(h!.getAttribute('aria-valuenow')).toBe('44');
    for (const el of [v!, h!]) {
      expect(el.getAttribute('aria-valuemin')).toBe('0');
      expect(el.getAttribute('aria-valuemax')).toBe('100');
      expect(el.getAttribute('aria-label')).toBeTruthy();
    }
    document.body.innerHTML = '';
  });

  it('SqlEditor: the editable content has an accessible name', async () => {
    // jsdom has no layout; CodeMirror's measure pass logs an error without these stubs.
    if (typeof Range.prototype.getClientRects !== 'function') {
      Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
      Range.prototype.getBoundingClientRect = () =>
        ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
    }
    const wrapper = mount(SqlEditor, {
      attachTo: document.body,
      props: {
        tabId: 'a',
        modelValue: 'SELECT 1;',
        schema: null,
        errorLine: null,
        theme: 'light',
        running: false,
      },
    });
    await flushPromises();
    expect(wrapper.get('.cm-content').attributes('aria-label')).toBe('SQL editor');
    wrapper.unmount();
  });
});
