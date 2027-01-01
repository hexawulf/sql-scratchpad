import type { SchemaColumn, SchemaForeignKey, SchemaTable } from '@sql-scratchpad/shared';

const CH = 7.3;
const ROW = 20;
const HEAD = 26;
const PAD = 10;
const GAPX = 90;
const GAPY = 28;
const MAXC = 12;
const MAX_BOX_W = 320;
const COMPACT_THRESHOLD = 60;
const MAX_TABLES = 200;
/** Each line takes one lane in every layer it crosses. */
const MAX_LANES = 10_000;

export interface DiagramColumnRow {
  name: string;
  displayName: string;
  type: string;
  displayType: string;
  badge: string;
  y: number;
}

export interface DiagramBox {
  name: string;
  displayName: string;
  x: number;
  y: number;
  w: number;
  h: number;
  columns: DiagramColumnRow[];
  moreCount: number;
  moreY: number;
}

export interface EdgeSegment {
  kind: 'line' | 'cubic';
  x1: number;
  y1: number;
  cx1?: number;
  cy1?: number;
  cx2?: number;
  cy2?: number;
  x2: number;
  y2: number;
}

export interface DiagramEdge {
  id: string;
  fromTable: string;
  toTable: string;
  fromColumns: string[];
  toColumns: string[];
  label: string;
  path: string;
  crowsFootPath: string;
  segments: EdgeSegment[];
}

export interface DiagramLayout {
  kind: 'empty' | 'too-large' | 'ok';
  tableCount: number;
  compact: boolean;
  width: number;
  height: number;
  boxes: DiagramBox[];
  edges: DiagramEdge[];
  relations: string[];
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 1) return text.length <= 1 ? text : '…';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

function formatColList(cols: string[]): string {
  return cols.length > 1 ? `(${cols.join(', ')})` : (cols[0] ?? '');
}

export function formatRelationText(fromTable: string, fk: SchemaForeignKey): string {
  return `${fromTable}.${formatColList(fk.columns)} references ${fk.refTable}.${formatColList(fk.refColumns)}`;
}

function pickVisibleColumns(
  table: SchemaTable,
  keyCols: Set<string>,
  compact: boolean,
): { shown: SchemaColumn[]; more: number } {
  if (compact) {
    const keys = table.columns.filter((c) => c.key === 'PRI' || keyCols.has(c.name));
    const shown = keys.slice(0, MAXC);
    return { shown, more: Math.max(0, keys.length - shown.length) };
  }
  if (table.columns.length <= MAXC) {
    return { shown: table.columns, more: 0 };
  }
  const priority: SchemaColumn[] = [];
  const rest: SchemaColumn[] = [];
  for (const col of table.columns) {
    if (col.key === 'PRI' || keyCols.has(col.name)) priority.push(col);
    else rest.push(col);
  }
  const merged = [...priority, ...rest];
  const shown = merged.slice(0, MAXC);
  return { shown, more: table.columns.length - shown.length };
}

interface InternalNode {
  dummy: boolean;
  table?: SchemaTable;
  shown?: SchemaColumn[];
  more?: number;
  fkCols?: Set<string>;
  w: number;
  h: number;
  x: number;
  y: number;
}

