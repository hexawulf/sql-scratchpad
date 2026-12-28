import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import type { SchemaTable, SchemaTree } from '@sql-scratchpad/shared';
import { buildDiagramLayout, type DiagramBox, type EdgeSegment } from './diagram-layout';
import SchemaDiagram from '../components/SchemaDiagram.vue';

function col(name: string, type = 'int(11)', key: 'PRI' | 'UNI' | 'MUL' | '' = '') {
  return { name, type, nullable: false, key, default: null, extra: '' };
}

function fk(name: string, columns: string[], refTable: string, refColumns: string[]) {
  return { name, columns, refTable, refColumns, onDelete: 'RESTRICT', onUpdate: 'RESTRICT' };
}

function table(
  name: string,
  columns: ReturnType<typeof col>[],
  foreignKeys: ReturnType<typeof fk>[] = [],
): SchemaTable {
  return { name, columns, indexes: [], foreignKeys, triggers: [] };
}

function segmentIntersectsRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: DiagramBox,
): boolean {
  // Liang-Barsky against strict interior (inset by 0.5px so boundary touches at endpoints don't false-positive)
  const left = box.x + 0.5;
  const right = box.x + box.w - 0.5;
  const top = box.y + 0.5;
  const bottom = box.y + box.h - 0.5;
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;
  const p = [-dx, dx, -dy, dy];
  const q = [x1 - left, right - x1, y1 - top, bottom - y1];
  for (let i = 0; i < 4; i++) {
    const pi = p[i]!;
    const qi = q[i]!;
    if (pi === 0) {
      if (qi < 0) return false;
    } else {
      const r = qi / pi;
      if (pi < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

function sampleSegmentPoints(seg: EdgeSegment): Array<[number, number]> {
  if (seg.kind === 'line') {
    return [
      [seg.x1, seg.y1],
      [seg.x2, seg.y2],
    ];
  }
  const pts: Array<[number, number]> = [];
  const steps = 24;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const x =
      mt * mt * mt * seg.x1 +
      3 * mt * mt * t * seg.cx1! +
      3 * mt * t * t * seg.cx2! +
      t * t * t * seg.x2;
    const y =
      mt * mt * mt * seg.y1 +
      3 * mt * mt * t * seg.cy1! +
      3 * mt * t * t * seg.cy2! +
      t * t * t * seg.y2;
    pts.push([x, y]);
  }
  return pts;
}

function assertCleanGeometry(
  tables: SchemaTable[],
  label: string,
  precomputed?: ReturnType<typeof buildDiagramLayout>,
): ReturnType<typeof buildDiagramLayout> {
  const layout = precomputed ?? buildDiagramLayout(tables);
  expect(layout.kind, `${label}: kind`).toBe('ok');

  const violations: string[] = [];
  // 1. No two boxes overlap
  for (let i = 0; i < layout.boxes.length; i++) {
    const a = layout.boxes[i]!;
    if (a.x < 0 || a.y < 0 || a.x + a.w > layout.width || a.y + a.h > layout.height) {
      violations.push(`${label}: ${a.name} out of bounds`);
    }
    for (let j = i + 1; j < layout.boxes.length; j++) {
      const b = layout.boxes[j]!;
      if (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y) {
        violations.push(`${label}: box ${a.name} overlaps ${b.name}`);
      }
    }
  }

  // 2. No edge crosses any box it does not belong to
  for (const edge of layout.edges) {
    for (const seg of edge.segments) {
      const pts = sampleSegmentPoints(seg);
      for (let k = 0; k < pts.length - 1; k++) {
        const [x1, y1] = pts[k]!;
        const [x2, y2] = pts[k + 1]!;
        for (const box of layout.boxes) {
          if (box.name === edge.fromTable || box.name === edge.toTable) continue;
          if (segmentIntersectsRect(x1, y1, x2, y2, box)) {
            violations.push(
              `${label}: edge ${edge.fromTable}->${edge.toTable} crosses box ${box.name}`,
            );
          }
        }
      }
    }
  }
  expect(violations).toEqual([]);

  return layout;
}

const CAMPUS_TABLES: SchemaTable[] = [
  table('Departments', [col('department_id', 'int(11)', 'PRI'), col('name', 'varchar(80)')]),
  table(
    'Lecturers',
    [
      col('lecturer_id', 'int(11)', 'PRI'),
      col('name', 'varchar(100)'),
      col('department_id', 'int(11)', 'MUL'),
    ],
    [fk('fk_lec_dept', ['department_id'], 'Departments', ['department_id'])],
  ),
  table(
    'Courses',
    [
      col('course_id', 'int(11)', 'PRI'),
      col('title', 'varchar(100)'),
      col('credits', 'int(11)'),
      col('lecturer_id', 'int(11)', 'MUL'),
      col('prerequisite_id', 'int(11)', 'MUL'),
    ],
    [
      fk('fk_course_lec', ['lecturer_id'], 'Lecturers', ['lecturer_id']),
      fk('fk_course_pre', ['prerequisite_id'], 'Courses', ['course_id']),
    ],
  ),
  table(
    'Students',
    [
      col('student_id', 'int(11)', 'PRI'),
      col('first_name', 'varchar(60)'),
      col('last_name', 'varchar(60)'),
      col('department_id', 'int(11)', 'MUL'),
    ],
    [fk('fk_stu_dept', ['department_id'], 'Departments', ['department_id'])],
  ),
  table(
    'Enrolments',
    [
      col('student_id', 'int(11)', 'PRI'),
      col('course_id', 'int(11)', 'PRI'),
      col('term', 'varchar(16)'),
      col('score', 'decimal(5,2)'),
    ],
    [
      fk('fk_enr_stu', ['student_id'], 'Students', ['student_id']),
      fk('fk_enr_crs', ['course_id'], 'Courses', ['course_id']),
    ],
  ),
];

const LIBRARY_TABLES: SchemaTable[] = [
  table('Authors', [col('author_id', 'int(11)', 'PRI'), col('name', 'varchar(100)')]),
  table(
    'Books',
    [
      col('book_id', 'int(11)', 'PRI'),
      col('title', 'varchar(200)'),
      col('author_id', 'int(11)', 'MUL'),
    ],
    [fk('fk_book_author', ['author_id'], 'Authors', ['author_id'])],
  ),
  table('Members', [col('member_id', 'int(11)', 'PRI'), col('name', 'varchar(100)')]),
  table(
    'Loans',
    [
      col('loan_id', 'int(11)', 'PRI'),
      col('book_id', 'int(11)', 'MUL'),
      col('member_id', 'int(11)', 'MUL'),
    ],
    [
      fk('fk_loan_book', ['book_id'], 'Books', ['book_id']),
      fk('fk_loan_member', ['member_id'], 'Members', ['member_id']),
    ],
  ),
];

describe('WP5 diagram layout', () => {
  it('handles empty database', () => {
    const layout = buildDiagramLayout([]);
    expect(layout.kind).toBe('empty');
    expect(layout.boxes).toHaveLength(0);
  });

  it('lays out Campus without overlaps or box crossings', () => {
    const layout = assertCleanGeometry(CAMPUS_TABLES, 'Campus');
    expect(layout.boxes).toHaveLength(5);
    expect(layout.edges).toHaveLength(6);
    expect(layout.relations).toContain('Enrolments.course_id references Courses.course_id');
    expect(layout.relations).toContain('Courses.prerequisite_id references Courses.course_id');
  });

  it('lays out Library without overlaps or box crossings', () => {
    const layout = assertCleanGeometry(LIBRARY_TABLES, 'Library');
    expect(layout.boxes).toHaveLength(4);
    expect(layout.edges).toHaveLength(3);
  });

  it('lays out a cycle (A -> B -> C -> A) cleanly', () => {
    const cycle: SchemaTable[] = [
      table(
        'A',
        [col('id', 'int', 'PRI'), col('b_id', 'int', 'MUL')],
        [fk('f1', ['b_id'], 'B', ['id'])],
      ),
      table(
        'B',
        [col('id', 'int', 'PRI'), col('c_id', 'int', 'MUL')],
        [fk('f2', ['c_id'], 'C', ['id'])],
      ),
      table(
        'C',
        [col('id', 'int', 'PRI'), col('a_id', 'int', 'MUL')],
        [fk('f3', ['a_id'], 'A', ['id'])],
      ),
      table('D', [col('id', 'int', 'PRI')]),
    ];
    const layout = assertCleanGeometry(cycle, 'Cycle');
    expect(layout.edges).toHaveLength(3);
  });

  it('lays out self-reference cleanly', () => {
    const selfRef: SchemaTable[] = [
      table(
        'Categories',
        [col('id', 'int', 'PRI'), col('parent_id', 'int', 'MUL')],
        [fk('fk_self', ['parent_id'], 'Categories', ['id'])],
      ),
    ];
    const layout = assertCleanGeometry(selfRef, 'SelfRef');
    expect(layout.edges).toHaveLength(1);
  });

  it('lays out two foreign keys between the same two tables cleanly', () => {
    const twoFks: SchemaTable[] = [
      table('Teams', [col('team_id', 'int', 'PRI'), col('name', 'varchar(50)')]),
      table(
        'Matches',
        [col('match_id', 'int', 'PRI'), col('home_id', 'int', 'MUL'), col('away_id', 'int', 'MUL')],
        [
          fk('fk_home', ['home_id'], 'Teams', ['team_id']),
          fk('fk_away', ['away_id'], 'Teams', ['team_id']),
        ],
      ),
    ];
    const layout = assertCleanGeometry(twoFks, 'TwoFKs');
    expect(layout.edges).toHaveLength(2);
    expect(layout.edges[0]!.path).not.toBe(layout.edges[1]!.path);
  });

  it('lays out a composite foreign key cleanly', () => {
    const comp: SchemaTable[] = [
      table('Offerings', [col('dept_id', 'int', 'PRI'), col('course_no', 'int', 'PRI')]),
      table(
        'Grades',
        [
          col('grade_id', 'int', 'PRI'),
          col('dept_id', 'int', 'MUL'),
          col('course_no', 'int', 'MUL'),
        ],
        [fk('fk_comp', ['dept_id', 'course_no'], 'Offerings', ['dept_id', 'course_no'])],
      ),
    ];
    const layout = assertCleanGeometry(comp, 'CompositeKey');
    expect(layout.edges).toHaveLength(1);
    expect(layout.relations).toContain(
      'Grades.(dept_id, course_no) references Offerings.(dept_id, course_no)',
    );
  });

  it('ignores references to a missing table without crashing', () => {
    const missing: SchemaTable[] = [
      table(
        'Orphans',
        [col('id', 'int', 'PRI'), col('ghost_id', 'int', 'MUL')],
        [fk('fk_ghost', ['ghost_id'], 'DeletedTable', ['id'])],
      ),
    ];
    const layout = assertCleanGeometry(missing, 'MissingTarget');
    expect(layout.boxes).toHaveLength(1);
    expect(layout.edges).toHaveLength(0);
  });

  it('switches to keys-only above 60 tables and stays under 100 ms for 200 tables', () => {
    const tables200: SchemaTable[] = Array.from({ length: 200 }, (_, i) =>
      table(
        `t_${String(i).padStart(3, '0')}`,
        [
          col('id', 'int(11)', 'PRI'),
          col('parent_id', 'int(11)', 'MUL'),
          col('note', 'varchar(120)'),
          col('extra', 'text'),
        ],
        i > 0
          ? [
              fk(
                `fk_${i}`,
                ['parent_id'],
                `t_${String(Math.floor((i - 1) / 5)).padStart(3, '0')}`,
                ['id'],
              ),
            ]
          : [],
      ),
    );
    const t0 = performance.now();
    const layout = buildDiagramLayout(tables200);
    const elapsed = performance.now() - t0;
    assertCleanGeometry(tables200, '200-tables', layout);
    expect(layout.compact).toBe(true);
    // Non-key columns omitted in compact mode
    expect(layout.boxes[0]!.columns.some((c) => c.name === 'note')).toBe(false);
    expect(elapsed).toBeLessThan(100);
  });

  it('refuses more than 200 tables', () => {
    const tables201 = Array.from({ length: 201 }, (_, i) =>
      table(`t_${i}`, [col('id', 'int', 'PRI')]),
    );
    const layout = buildDiagramLayout(tables201);
    expect(layout.kind).toBe('too-large');
    expect(layout.tableCount).toBe(201);
  });

  it('truncates long table names while preserving full name for tooltip', () => {
    const longName = 'very_long_table_name_that_definitely_exceeds_the_maximum_box_width_in_pixels';
    const layout = assertCleanGeometry([table(longName, [col('id', 'int', 'PRI')])], 'LongName');
    expect(layout.boxes[0]!.name).toBe(longName);
    expect(layout.boxes[0]!.displayName.endsWith('…')).toBe(true);
    expect(layout.boxes[0]!.displayName.length).toBeLessThan(longName.length);
  });

  it('renders hostile HTML table name as text in SchemaDiagram without injecting elements', () => {
    const xssName = '<img src=x onerror=alert(1)>';
    const schema: SchemaTree = {
      database: 'ws_test',
      engine: 'mariadb',
      tables: [table(xssName, [col('id', 'int', 'PRI')])],
      views: [],
      txOpen: false,
    };
    const wrapper = mount(SchemaDiagram, { props: { schema } });
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.text()).toContain('<img src=x');
    expect(wrapper.find('title').text()).toBe(xssName);
  });
});
