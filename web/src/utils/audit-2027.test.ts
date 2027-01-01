import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import type { SchemaTable } from '@sql-scratchpad/shared';
import { normalizeCell } from './exercise-check';
import type { EditorTab } from '../types/state';
import SharedQueryModal from '../components/SharedQueryModal.vue';
import { buildDiagramLayout } from './diagram-layout';
import { classifyForExplain } from './explain-prefix';
import { indentJson } from './indent-json';
import { mayChangeDatabase } from './sql-statement';
import { mergeWindows, type Shared } from './window-sync';

describe('audit of 2027-01-01', () => {
  it('LOGIC-201: Explain refuses a script with a DELIMITER line', () => {
    for (const sql of [
      'SELECT 1\nDELIMITER $\nDELETE FROM books$',
      'DELIMITER $\nSELECT 1$ DELETE FROM books$',
      'EXPLAIN SELECT 1\n  delimiter\t$\nDROP TABLE t$',
    ]) {
      expect(classifyForExplain(sql), sql).toMatchObject({ kind: 'refused' });
    }
    expect(classifyForExplain("SELECT '\nDELIMITER $\n'").kind).toBe('analyze');
    expect(classifyForExplain('SELECT 1 -- DELIMITER $').kind).toBe('analyze');
  });

  it('Explain of a query does not count as a change of the database', () => {
    for (const sql of [
      'WITH a AS (SELECT 1) SELECT * FROM a',
      '( (SELECT 1))',
      'WITH a AS (SELECT 1) ( (SELECT * FROM a))',
      '(SELECT 1) UNION (SELECT 2)',
    ]) {
      const decision = classifyForExplain(sql);
      expect(decision.kind).toBe('analyze');
      expect(mayChangeDatabase((decision as { sql: string }).sql), sql).toBe(false);
    }
    expect(mayChangeDatabase('ANALYZE DELETE FROM t')).toBe(true);
    expect(mayChangeDatabase('ANALYZE WITH a AS (SELECT 1) DELETE FROM t')).toBe(true);
  });

  it('WEB-207: a long chain of ANALYZE is refused at once', () => {
    const t0 = performance.now();
    expect(classifyForExplain('ANALYZE '.repeat(60_000) + 'SELECT 1').kind).toBe('refused');
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('WEB-203: JSON with thousands of levels is not indented', () => {
    expect(indentJson('['.repeat(5000) + ']'.repeat(5000))).toBeNull();
    expect(indentJson('['.repeat(50) + ']'.repeat(50))).toContain('\n');
  });

  it('WEB-202: a diagram with too many long lines is refused at once', () => {
    const fk = (name: string, refTable: string) => ({
      name,
      columns: ['id'],
      refTable,
      refColumns: ['id'],
      onDelete: 'RESTRICT',
      onUpdate: 'RESTRICT',
    });
    const chain = (extra: number): SchemaTable[] =>
      Array.from({ length: 200 }, (_, i) => ({
        name: `t${i}`,
        columns: [
          { name: 'id', type: 'int', nullable: false, key: 'PRI', default: null, extra: '' },
        ],
        indexes: [],
        triggers: [],
        foreignKeys:
          i === 0
            ? []
            : [fk('p', `t${i - 1}`), ...Array.from({ length: extra }, (_, k) => fk(`x${k}`, 't0'))],
      }));
    const t0 = performance.now();
    expect(buildDiagramLayout(chain(5)).kind).toBe('too-large');
    expect(buildDiagramLayout(chain(0)).kind).toBe('ok');
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('LOGIC-205: text typed in a tab in the background is kept as a copy', () => {
    const tab = (id: string, sql: string, edited: number): EditorTab => ({
      id,
      title: `${id}.sql`,
      sql,
      cursor: 0,
      edited,
    });
    const state = (...tabs: EditorTab[]): Shared => ({
      tabs,
      closedTabs: [],
      history: [],
      historyClearedAt: '',
    });
    const mine = state(tab('x', 'typed here', 1), tab('y', '', 1));
    const merged = mergeWindows(
      mine,
      state(tab('x', 'theirs', 2), tab('y', '', 1)),
      null,
      () => 'n',
      new Set(['x']),
    );
    expect(merged.tabs.map((t) => t.sql)).toEqual(['theirs', 'typed here', '']);
    expect([merged.moved, merged.copied]).toEqual([undefined, [{ from: 'x', to: 'n' }]]);
  });

  it('LOGIC-206: a DOUBLE and a DECIMAL with the same value are equal', () => {
    for (const [double, decimal] of [
      [1e-7, '0.0000001'],
      [-2.5e-7, '-0.00000025'],
      [1e21, '1000000000000000000000'],
      [1.5e22, '15000000000000000000000'],
    ]) {
      expect(normalizeCell(double, 'DOUBLE')).toBe(normalizeCell(decimal, 'DECIMAL'));
    }
    expect(normalizeCell(0.1 + 0.2, 'DOUBLE')).toBe(normalizeCell('0.3', 'DECIMAL'));
  });

  it('WEB-201: the dialog of an exercise says how many statements the starter has', () => {
    const query = {
      dataset: 'empty',
      title: 'a.sql',
      sql: `SELECT '${'x'.repeat(200)}'; DELETE FROM Loans`,
      task: 'Count the loans',
      check: { salt: 's', columns: ['n'], rows: 1, ordered: false, set: 'h' },
    };
    const wrapper = mount(SharedQueryModal, {
      props: {
        query,
        datasetTitle: 'Empty',
        effect: 'none',
        opening: false,
        replaced: false,
        exporting: false,
        error: null,
      },
    });
    expect(wrapper.get('[data-testid="shared-starter-count"]').text()).toBe(
      '2 statements. It runs only when you press Run.',
    );
    wrapper.unmount();
  });
});