export function buildDiagramLayout(tables: SchemaTable[]): DiagramLayout {
  if (tables.length === 0) {
    return {
      kind: 'empty',
      tableCount: 0,
      compact: false,
      width: 0,
      height: 0,
      boxes: [],
      edges: [],
      relations: [],
    };
  }
  const tooLarge: DiagramLayout = {
    kind: 'too-large',
    tableCount: tables.length,
    compact: true,
    width: 0,
    height: 0,
    boxes: [],
    edges: [],
    relations: [],
  };
  if (tables.length > MAX_TABLES) return tooLarge;

  const compact = tables.length > COMPACT_THRESHOLD;
  const by = new Map<string, SchemaTable>(tables.map((t) => [t.name, t]));

  // Track both outgoing FK columns and incoming referenced columns so they stay visible.
  const importantCols = new Map<string, Set<string>>();
  const ensureSet = (name: string): Set<string> => {
    let s = importantCols.get(name);
    if (!s) {
      s = new Set();
      importantCols.set(name, s);
    }
    return s;
  };
  for (const t of tables) {
    const outSet = ensureSet(t.name);
    for (const fk of t.foreignKeys) {
      for (const c of fk.columns) outSet.add(c);
      if (by.has(fk.refTable)) {
        const refSet = ensureSet(fk.refTable);
        for (const c of fk.refColumns) refSet.add(c);
      }
    }
  }

  // Assign layers: referenced tables on the left, referencing tables on the right.
  const visiting = new Set<string>();
  const layer = new Map<string, number>();
  const depth = (name: string): number => {
    const cached = layer.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) return -1; // Cycle edge does not deepen
    visiting.add(name);
    let d = 0;
    const t = by.get(name)!;
    for (const fk of t.foreignKeys) {
      if (fk.refTable !== name && by.has(fk.refTable)) {
        d = Math.max(d, depth(fk.refTable) + 1);
      }
    }
    visiting.delete(name);
    layer.set(name, d);
    return d;
  };
  for (const t of tables) depth(t.name);

  let laneCount = 0;
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      if (!by.has(fk.refTable)) continue;
      laneCount += Math.max(1, Math.abs(layer.get(fk.refTable)! - layer.get(t.name)!) - 1);
    }
  }
  if (laneCount > MAX_LANES) return tooLarge;

  const cols: string[][] = [];
  for (const t of tables) {
    const l = layer.get(t.name) ?? 0;
    while (cols.length <= l) cols.push([]);
    cols[l]!.push(t.name);
  }

  // Insert dummy lanes for edges that span > 1 layer so no line passes through a box.
  const lanes = new Map<string, string[]>();
  const adj = new Map<string, string[]>();
  const addAdj = (a: string, b: string): void => {
    let list = adj.get(a);
    if (!list) {
      list = [];
      adj.set(a, list);
    }
    list.push(b);
  };

  for (const t of tables) {
    t.foreignKeys.forEach((fk, i) => {
      if (!by.has(fk.refTable) || fk.refTable === t.name) return;
      const lRef = layer.get(fk.refTable)!;
      const lSrc = layer.get(t.name)!;
      if (lRef === lSrc) {
        addAdj(t.name, fk.refTable);
        addAdj(fk.refTable, t.name);
        return;
      }
      const lo = Math.min(lRef, lSrc);
      const hi = Math.max(lRef, lSrc);
      const from = lRef === lo ? fk.refTable : t.name;
      const to = lRef === lo ? t.name : fk.refTable;
      const ids: string[] = [];
      for (let l = lo + 1; l < hi; l++) {
        const id = `\0${t.name}\0${i}\0${l}`;
        cols[l]!.push(id);
        ids.push(id);
      }
      if (ids.length === 0) {
        addAdj(from, to);
        addAdj(to, from);
      } else {
        for (let j = 0; j < ids.length; j++) {
          const id = ids[j]!;
          const prev = ids[j - 1] ?? from;
          const next = ids[j + 1] ?? to;
          addAdj(id, prev);
          addAdj(id, next);
          if (j === 0) addAdj(from, id);
          if (j === ids.length - 1) addAdj(to, id);
        }
      }
      lanes.set(`${t.name}\0${i}`, ids);
    });
  }

  // 4-sweep barycenter ordering using precomputed adjacency (O(T + E + D) per sweep).
  const pos = new Map<string, number>();
  const notePositions = (col: string[]): void => {
    const denom = Math.max(1, col.length - 1);
    for (let i = 0; i < col.length; i++) pos.set(col[i]!, i / denom);
  };
  cols.forEach(notePositions);
  for (let s = 0; s < 4; s++) {
    const order = s % 2 === 1 ? [...cols].reverse() : cols;
    for (const col of order) {
      const weight = new Map<string, number>();
      for (const n of col) {
        const neighbors = adj.get(n);
        if (neighbors && neighbors.length > 0) {
          let sum = 0;
          for (const nb of neighbors) sum += pos.get(nb) ?? 0;
          weight.set(n, sum / neighbors.length);
        } else {
          weight.set(n, pos.get(n) ?? 0);
        }
      }
      col.sort((a, b) => weight.get(a)! - weight.get(b)! || a.localeCompare(b));
      notePositions(col);
    }
  }

  // Measure boxes.
  const nodes = new Map<string, InternalNode>();
  for (const t of tables) {
    const fkCols = new Set(t.foreignKeys.flatMap((f) => f.columns));
    const keyCols = importantCols.get(t.name) ?? fkCols;
    const { shown, more } = pickVisibleColumns(t, keyCols, compact);
    const rawW =
      Math.max(
        t.name.length * CH + 30,
        ...shown.map((x) => (x.name.length + x.type.length + 8) * CH),
        more > 0 ? 14 * CH : 0,
      ) +
      2 * PAD;
    const w = Math.min(Math.max(rawW, 130), MAX_BOX_W);
    const h = HEAD + ROW * (shown.length + (more > 0 ? 1 : 0)) + 8;
    nodes.set(t.name, { dummy: false, table: t, shown, more, fkCols, w, h, x: 0, y: 0 });
  }
  for (const ids of lanes.values()) {
    for (const id of ids) {
      nodes.set(id, { dummy: true, w: 0, h: 8, x: 0, y: 0 });
    }
  }

  // Count same-layer (including self-ref) edges per layer so gutter width always holds them.
  const sameLayerPerCol = new Array<number>(cols.length).fill(0);
  for (const t of tables) {
    const lSrc = layer.get(t.name)!;
    for (const fk of t.foreignKeys) {
      if (!by.has(fk.refTable)) continue;
      if (layer.get(fk.refTable) === lSrc) {
        sameLayerPerCol[lSrc] = (sameLayerPerCol[lSrc] ?? 0) + 1;
      }
    }
  }

  const colHeights = cols.map((c) => {
    if (c.length === 0) return 0;
    return c.reduce((sum, n) => sum + nodes.get(n)!.h + GAPY, -GAPY);
  });
  const totalH = Math.max(0, ...colHeights);

  let x = 30;
  let lastGap = 30;
  for (let l = 0; l < cols.length; l++) {
    const col = cols[l]!;
    const colH = colHeights[l]!;
    let y = 20 + (totalH - colH) / 2;
    const colW = col.reduce((m, n) => Math.max(m, nodes.get(n)!.w), 0);
    for (const n of col) {
      const node = nodes.get(n)!;
      node.x = x;
      node.y = y;
      node.w = colW;
      y += node.h + GAPY;
    }
    const sameCount = sameLayerPerCol[l] ?? 0;
    const neededRight = sameCount > 0 ? 22 + sameCount * 8 + 18 : 0;
    const gap = Math.max(GAPX, neededRight + 16);
    if (l < cols.length - 1) {
      x += colW + gap;
    } else {
      x += colW;
      lastGap = Math.max(30, neededRight + 14);
    }
  }

  const width = Math.ceil(x + lastGap);
  const height = Math.ceil(totalH + 40);

  const yOf = (node: InternalNode, colName: string): number => {
    const shown = node.shown ?? [];
    const idx = shown.findIndex((c) => c.name === colName);
    const raw =
      idx >= 0
        ? node.y + HEAD + ROW * (idx + 0.5) + 3
        : node.y + HEAD + Math.min(shown.length, Math.max(0, shown.length - 0.5)) * ROW + 3;
    return Math.min(Math.max(raw, node.y + HEAD + 6), node.y + node.h - 6);
  };

  // Track landing counts per (table, col) to separate multiple FKs hitting the same target column.
  const targetHits = new Map<string, number>();
  const sameLayerIdx = new Array<number>(cols.length).fill(0);

  const edges: DiagramEdge[] = [];
  const relations: string[] = [];

  for (const t of tables) {
    const b = nodes.get(t.name)!;
    const lSrc = layer.get(t.name)!;
    t.foreignKeys.forEach((fk, i) => {
      relations.push(formatRelationText(t.name, fk));
      const r = nodes.get(fk.refTable);
      if (!r || r.dummy) return;

      const y1 = yOf(b, fk.columns[0] ?? '');
      const hitKey = `${fk.refTable}\0${fk.refColumns[0] ?? ''}`;
      const hitIdx = targetHits.get(hitKey) ?? 0;
      targetHits.set(hitKey, hitIdx + 1);
      const jitter = hitIdx === 0 ? 0 : (hitIdx % 2 === 1 ? 1 : -1) * Math.min(hitIdx * 2, 5);
      let y2 = Math.min(
        Math.max(yOf(r, fk.refColumns[0] ?? '') + jitter, r.y + HEAD + 5),
        r.y + r.h - 5,
      );

      const segments: EdgeSegment[] = [];
      let d: string;
      let dir: -1 | 1;

      if (r.x === b.x) {
        // Same table (self-reference) or same layer: route in dedicated right-side corridor.
        dir = 1;
        if (r === b && Math.abs(y2 - y1) < 6) {
          y2 = y1 + 8 <= b.y + b.h - 5 ? y1 + 8 : y1 - 8;
        }
        const k = sameLayerIdx[lSrc] ?? 0;
        sameLayerIdx[lSrc] = k + 1;
        const offset = 20 + k * 8;
        const xEdge = b.x + b.w;
        const xOut = xEdge + offset;
        d = `M${xEdge} ${y1} H${xOut} V${y2} H${xEdge}`;
        segments.push(
          { kind: 'line', x1: xEdge, y1, x2: xOut, y2: y1 },
          { kind: 'line', x1: xOut, y1, x2: xOut, y2 },
          { kind: 'line', x1: xOut, y1: y2, x2: xEdge, y2 },
        );
      } else {
        dir = r.x < b.x ? -1 : 1;
        let cx = dir < 0 ? b.x : b.x + b.w;
        let cy = y1;
        d = `M${cx} ${cy}`;
        const mid = lanes.get(`${t.name}\0${i}`) ?? [];
        const orderedMid = dir < 0 ? [...mid].reverse() : mid;
        for (const id of orderedMid) {
          const q = nodes.get(id)!;
          const nearX = dir < 0 ? q.x + q.w : q.x;
          const farX = dir < 0 ? q.x : q.x + q.w;
          const qy = q.y + 4;
          const mx = (cx + nearX) / 2;
          d += ` C${mx} ${cy} ${mx} ${qy} ${nearX} ${qy} H${farX}`;
          segments.push(
            {
              kind: 'cubic',
              x1: cx,
              y1: cy,
              cx1: mx,
              cy1: cy,
              cx2: mx,
              cy2: qy,
              x2: nearX,
              y2: qy,
            },
            { kind: 'line', x1: nearX, y1: qy, x2: farX, y2: qy },
          );
          cx = farX;
          cy = qy;
        }
        const endX = dir < 0 ? r.x + r.w : r.x;
        const mx = (cx + endX) / 2;
        d += ` C${mx} ${cy} ${mx} ${y2} ${endX} ${y2}`;
        segments.push({
          kind: 'cubic',
          x1: cx,
          y1: cy,
          cx1: mx,
          cy1: cy,
          cx2: mx,
          cy2: y2,
          x2: endX,
          y2,
        });
      }

      const cx = dir < 0 ? b.x : b.x + b.w;
      const crowsFootPath = `M${cx + dir * 11} ${y1} L${cx} ${y1 - 5} M${cx + dir * 11} ${y1} L${cx} ${y1 + 5}`;
      edges.push({
        id: `${t.name}:${i}:${fk.refTable}`,
        fromTable: t.name,
        toTable: fk.refTable,
        fromColumns: fk.columns,
        toColumns: fk.refColumns,
        label: formatRelationText(t.name, fk),
        path: d,
        crowsFootPath,
        segments,
      });
    });
  }

  // Build final box view models with text truncation only when text actually exceeds box width.
  const boxes: DiagramBox[] = tables.map((t) => {
    const node = nodes.get(t.name)!;
    const maxTitleChars = Math.max(6, Math.floor((node.w - 2 * PAD) / CH));
    const totalColChars = Math.max(12, Math.floor((node.w - 2 * PAD - 40) / CH));
    const shown = node.shown ?? [];
    const fkCols = node.fkCols ?? new Set<string>();
    const columns: DiagramColumnRow[] = shown.map((c, idx) => {
      const badges: string[] = [];
      if (c.key === 'PRI') badges.push('PK');
      if (fkCols.has(c.name)) badges.push('FK');
      let displayName = c.name;
      let displayType = c.type;
      if (c.name.length + c.type.length + 2 > totalColChars) {
        const maxTypeChars = Math.min(c.type.length, Math.max(8, Math.floor(totalColChars * 0.42)));
        const maxNameChars = Math.max(6, totalColChars - maxTypeChars - 2);
        displayName = truncateText(c.name, maxNameChars);
        displayType = truncateText(c.type, maxTypeChars);
      }
      return {
        name: c.name,
        displayName,
        type: c.type,
        displayType,
        badge: badges.join(' '),
        y: node.y + HEAD + ROW * idx + 17,
      };
    });
    return {
      name: t.name,
      displayName: truncateText(t.name, maxTitleChars),
      x: node.x,
      y: node.y,
      w: node.w,
      h: node.h,
      columns,
      moreCount: node.more ?? 0,
      moreY: node.y + HEAD + ROW * shown.length + 17,
    };
  });

  return {
    kind: 'ok',
    tableCount: tables.length,
    compact,
    width,
    height,
    boxes,
    edges,
    relations,
  };
}
