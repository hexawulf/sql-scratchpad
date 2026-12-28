import { describe, expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import SettingsDrawer from './SettingsDrawer.vue';
import { createDefaultSettings } from '../utils/storage';
import { CHUNK_LOAD_ERROR, createLazyLoader, loadChunk } from '../utils/lazy-load';

describe('WP1 SettingsDrawer keyboard and focus behavior', () => {
  it('SettingsDrawer closes on Escape, traps Tab focus, and restores focus on close', async () => {
    const opener = document.createElement('button');
    opener.textContent = 'Session';
    document.body.appendChild(opener);
    opener.focus();

    const wrapper = mount(SettingsDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        settings: createDefaultSettings(),
        disabled: false,
      },
    });
    await flushPromises();

    // Escape closes the drawer
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(wrapper.emitted('close'), 'Escape should close SettingsDrawer').toHaveLength(1);

    // Focus moved inside the drawer
    const drawerEl = wrapper.get('[data-testid="settings-drawer"]').element as HTMLElement;
    expect(drawerEl.contains(document.activeElement), 'Focus should move into SettingsDrawer').toBe(
      true,
    );

    // Shift+Tab from first focusable wraps to last
    const focusables = drawerEl.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled])',
    );
    expect(focusables.length).toBeGreaterThan(2);
    focusables[0]!.focus();
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);

    // Closing restores focus to opener
    await wrapper.setProps({ open: false });
    await flushPromises();
    expect(document.activeElement).toBe(opener);

    wrapper.unmount();
    opener.remove();
  });

  it('loadChunk reports reload message on failure and resets cache for retry', async () => {
    const errors: string[] = [];
    let attempts = 0;
    const loader = createLazyLoader(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('chunk missing');
      return { loaded: true };
    });

    expect(await loadChunk(loader, (m) => errors.push(m))).toBeNull();
    expect(errors).toEqual([CHUNK_LOAD_ERROR]);
    expect(CHUNK_LOAD_ERROR).toBe('This part could not be loaded. Reload the page and try again.');

    expect(await loadChunk(loader, (m) => errors.push(m))).toEqual({ loaded: true });
    expect(errors).toHaveLength(1);
  });
});
