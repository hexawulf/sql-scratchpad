import { describe, expect, it } from 'vitest';
import { useTabs } from './use-tabs';

const historyEntry = {
  ts: '2026-12-30T00:00:00.000Z',
  engine: 'mariadb' as const,
  dataset: 'empty',
  sql: 'SELECT 1;',
  summary: 'SELECT',
};

describe('query tab titles', () => {
  it('does not reuse a number after closing a tab', () => {
    const state = useTabs(null);
    state.addTab();
    state.addTab();
    state.closeTab(state.tabs.value[1]!.id, () => {});

    state.addTab();

    expect(state.activeTab.value.title).toBe('query_4.sql');
    expect(new Set(state.tabs.value.map((tab) => tab.title)).size).toBe(state.tabs.value.length);
  });

  it('uses the largest open query number and never falls below the tab count', () => {
    const state = useTabs(null);
    state.tabs.value[0]!.title = 'tour.sql';
    state.openTab('query_7.sql', '');

    state.addTab();

    expect(state.activeTab.value.title).toBe('query_8.sql');

    const small = useTabs(null);
    small.tabs.value[0]!.title = 'tour.sql';
    small.openTab('homework.sql', '');
    small.addTab();

    expect(small.activeTab.value.title).toBe('query_3.sql');
  });

  it('ignores query titles with more than six digits', () => {
    const state = useTabs(null);
    state.tabs.value[0]!.title = 'query_99999999999.sql';

    state.addTab();

    expect(state.activeTab.value.title).toBe('query_2.sql');
  });

  it('recognizes query titles without regard to case', () => {
    const state = useTabs(null);
    state.tabs.value[0]!.title = 'QUERY_7.SQL';

    state.addTab();

    expect(state.activeTab.value.title).toBe('query_8.sql');
  });

  it('does not duplicate names when history opens a new tab', () => {
    const state = useTabs(null);
    state.tabs.value[0]!.title = 'tour.sql';
    state.openTab('query_3.sql', 'SELECT 3;');

    state.loadHistory(historyEntry);

    expect(state.activeTab.value.title).toBe('query_4.sql');
  });

  it('does not duplicate names when history replaces a preview tab', () => {
    const state = useTabs(null);
    state.openPreviewTab('Books');
    const preview = state.tabs.value.find((tab) => tab.origin === 'preview')!;
    state.openTab('query_2.sql', 'SELECT 2;');
    state.openTab('query_3.sql', 'SELECT 3;');
    state.activeTabId.value = preview.id;

    state.loadHistory(historyEntry);

    expect(preview.title).toBe('query_5.sql');
  });
});
