<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { SchemaTree } from '@sql-scratchpad/shared';
import type { TextSize } from '../types/state';
import { buildDiagramLayout } from '../utils/diagram-layout';

/** Size of the diagram text, relative to the 12 px that the layout measures with. */
const TEXT_SCALE: Record<TextSize, number> = { normal: 1, large: 14 / 12, presentation: 17 / 12 };
const MIN_SCALE = 11 / 12;

const props = withDefaults(
  defineProps<{
    schema: SchemaTree | null;
    textSize?: TextSize;
  }>(),
  { textSize: 'normal' },
);

const emit = defineEmits<{
  (e: 'preview-table', tableName: string): void;
}>();

const containerRef = ref<HTMLDivElement | null>(null);
const containerW = ref(0);
const containerH = ref(0);
const selectedTable = ref<string | null>(null);

const layout = computed(() => buildDiagramLayout(props.schema?.tables ?? []));

watch(
  () => props.schema?.tables.map((t) => t.name).join('\0') ?? '',
  () => {
    if (
      selectedTable.value &&
      !(props.schema?.tables ?? []).some((t) => t.name === selectedTable.value)
    ) {
      selectedTable.value = null;
    }
  },
);

const connectedTables = computed(() => {
  const sel = selectedTable.value;
  if (!sel) return null;
  const set = new Set<string>([sel]);
  for (const edge of layout.value.edges) {
    if (edge.fromTable === sel || edge.toTable === sel) {
      set.add(edge.fromTable);
      set.add(edge.toTable);
    }
  }
  return set;
});

function isEdgeActive(fromTable: string, toTable: string): boolean {
  const sel = selectedTable.value;
  if (!sel) return true;
  return fromTable === sel || toTable === sel;
}

function isBoxActive(name: string): boolean {
  const set = connectedTables.value;
  if (!set) return true;
  return set.has(name);
}

function toggleTable(name: string): void {
  selectedTable.value = selectedTable.value === name ? null : name;
}

function handleCanvasClick(event: MouseEvent): void {
  const target = event.target as Element | null;
  if (!target?.closest('.diagram-box')) {
    selectedTable.value = null;
  }
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && selectedTable.value !== null) {
    selectedTable.value = null;
  }
}

// Fit the pane, but do not shrink the text by more than 1/12. A bigger diagram scrolls.
const svgDisplaySize = computed(() => {
  const { width, height } = layout.value;
  if (width <= 0 || height <= 0) return { width: 0, height: 0 };
  const full = TEXT_SCALE[props.textSize];
  if (containerW.value <= 0 || containerH.value <= 0) {
    return { width: width * full, height: height * full };
  }
  const padW = Math.max(0, containerW.value - 8);
  const padH = Math.max(0, containerH.value - 8);
  const fitScale = Math.min(full, padW / width, padH / height);
  const scale = Math.max(MIN_SCALE * full, fitScale);
  return {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };
});

let resizeObserver: ResizeObserver | null = null;
onMounted(() => {
  const el = containerRef.value;
  if (!el) return;
  const update = () => {
    containerW.value = el.clientWidth;
    containerH.value = el.clientHeight;
  };
  update();
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(el);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});
</script>

