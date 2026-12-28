import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface MysqlConnection {
  query<T = unknown[]>(sql: string, values?: unknown[]): Promise<[T, unknown]>;
  end(): Promise<void>;
}

interface MysqlModule {
  createConnection(config: {
    host: string;
    port: number;
    user: string;
    password: string;
    multipleStatements?: boolean;
  }): Promise<MysqlConnection>;
}

interface DotenvModule {
  config(opts?: { path?: string }): { error?: Error };
}

interface SeedSpec {
  id: string;
  templateDb: string;
  seedFile: string;
  expectedTables: ReadonlyArray<{ table: string; rows: number }>;
  expectedFkCount: number;
  invalidCheckSql: string[];
  checkName: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const serverRequire = createRequire(path.join(ROOT, 'server', 'package.json'));
const dotenv = serverRequire('dotenv') as DotenvModule;
const mysql = serverRequire('mysql2/promise') as MysqlModule;

dotenv.config({ path: path.join(ROOT, '.env') });

const SEEDS: ReadonlyArray<SeedSpec> = [
  {
    id: 'sample-library',
    templateDb: 'tpl_sample_library',
    seedFile: path.join(ROOT, 'seeds', 'sample-library.sql'),
    expectedTables: [
      { table: 'Authors', rows: 10 },
      { table: 'BookAuthors', rows: 14 },
      { table: 'Books', rows: 12 },
      { table: 'Loans', rows: 15 },
      { table: 'Members', rows: 9 },
    ],
    expectedFkCount: 5,
    checkName: 'chk_loans_dates',
    invalidCheckSql: [
      "INSERT INTO Loans (loan_id, book_id, member_id, loaned_date, due_date, returned_date, late_fee) VALUES (999, 101, 201, '2025-10-10', '2025-10-10', NULL, NULL)",
    ],
  },
  {
    id: 'sample-campus',
    templateDb: 'tpl_sample_campus',
    seedFile: path.join(ROOT, 'seeds', 'sample-campus.sql'),
    expectedTables: [
      { table: 'Courses', rows: 20 },
      { table: 'Departments', rows: 5 },
      { table: 'Enrolments', rows: 3465 },
      { table: 'Lecturers', rows: 12 },
      { table: 'Students', rows: 1000 },
    ],
    expectedFkCount: 6,
    checkName: 'chk_enrolments_score',
    invalidCheckSql: [
      "INSERT INTO Enrolments (student_id, course_id, term, score) VALUES (1, 1, '2025S', -1)",
      "INSERT INTO Enrolments (student_id, course_id, term, score) VALUES (1, 1, '2025S', 101)",
    ],
  },
];

async function inspectMariaDbSchema(
  conn: MysqlConnection,
  schemaName: string,
): Promise<{ counts: Map<string, number>; fkCount: number }> {
  const [tableRows] = await conn.query<Array<{ TABLE_NAME: string }>>(
    `SELECT TABLE_NAME
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
     ORDER BY TABLE_NAME`,
    [schemaName],
  );

  const counts = new Map<string, number>();
  for (const { TABLE_NAME } of tableRows) {
    const [cntRows] = await conn.query<Array<{ cnt: number }>>(
      `SELECT COUNT(*) AS cnt FROM \`${schemaName}\`.\`${TABLE_NAME}\``,
    );
    counts.set(TABLE_NAME, Number(cntRows[0]?.cnt ?? -1));
  }

  const [fkRows] = await conn.query<Array<{ cnt: number }>>(
    `SELECT COUNT(*) AS cnt
     FROM information_schema.REFERENTIAL_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA = ?`,
    [schemaName],
  );
  const fkCount = Number(fkRows[0]?.cnt ?? 0);

  return { counts, fkCount };
}

function assertIdenticalCounts(
  label: string,
  actual: Map<string, number>,
  reference: Map<string, number>,
): void {
  const actualKeys = [...actual.keys()].sort();
  const refKeys = [...reference.keys()].sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify(refKeys)) {
    throw new Error(
      `Table list mismatch for ${label}: expected [${refKeys.join(', ')}], got [${actualKeys.join(', ')}]`,
    );
  }
  for (const table of refKeys) {
    const a = actual.get(table);
    const r = reference.get(table);
    if (a !== r) {
      throw new Error(`Row count mismatch for ${label}.${table}: expected ${r}, got ${a}`);
    }
  }
}

