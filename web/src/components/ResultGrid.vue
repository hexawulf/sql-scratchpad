<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useVirtualizer } from '@tanstack/vue-virtual';
import type { ColumnMeta } from '@sql-scratchpad/shared';
import type { TextSize } from '../types/state';
import { computeColumnWidths } from '../utils/column-widths';
import {
  compareNumeric,
  formatCellText,
  isNumericColumnType,
  isNumericValue,
  toMarkdownTable,
  toTsv,
} from '../utils/export-grid';
import { formatRowCount } from '../utils/status-format';

const props = withDefaults(
  defineProps<{
    columns: ColumnMeta[];
    rows: unknown[][];
    truncated?: boolean;
    textSize?: TextSize;
  }>(),
  { textSize: 'normal' },
);

const emit = defineEmits<{
  'inspect-cell': [payload: { columnName: string; columnType: string; value: unknown }];
}>();

const rowHeight = computed(() =>
  props.textSize === 'presentation' ? 38 : props.textSize === 'large' ? 32 : 28,
);
const charWidth = computed(() =>
  props.textSize === 'presentation' ? 12 : props.textSize === 'large' ? 9.6 : 7.6,
);

const scrollEl = ref<HTMLDivElement | null>(null);
const containerW = ref(900);
const sortCol = ref<number | null>(null);
const sortDir = ref<'asc' | 'desc'>('asc');
const activeCell = ref<{ row: number; col: number } | null>(null);
const copyFeedback = ref<string>('');

let resizeObserver: ResizeObserver | null = null;
// The grid element comes and goes with the columns: it is not there before the first result.
watch(scrollEl, (el) => {
  resizeObserver?.disconnect();
  if (!el) return;
  containerW.value = el.clientWidth || 900;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (scrollEl.value && scrollEl.value.clientWidth > 0) {
        containerW.value = scrollEl.value.clientWidth;
      }
    });
    resizeObserver.observe(el);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});

watch(
  () => [props.columns, props.rows],
  () => {
    sortCol.value = null;
    sortDir.value = 'asc';
    activeCell.value = null;
  },
);

const numericFlags = computed(() => props.columns.map((c) => isNumericColumnType(c.type)));

const sortedRows = computed<unknown[][]>(() => {
  if (sortCol.value === null) return props.rows;
  const idx = sortCol.value;
  const dir = sortDir.value === 'asc' ? 1 : -1;
  const colNumeric = numericFlags.value[idx] ?? false;

  return [...props.rows].sort((a, b) => {
    const av = a[idx];
    const bv = b[idx];
    if (av === null || av === undefined) return bv === null || bv === undefined ? 0 : 1;
    if (bv === null || bv === undefined) return -1;
    if (colNumeric || (isNumericValue(av) && isNumericValue(bv))) {
      const order = compareNumeric(av, bv);
      if (!Number.isNaN(order)) return order * dir;
    }
    return String(av).localeCompare(String(bv)) * dir;
  });
});

const rowVirtualizer = useVirtualizer(
  computed(() => ({
    count: sortedRows.value.length,
    getScrollElement: () => scrollEl.value,
    estimateSize: () => rowHeight.value,
    overscan: 12,
  })),
);

watch(rowHeight, () => rowVirtualizer.value.measure(), { flush: 'post' });

const virtualItems = computed(() => rowVirtualizer.value.getVirtualItems());
const totalSize = computed(() => rowVirtualizer.value.getTotalSize());

const colWidths = computed(() =>
  computeColumnWidths(props.columns, props.rows, containerW.value, charWidth.value),
);

const gridTemplateColumns = computed(() => {
  const cols = colWidths.value.map((w) => `${w}px`);
  return `48px ${cols.join(' ')}`;
});

function toggleSort(colIdx: number): void {
  if (sortCol.value === colIdx) {
    if (sortDir.value === 'asc') {
      sortDir.value = 'desc';
    } else {
      sortCol.value = null;
      sortDir.value = 'asc';
    }
  } else {
    sortCol.value = colIdx;
    sortDir.value = 'asc';
  }
}

function selectCell(row: number, col: number): void {
  activeCell.value = { row, col };
  scrollEl.value?.focus({ preventScroll: true });
}

function openCell(row: number, col: number): void {
  const column = props.columns[col];
  if (!column) return;
  activeCell.value = { row, col };
  emit('inspect-cell', {
    columnName: column.name,
    columnType: column.type,
    value: sortedRows.value[row]?.[col],
  });
}