<template>
  <div
    ref="containerRef"
    class="schema-diagram"
    data-testid="schema-diagram"
    @click="handleCanvasClick"
    @keydown="handleKeydown"
  >
    <div v-if="layout.kind === 'empty'" class="diagram-empty" data-testid="diagram-empty">
      No tables yet.
    </div>

    <div
      v-else-if="layout.kind === 'too-large'"
      class="diagram-empty"
      data-testid="diagram-too-large"
    >
      Too many tables or relations to draw a diagram ({{ layout.tableCount }} tables).
    </div>

    <template v-else>
      <div v-if="layout.compact" class="diagram-note">
        Showing keys only for {{ layout.tableCount }} tables.
      </div>
      <div class="diagram-canvas">
        <svg
          class="diagram-svg"
          data-testid="diagram-svg"
          role="group"
          aria-label="Database table diagram"
          :width="svgDisplaySize.width"
          :height="svgDisplaySize.height"
          :viewBox="`0 0 ${layout.width} ${layout.height}`"
        >
          <g class="diagram-edges">
            <g
              v-for="edge in layout.edges"
              :key="edge.id"
              class="diagram-edge"
              :class="{
                dimmed: selectedTable !== null && !isEdgeActive(edge.fromTable, edge.toTable),
                highlighted: selectedTable !== null && isEdgeActive(edge.fromTable, edge.toTable),
              }"
              :data-from="edge.fromTable"
              :data-to="edge.toTable"
            >
              <title>{{ edge.label }}</title>
              <path :d="edge.path" class="edge-line" />
              <path :d="edge.crowsFootPath" class="edge-foot" />
            </g>
          </g>

          <g class="diagram-boxes">
            <g
              v-for="box in layout.boxes"
              :key="box.name"
              class="diagram-box"
              :class="{
                selected: selectedTable === box.name,
                dimmed: selectedTable !== null && !isBoxActive(box.name),
              }"
              @click.stop="toggleTable(box.name)"
              @dblclick.stop="emit('preview-table', box.name)"
            >
              <title>{{ box.name }}</title>
              <rect
                class="box-bg"
                :x="box.x"
                :y="box.y"
                :width="box.w"
                :height="box.h"
                rx="5"
                role="button"
                tabindex="0"
                :aria-label="`Table ${box.name}. Press Enter to highlight relations, double-click to preview.`"
                :aria-pressed="selectedTable === box.name"
                :data-testid="`diagram-table-${box.name}`"
                :data-selected="selectedTable === box.name ? 'true' : 'false'"
                :data-dimmed="selectedTable !== null && !isBoxActive(box.name) ? 'true' : 'false'"
                @keydown.enter.prevent.stop="toggleTable(box.name)"
                @keydown.space.prevent.stop="toggleTable(box.name)"
              />
              <rect
                class="box-head"
                :x="box.x + 0.5"
                :y="box.y + 0.5"
                :width="box.w - 1"
                height="25.5"
                rx="4.5"
              />
              <path class="box-divider" :d="`M${box.x} ${box.y + 26} h${box.w}`" />
              <text class="box-title" :x="box.x + 10" :y="box.y + 18">
                {{ box.displayName }}
              </text>

              <g v-for="col in box.columns" :key="col.name">
                <title>{{ col.name }} : {{ col.type }}</title>
                <text v-if="col.badge" class="col-badge" :x="box.x + 10" :y="col.y">
                  {{ col.badge }}
                </text>
                <text class="col-name" :x="box.x + 46" :y="col.y">
                  {{ col.displayName }}
                </text>
                <text class="col-type" :x="box.x + box.w - 10" :y="col.y" text-anchor="end">
                  {{ col.displayType }}
                </text>
              </g>

              <text v-if="box.moreCount > 0" class="col-more" :x="box.x + 10" :y="box.moreY">
                +{{ box.moreCount }} more
              </text>
            </g>
          </g>
        </svg>
      </div>

      <ul class="sr-only" data-testid="diagram-relations-list" aria-label="Table relations">
        <li v-if="layout.relations.length === 0">No foreign-key relations.</li>
        <li v-for="(rel, idx) in layout.relations" :key="idx">{{ rel }}</li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.schema-diagram {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: auto;
  background: var(--bg-surface);
  color: var(--text-primary);
}
.diagram-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  padding: 24px;
  color: var(--text-muted);
  font-size: 13px;
}
.diagram-note {
  padding: 4px 10px;
  font-size: 11px;
  color: var(--text-muted);
  background: var(--bg-header);
  border-bottom: 1px solid var(--border-subtle);
}
.diagram-canvas {
  display: flex;
  min-width: 100%;
  min-height: 100%;
  align-items: flex-start;
  justify-content: flex-start;
  padding: 4px;
}
.diagram-svg {
  display: block;
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: 12px;
}
.diagram-edge {
  transition: opacity 0.12s ease;
}
.diagram-edge.dimmed {
  opacity: 0.2;
}
.edge-line,
.edge-foot {
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.5;
}
.diagram-edge.highlighted .edge-line,
.diagram-edge.highlighted .edge-foot {
  stroke-width: 2.2;
}
.diagram-box {
  cursor: pointer;
  outline: none;
  transition: opacity 0.12s ease;
}
.diagram-box.dimmed {
  opacity: 0.25;
}
.box-bg {
  fill: var(--bg-elevated);
  stroke: var(--border);
  stroke-width: 1;
}
.diagram-box.selected .box-bg,
.box-bg:focus-visible {
  stroke: var(--focus-ring);
  stroke-width: 2;
  outline: none;
}
.box-head,
.box-divider {
  pointer-events: none;
}
.box-head {
  fill: var(--bg-header);
}
.box-divider {
  stroke: var(--border);
  stroke-width: 1;
}
.box-title {
  fill: var(--text-primary);
  font-weight: 600;
}
.col-badge {
  fill: var(--accent);
  font-size: 9.5px;
  font-weight: 600;
}
.col-name {
  fill: var(--text-primary);
}
.col-type,
.col-more {
  fill: var(--text-muted);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