async function verifySeed(conn: MysqlConnection, spec: SeedSpec): Promise<void> {
  const seedSql = readFileSync(spec.seedFile, 'utf8');
  const expected = new Map(spec.expectedTables.map((t) => [t.table, t.rows]));
  const tempDb = `ws_seed_verify_${randomBytes(4).toString('hex')}`;

  try {
    // 1. Verify pre-seeded template database
    const tpl = await inspectMariaDbSchema(conn, spec.templateDb);
    for (const [table, count] of tpl.counts) {
      console.log(`  PASS ${spec.templateDb}.${table}: ${count} rows`);
    }
    if (tpl.fkCount !== spec.expectedFkCount) {
      throw new Error(
        `MariaDB ${spec.templateDb} FK count mismatch: expected ${spec.expectedFkCount}, got ${tpl.fkCount}`,
      );
    }
    console.log(`  PASS ${spec.templateDb} REFERENTIAL_CONSTRAINTS: ${tpl.fkCount} foreign keys`);
    assertIdenticalCounts(`MariaDB ${spec.templateDb}`, tpl.counts, expected);

    // 2. Load seed directly into a fresh database and verify
    await conn.query(
      `CREATE DATABASE \`${tempDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
    );
    await conn.query(`USE \`${tempDb}\``);
    const start = process.hrtime.bigint();
    await conn.query(seedSql);
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;

    const fresh = await inspectMariaDbSchema(conn, tempDb);
    if (fresh.fkCount !== spec.expectedFkCount) {
      throw new Error(
        `MariaDB fresh load (${spec.id}) FK count mismatch: expected ${spec.expectedFkCount}, got ${fresh.fkCount}`,
      );
    }
    assertIdenticalCounts(`MariaDB fresh load (${spec.id})`, fresh.counts, expected);
    console.log(
      `  PASS fresh MariaDB load (${spec.id}, ${tempDb}): ${fresh.counts.size} tables, ${fresh.fkCount} foreign keys (${elapsedMs.toFixed(1)} ms)`,
    );

    // 3. Assert CHECK constraint rejects invalid rows
    for (const badSql of spec.invalidCheckSql) {
      let checkRejected = false;
      try {
        await conn.query(badSql);
      } catch {
        checkRejected = true;
      }
      if (!checkRejected) {
        throw new Error(`MariaDB did not reject INSERT violating ${spec.checkName}: ${badSql}`);
      }
    }
    console.log(`  PASS MariaDB CHECK constraint ${spec.checkName} rejected invalid rows`);

    const totalRows = [...expected.values()].reduce((acc, n) => acc + n, 0);
    console.log(
      `  OK ${spec.id}: ${expected.size} tables, ${totalRows} rows, ${spec.expectedFkCount} FKs`,
    );
  } finally {
    await conn.query(`DROP DATABASE IF EXISTS \`${tempDb}\``).catch(() => {});
  }
}

async function main(): Promise<void> {
  const host = process.env.DB_HOST ?? '127.0.0.1';
  const port = Number(process.env.DB_PORT ?? '3307');
  const password = process.env.SQLSCRATCHPAD_ADMIN_PASSWORD;

  if (!password) {
    throw new Error('SQLSCRATCHPAD_ADMIN_PASSWORD is not set in environment or .env');
  }

  console.log(`=== MariaDB seed verification (${host}:${port} as scratchpad_admin) ===`);
  const conn = await mysql.createConnection({
    host,
    port,
    user: 'scratchpad_admin',
    password,
    multipleStatements: true,
  });

  try {
    const [verRows] = await conn.query<Array<{ v: string }>>('SELECT VERSION() AS v');
    console.log(`Server version: ${verRows[0]?.v ?? 'unknown'}`);

    for (const spec of SEEDS) {
      await verifySeed(conn, spec);
    }

    console.log(
      '\nALL SEED VERIFICATIONS PASSED (sample-library + sample-campus on MariaDB 11.4).',
    );
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('verify-seeds failed:', err);
  process.exit(1);
});