function handleGridKeydown(event: KeyboardEvent): void {
  const rowCount = sortedRows.value.length;
  const colCount = props.columns.length;
  if (rowCount === 0 || colCount === 0) return;

  // Enter on a column title sorts.
  if (event.key === 'Enter' && event.target !== scrollEl.value) return;
  if (event.key === 'Enter' && activeCell.value) {
    event.preventDefault();
    openCell(activeCell.value.row, activeCell.value.col);
    return;
  }

  // The first arrow key selects the first cell.
  const cur = activeCell.value ?? { row: event.key === 'ArrowDown' ? -1 : 0, col: 0 };
  let nextRow = cur.row;
  let nextCol = cur.col;
  if (event.key === 'ArrowDown') nextRow = Math.min(rowCount - 1, cur.row + 1);
  else if (event.key === 'ArrowUp') nextRow = Math.max(0, cur.row - 1);
  else if (event.key === 'ArrowRight') nextCol = Math.min(colCount - 1, cur.col + 1);
  else if (event.key === 'ArrowLeft') nextCol = Math.max(0, cur.col - 1);
  else return;

  event.preventDefault();
  activeCell.value = { row: nextRow, col: nextCol };
  if (nextRow !== cur.row) {
    rowVirtualizer.value.scrollToIndex(nextRow, { align: 'auto' });
  }
  if (nextCol !== cur.col) void nextTick(() => scrollToColumn(nextCol));
}

function scrollToColumn(col: number): void {
  const el = scrollEl.value;
  if (!el) return;
  // Column 0 also shows the row numbers.
  const left = col === 0 ? 0 : colWidths.value.slice(0, col).reduce((sum, w) => sum + w, 48);
  const right = colWidths.value.slice(0, col + 1).reduce((sum, w) => sum + w, 48);
  if (left < el.scrollLeft || right - left > el.clientWidth) el.scrollLeft = left;
  else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
}

async function copyAs(format: 'tsv' | 'md'): Promise<void> {
  const text =
    format === 'tsv'
      ? toTsv(props.columns, sortedRows.value)
      : toMarkdownTable(props.columns, sortedRows.value);
  try {
    await navigator.clipboard.writeText(text);
    copyFeedback.value = format === 'tsv' ? 'Copied TSV' : 'Copied Markdown';
    window.setTimeout(() => {
      copyFeedback.value = '';
    }, 1800);
  } catch {
    copyFeedback.value = 'Clipboard blocked';
    window.setTimeout(() => {
      copyFeedback.value = '';
    }, 1800);
  }
}

function isCellNumeric(colIdx: number, val: unknown): boolean {
  if (val === null || val === undefined || val === '') return false;
  return (numericFlags.value[colIdx] ?? false) || isNumericValue(val);
}

function isCellNull(val: unknown): boolean {
  return val === null || val === undefined;
}

function isCellEmpty(val: unknown): boolean {
  return val === '';
}
</script>

