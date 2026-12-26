import { describe, expect, it } from 'vitest';
import type { EditorTab, HistoryEntry } from '../types/state';
import { mergeWindows, type Shared } from './window-sync';

const tab = (id: string, sql: string, edited = 0): EditorTab => ({
  id,
  title: `${id}.sql`,
  sql,
  cursor: 0,
  edited,
});
const run = (ts: string): HistoryEntry => ({
  ts,
  engine: 'mariadb',
  dataset: 'empty',
  sql: 'SELECT 1',
  summary: '',
});
const state = (tabs: EditorTab[], rest: Partial<Shared> = {}): Shared => ({
  tabs,
  closedTabs: [],
  history: [],
  historyClearedAt: '',
  ...rest,
});
const merge = (mine: Shared, stored: Shared, typedIn: string | null = null) => {
  const result = mergeWindows(mine, stored, typedIn, () => 'new');
  return { ...result, texts: result.tabs.map((t) => `${t.id}=${t.sql}`) };
};

describe('two windows', () => {
  it('keeps the newer text of each tab, and all new tabs', () => {
    const mine = state([tab('a', 'mine', 5), tab('b', 'old', 1), tab('m', 'm')]);
    const stored = state([tab('a', 'old', 4), tab('b', 'theirs', 6), tab('s', 's')]);
    expect(merge(mine, stored, 'a').texts).toEqual(['a=mine', 'b=theirs', 'm=m', 's=s']);
  });

  it('a closed tab does not come back, whichever window is late', () => {
    const closed = state([tab('b', '1')], { closedTabs: ['a'] });
    const late = state([tab('a', '1', 9), tab('b', '1')]);
    expect(merge(closed, late).texts).toEqual(['b=1']);
    expect(merge(late, closed).texts).toEqual(['b=1']);
  });

  it('a tab that is only missing in the storage is not closed', () => {
    expect(merge(state([tab('a', '1'), tab('b', '1')]), state([tab('b', '1')])).texts).toEqual([
      'a=1',
      'b=1',
    ]);
  });

  it('text that was typed here moves to its own tab when the other window changed the tab', () => {
    const mine = state([tab('a', 'mine', 5), tab('b', '1')]);
    const stored = state([tab('a', 'theirs', 6), tab('b', '1')]);
    const both = merge(mine, stored, 'a');
    expect(both.texts).toEqual(['a=theirs', 'new=mine', 'b=1']);
    expect(both.tabs[1]!.title).toBe('a (2).sql');
    expect(both.moved).toEqual({ from: 'a', to: 'new' });
    // Only shown here, not typed
    expect(merge(mine, stored).texts).toEqual(['a=theirs', 'b=1']);
    // Only the title is new
    const renamed = merge(mine, state([{ ...tab('a', 'mine', 6), title: 'x.sql' }]), 'a');
    expect(renamed.moved).toBeUndefined();
    expect(renamed.tabs[0]!.title).toBe('x.sql');
  });

  it('joins the history, and a cleared history stays cleared', () => {
    const mine = state([], { history: [run('3'), run('1')] });
    const stored = state([], { history: [run('2'), run('1')] });
    expect(merge(mine, stored).history.map((h) => h.ts)).toEqual(['3', '2', '1']);
    const cleared = state([], { historyClearedAt: '2' });
    expect(merge(mine, cleared).history.map((h) => h.ts)).toEqual(['3']);
    expect(merge(cleared, stored).history).toEqual([]);
  });

  it('gives the same result in any order, and a second merge changes nothing', () => {
    const one = state([tab('a', 'x', 3), tab('b', 'y', 1)], { closedTabs: ['c'] });
    const two = state([tab('b', 'z', 2), tab('c', 'gone', 8)]);
    expect(merge(one, two).texts.sort()).toEqual(merge(two, one).texts.sort());
    const once = merge(one, two);
    expect(merge(once, once).texts).toEqual(once.texts);
  });

  it('always leaves one tab', () => {
    const last = state([tab('a', '1')]);
    expect(merge(last, state([], { closedTabs: ['a'] })).texts).toEqual(['a=1']);
  });
});
