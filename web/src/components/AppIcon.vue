<script lang="ts">
export type IconName =
  | 'play'
  | 'step'
  | 'stop'
  | 'sun'
  | 'moon'
  | 'sliders'
  | 'refresh'
  | 'menu'
  | 'more'
  | 'chevron-down'
  | 'chevron-right'
  | 'close';

const PATHS: Record<IconName, string> = {
  play: 'M4.5 3.2L12.8 8L4.5 12.8Z',
  step: 'M3.5 3.2L10.2 8L3.5 12.8ZM12.5 3.5V12.5',
  stop: 'M4 4H12V12H4Z',
  sun: 'M8 5a3 3 0 1 0 0 6a3 3 0 0 0 0-6ZM8 1.5V3M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1',
  moon: 'M12.5 9.8A5.5 5.5 0 0 1 6.2 3.5a5.5 5.5 0 1 0 6.3 6.3Z',
  sliders: 'M2.5 4.5h11M2.5 8h11M2.5 11.5h11M6 3v3M10.5 6.5v3M5 10v3',
  refresh: 'M13 8a5 5 0 1 1-1.4-3.5M13 2.5V5.5H10',
  menu: 'M2.5 4.5h11M2.5 8h11M2.5 11.5h11',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  'chevron-down': 'M4 6l4 4l4-4',
  'chevron-right': 'M6 4l4 4l-4 4',
  close: 'M4 4l8 8M12 4l-8 8',
};

const FILLED = new Set<IconName>(['play', 'stop']);
</script>

<script setup lang="ts">
withDefaults(
  defineProps<{
    name: IconName;
    size?: number;
  }>(),
  { size: 16 },
);
</script>

<template>
  <svg
    class="app-icon"
    :width="size"
    :height="size"
    viewBox="0 0 16 16"
    aria-hidden="true"
    :fill="FILLED.has(name) ? 'currentColor' : 'none'"
    stroke="currentColor"
    :stroke-width="name === 'more' ? 2.4 : 1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    <path :d="PATHS[name]" />
  </svg>
</template>

<style scoped>
.app-icon {
  display: inline-block;
  flex-shrink: 0;
  vertical-align: middle;
}
</style>
