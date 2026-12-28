<script lang="ts">
export interface AppAction {
  id: string;
  label: string;
  /** If the menu has more room than the toolbar. */
  menuLabel?: string;
  title: string;
  disabled?: boolean;
  run: () => unknown;
}
export interface ActionGroup {
  id: string;
  /** Without a label, the group stands after a line, or at the right of the toolbar. */
  label?: string;
  actions: AppAction[];
}
</script>

<script setup lang="ts">
import { nextTick, ref } from 'vue';

defineProps<{ top: AppAction[]; groups: ActionGroup[] }>();

const open = ref(false);
const button = ref<HTMLButtonElement | null>(null);
const menu = ref<HTMLDivElement | null>(null);

const items = (): HTMLElement[] => [
  ...(menu.value?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []),
];

function close(): void {
  open.value = false;
  void nextTick(() => button.value?.focus());
}

function toggle(): void {
  if (open.value) return close();
  open.value = true;
  void nextTick(() => items()[0]?.focus());
}

function runAction(action: AppAction): void {
  open.value = false;
  action.run();
}

function onKeydown(e: KeyboardEvent): void {
  // Tab closes it like a native menu.
  if (e.key === 'Tab') return close();
  const all = items();
  const idx = all.indexOf(document.activeElement as HTMLElement);
  const next = {
    ArrowDown: (idx + 1) % all.length,
    ArrowUp: (idx - 1 + all.length) % all.length,
    Home: 0,
    End: all.length - 1,
    Escape: null,
  }[e.key];
  if (next === undefined) return;
  e.preventDefault();
  if (next === null) close();
  else all[next]?.focus();
}
</script>

<template>
  <div class="menu-anchor">
    <button
      ref="button"
      type="button"
      class="tb-btn"
      title="More actions"
      data-testid="mobile-more-btn"
      aria-haspopup="menu"
      :aria-expanded="open"
      @click="toggle"
    >
      ⋯
    </button>
    <div
      v-show="open"
      ref="menu"
      class="mobile-menu"
      role="menu"
      aria-label="More actions"
      data-testid="mobile-menu"
      @keydown="onKeydown"
    >
      <button
        v-for="action in top"
        :key="action.id"
        type="button"
        role="menuitem"
        class="menu-item"
        :data-testid="`mobile-menu-${action.id}`"
        :disabled="action.disabled"
        @click="runAction(action)"
      >
        {{ action.menuLabel ?? action.label }}
      </button>
      <template v-for="group in groups" :key="group.id">
        <div v-if="!group.label" class="menu-separator" role="separator"></div>
        <div :role="group.label && 'group'" :aria-labelledby="group.label && `menu-${group.id}`">
          <span v-if="group.label" :id="`menu-${group.id}`" class="menu-group-label">{{
            group.label
          }}</span>
          <button
            v-for="action in group.actions"
            :key="action.id"
            type="button"
            role="menuitem"
            class="menu-item"
            :data-testid="`mobile-menu-${action.id}`"
            :disabled="action.disabled"
            @click="runAction(action)"
          >
            {{ action.menuLabel ?? action.label }}
          </button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.menu-anchor {
  position: relative;
  display: inline-flex;
}

.mobile-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 60;
  min-width: 190px;
  display: flex;
  flex-direction: column;
  padding: 4px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
}

.menu-group-label {
  display: block;
  padding: 8px 12px 2px;
  color: var(--text-muted);
  font-size: 11.5px;
}

.menu-separator {
  margin: 4px 0;
  border-top: 1px solid var(--border);
}

.menu-item {
  display: block;
  width: 100%;
  text-align: left;
  padding: 9px 12px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-primary);
  font-size: 14px;
  cursor: pointer;
}

.menu-item:hover:not(:disabled),
.menu-item:focus-visible {
  background: var(--bg-hover);
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.menu-item:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
