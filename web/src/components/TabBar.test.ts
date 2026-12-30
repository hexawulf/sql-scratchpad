import { afterEach, describe, expect, it } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import TabBar from './TabBar.vue';
import type { EditorTab } from '../types/state';

const fileTabs: EditorTab[] = [
  { id: 't1', title: 'query_1.sql', sql: 'SELECT 1;', cursor: 0, edited: 0 },
  { id: 't2', title: 'homework.sql', sql: 'SELECT 2;', cursor: 0, edited: 0 },
];

let mounted: VueWrapper | undefined;

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  document.body.innerHTML = '';
});

function mountTabBar(tabs = fileTabs): VueWrapper {
  mounted = mount(TabBar, {
    attachTo: document.body,
    props: { tabs, activeTabId: 't1' },
  });
  return mounted;
}

describe('TabBar rename', () => {
  it('right-click selects a tab and opens a focused, selected name field', async () => {
    const wrapper = mountTabBar();
    const tab = wrapper.findAll('[role="tab"]')[1]!;

    await tab.trigger('contextmenu', { button: 2 });

    const input = wrapper.get('input[aria-label="Tab name"]');
    expect(wrapper.emitted('select')).toEqual([['t2']]);
    expect(document.activeElement).toBe(input.element);
    expect((input.element as HTMLInputElement).value).toBe('homework');
    expect((input.element as HTMLInputElement).selectionStart).toBe(0);
    expect((input.element as HTMLInputElement).selectionEnd).toBe('homework'.length);
    expect(wrapper.findAll('[role="tab"]')[1]!.isVisible()).toBe(false);
    expect(wrapper.find('[aria-label="Close homework.sql"]').exists()).toBe(false);
  });

  it('F2 opens the rename field on a focused tab', async () => {
    const wrapper = mountTabBar();

    await wrapper.findAll('[role="tab"]')[0]!.trigger('keydown', { key: 'F2' });

    expect(wrapper.find('input[aria-label="Tab name"]').exists()).toBe(true);
  });

  it('does not treat the second click of + as a file-tab double-click', async () => {
    const wrapper = mountTabBar();
    await wrapper.get('[data-testid="add-tab-btn"]').trigger('click', { detail: 1 });
    const tab = wrapper.find('[role="tab"]');
    await tab.trigger('click', { detail: 2 });
    await tab.trigger('dblclick', { detail: 2 });

    expect(wrapper.emitted('add')).toHaveLength(1);
    expect(wrapper.find('input[aria-label="Tab name"]').exists()).toBe(false);
  });

  it('Enter accepts once and returns focus to the tab', async () => {
    const wrapper = mountTabBar();
    const tab = wrapper.findAll('[role="tab"]')[0]!;
    await tab.trigger('contextmenu', { button: 2 });
    const input = wrapper.get('input[aria-label="Tab name"]');
    await input.setValue('changed');

    await input.trigger('keydown.enter');

    expect(wrapper.emitted('rename')).toEqual([['t1', 'changed.sql']]);
    expect(document.activeElement).toBe(wrapper.findAll('[role="tab"]')[0]!.element);
  });

  it('Escape drops edits and returns focus to the tab', async () => {
    const wrapper = mountTabBar();
    await wrapper.findAll('[role="tab"]')[0]!.trigger('contextmenu', { button: 2 });
    const input = wrapper.get('input[aria-label="Tab name"]');
    await input.setValue('changed');

    await input.trigger('keydown.escape');

    expect(wrapper.emitted('rename')).toBeUndefined();
    expect(wrapper.text()).toContain('query_1.sql');
    expect(document.activeElement).toBe(wrapper.findAll('[role="tab"]')[0]!.element);
  });

  it('accepts edits on blur', async () => {
    const wrapper = mountTabBar();
    await wrapper.findAll('[role="tab"]')[0]!.trigger('contextmenu', { button: 2 });
    const input = wrapper.get('input[aria-label="Tab name"]');
    await input.setValue('blurred');

    await input.trigger('blur');

    expect(wrapper.emitted('rename')).toEqual([['t1', 'blurred.sql']]);
  });

  it('does not emit for unchanged names', async () => {
    const wrapper = mountTabBar();
    await wrapper.findAll('[role="tab"]')[0]!.trigger('contextmenu', { button: 2 });

    await wrapper.get('input[aria-label="Tab name"]').trigger('blur');

    expect(wrapper.emitted('rename')).toBeUndefined();
  });

  it('shows the rename tooltip on files and preserves preview guidance', () => {
    const preview: EditorTab = {
      id: 'preview',
      title: 'Books.sql',
      sql: 'SELECT * FROM Books;',
      cursor: 0,
      edited: 0,
      origin: 'preview',
    };
    const wrapper = mountTabBar([fileTabs[0]!, preview]);

    expect(wrapper.findAll('[role="tab"]')[0]!.attributes('title')).toBe('Right-click to rename');
    expect(wrapper.findAll('[role="tab"]')[1]!.attributes('title')).toContain(
      'Right-click to rename',
    );
    expect(wrapper.findAll('[role="tab"]')[1]!.attributes('title')).toContain(
      'Preview: the next table opens in this tab',
    );
  });
});
