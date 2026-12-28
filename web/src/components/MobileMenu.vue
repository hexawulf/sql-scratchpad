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
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import AppIcon, { type IconName } from './AppIcon.vue';

const props = withDefaults(
  defineProps<{
    top?: AppAction[];
    groups: ActionGroup[];
    label?: string;
    icon?: IconName;
    title?: string;
    ariaLabel?: string;
    buttonTestId?: string;
    menuTestId?: string;
    itemTestIdMode?: 'mobile' | 'btn';
    align?: 'left' | 'right';
  }>(),
  {
    top: () => [],
    label: undefined,
    icon: 'more',
    title: 'More actions',
    ariaLabel: undefined,
    buttonTestId: 'mobile-more-btn',
    menuTestId: 'mobile-menu',
    itemTestIdMode: 'mobile',
    align: 'right',
  },
);

const open = ref(false);
const root = ref<HTMLDivElement | null>(null);
const button = ref<HTMLButtonElement | null>(null);
const menu = ref<HTMLDivElement | null>(null);

const items = (): HTMLElement[] => [
  ...(menu.value?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? []),
];

function itemTestId(id: string): string {
  return props.itemTestIdMode === 'btn' ? `${id}-btn` : `mobile-menu-${id}`;
}

function close(restoreFocus = true): void {
  open.value = false;
  if (restoreFocus) void nextTick(() => button.value?.focus());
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

function handleOutsideClick(e: MouseEvent): void {
  if (open.value && root.value && !root.value.contains(e.target as Node)) {
    close(false);
  }
}

watch(open, (isOpen) => {
  if (typeof document === 'undefined') return;
  if (isOpen) document.addEventListener('mousedown', handleOutsideClick);
  else document.removeEventListener('mousedown', handleOutsideClick);
});

onBeforeUnmount(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('mousedown', handleOutsideClick);
  }
});

function onKeydown(e: KeyboardEvent): void {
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
  <div ref="root" class="menu-anchor">
    <button
      ref="button"
      type="button"
      class="tb-btn"
      :title="title"
      :aria-label="label ? undefined : (ariaLabel ?? title)"
      :data-testid="buttonTestId"
      aria-haspopup="menu"
      :aria-expanded="open"
      @click="toggle"
    >
      <span v-if="label">{{ label }}</span>
      <AppIcon :name="label ? 'chevron-down' : icon" :size="label ? 14 : 16" />
    </button>
    <div
      v-show="open"
      ref="menu"
      class="mobile-menu"
      :class="{ 'align-left': align === 'left' }"
      role="menu"
      :aria-label="ariaLabel ?? title"
      :data-testid="menuTestId"
      @keydown="onKeydown"
    >
      <button
        v-for="action in top"
        :key="action.id"
        type="button"
        role="menuitem"
        class="menu-item"
        :data-testid="itemTestId(action.id)"
        :disabled="action.disabled"
        @click="runAction(action)"
      >
        {{ action.menuLabel ?? action.label }}
      </button>
      <template v-for="(group, gIdx) in groups" :key="group.id">
        <div
          v-if="!group.label && (gIdx > 0 || top.length > 0)"
          class="menu-separator"
          role="separator"
        ></div>
        <div
          :role="group.label && 'group'"
          :aria-labelledby="group.label && `${menuTestId}-${group.id}`"
        >
          <span v-if="group.label" :id="`${menuTestId}-${group.id}`" class="menu-group-label">{{
            group.label
          }}</span>
          <button
            v-for="action in group.actions"
            :key="action.id"
            type="button"
            role="menuitem"
            class="menu-item"
            :data-testid="itemTestId(action.id)"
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
  border-radius: calc(var(--radius) + 2px);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
}

.mobile-menu.align-left {
  left: 0;
  right: auto;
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
  padding: 7px 12px;
  border: none;
  border-radius: var(--radius);
  background: transparent;
  color: var(--text-primary);
  font-size: 13px;
  cursor: pointer;
}

.menu-item:hover:not(:disabled),
.menu-item:focus-visible {
  background: var(--bg-hover);
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}

.menu-item:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

@media (max-width: 767px) {
  .menu-item {
    padding: 9px 12px;
    font-size: 14px;
  }
}
</style>