<template>
  <div class="grid-wrapper">
    <div class="grid-toolbar">
      <div class="grid-counts" data-testid="row-count-summary">
        <span v-if="truncated" class="truncated-badge" data-testid="truncated-notice">
          first {{ rows.length.toLocaleString('en-US') }} rows
        </span>
        <span v-else>{{ formatRowCount(rows.length) }}</span>
      </div>
      <div class="grid-actions">
        <span v-if="copyFeedback" class="copy-feedback">{{ copyFeedback }}</span>
        <button
          type="button"
          class="mini-btn"
          :disabled="columns.length === 0"
          @click="copyAs('tsv')"
        >
          Copy TSV
        </button>
        <button
          type="button"
          class="mini-btn"
          :disabled="columns.length === 0"
          @click="copyAs('md')"
        >
          Copy Markdown
        </button>
      </div>
    </div>

    <div v-if="columns.length === 0" class="grid-empty">Run a query to view results.</div>

    <div
      v-else
      ref="scrollEl"
      class="grid-scroll"
      role="grid"
      tabindex="0"
      aria-label="Query results"
      :aria-rowcount="sortedRows.length + 1"
      :aria-colcount="columns.length + 1"
      data-testid="result-grid"
      @keydown="handleGridKeydown"
    >
      <div class="grid-inner">
        <div
          class="grid-row grid-header"
          role="row"
          aria-rowindex="1"
          :style="{ gridTemplateColumns }"
        >
          <div class="grid-cell row-num-cell" role="columnheader">#</div>
          <button
            v-for="(col, idx) in columns"
            :key="`${idx}-${col.name}`"
            type="button"
            class="grid-cell header-btn"
            :class="{ 'is-numeric': numericFlags[idx] }"
            role="columnheader"
            :aria-sort="sortCol === idx ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'"
            :title="`${col.name} (${col.type})`"
            @click="toggleSort(idx)"
          >
            <span class="col-name">{{ col.name }}</span>
            <span v-if="sortCol === idx" class="sort-indicator">
              {{ sortDir === 'asc' ? '▲' : '▼' }}
            </span>
          </button>
        </div>

        <div class="grid-body" :style="{ height: `${totalSize}px` }">
          <div
            v-for="vRow in virtualItems"
            :key="String(vRow.key)"
            class="grid-row grid-data-row"
            :class="{ 'is-even': vRow.index % 2 === 1 }"
            role="row"
            :aria-rowindex="vRow.index + 2"
            :style="{
              gridTemplateColumns,
              height: `${rowHeight}px`,
              transform: `translateY(${vRow.start}px)`,
            }"
          >
            <div class="grid-cell row-num-cell" role="gridcell">{{ vRow.index + 1 }}</div>
            <div
              v-for="(col, cIdx) in columns"
              :key="`${vRow.index}-${cIdx}-${col.name}`"
              class="grid-cell"
              :class="{
                'is-null': isCellNull(sortedRows[vRow.index]?.[cIdx]),
                'is-empty': isCellEmpty(sortedRows[vRow.index]?.[cIdx]),
                'is-numeric': isCellNumeric(cIdx, sortedRows[vRow.index]?.[cIdx]),
                'is-active': activeCell?.row === vRow.index && activeCell?.col === cIdx,
              }"
              role="gridcell"
              :data-testid="`grid-cell-${vRow.index}-${cIdx}`"
              :title="
                isCellEmpty(sortedRows[vRow.index]?.[cIdx])
                  ? '(empty string)'
                  : formatCellText(sortedRows[vRow.index]?.[cIdx])
              "
              @click="selectCell(vRow.index, cIdx)"
              @dblclick="openCell(vRow.index, cIdx)"
            >
              <span v-if="isCellEmpty(sortedRows[vRow.index]?.[cIdx])" class="empty-pill">
                empty
              </span>
              <template v-else>{{ formatCellText(sortedRows[vRow.index]?.[cIdx]) }}</template>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.grid-wrapper {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.grid-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 10px;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border-subtle);
  font-size: 12px;
}

.grid-counts {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-secondary);
}

.truncated-badge {
  color: var(--warning);
  font-weight: 600;
}

.grid-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.copy-feedback {
  color: var(--success);
  font-size: 11px;
}

.mini-btn {
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-surface);
  cursor: pointer;
  font-size: 12px;
}

.mini-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

.mini-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.grid-empty {
  padding: 18px;
  color: var(--text-muted);
}

.grid-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  font-family: var(--font-mono);
  font-size: var(--code-font-size, 13px);
}

.grid-inner {
  min-width: max-content;
  width: 100%;
}

.grid-row {
  display: grid;
  width: 100%;
  border-bottom: 1px solid var(--border-subtle);
}

.grid-header {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border);
  font-weight: 600;
}

.grid-body {
  position: relative;
  width: 100%;
}

.grid-data-row {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
}

.grid-data-row.is-even {
  background: var(--bg-subtle);
}

.grid-cell {
  padding: 4px 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border-right: 1px solid var(--border-subtle);
  line-height: 1.45;
  cursor: default;
}

.grid-cell.is-active {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
  background: var(--bg-active);
}

.header-btn {
  border-top: none;
  border-bottom: none;
  border-left: none;
  background: transparent;
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 4px;
  font-weight: 600;
}

.header-btn:hover {
  background: var(--bg-hover);
}

.header-btn.is-numeric {
  justify-content: flex-end;
}

.col-name {
  overflow: hidden;
  text-overflow: ellipsis;
}

.sort-indicator {
  font-size: 10px;
  color: var(--accent);
}

.row-num-cell {
  text-align: right;
  color: var(--text-muted);
  background: var(--bg-header);
  user-select: none;
}

.is-numeric {
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.is-null {
  color: var(--null-text);
  font-style: italic;
}

.empty-pill {
  display: inline-block;
  padding: 0 4px;
  border: 1px dashed var(--border);
  border-radius: 3px;
  color: var(--text-muted);
  font-size: 0.85em;
  line-height: 1.2;
}
</style>
