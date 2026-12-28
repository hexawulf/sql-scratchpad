import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import PlanPanel from '../components/PlanPanel.vue';
import { describeStatement } from './explain-describe';
import { classifyForExplain } from './explain-prefix';
import { describedPlan, formatPlanSummary, parseMariaDbPlan } from './explain-plan';

const ARTICLE = `CREATE TABLE Article (
      Name VARCHAR(250) NOT NULL,
      Type VARCHAR(250) NOT NULL,
      Price INTEGER NOT NULL,
      PRIMARY KEY (Name)
);`;

describe('Explain on statements without a plan', () => {
  it('describes CREATE TABLE column by column', () => {
    expect(classifyForExplain(ARTICLE)).toMatchObject({ kind: 'describe' });
    expect(describeStatement(ARTICLE)).toEqual({
      title: 'Creates the table Article with 3 columns',
      details: [
        { name: 'Name', code: 'VARCHAR(250)', text: 'cannot be NULL' },
        { name: 'Type', code: 'VARCHAR(250)', text: 'cannot be NULL' },
        { name: 'Price', code: 'INTEGER', text: 'cannot be NULL' },
        {
          name: 'Primary key',
          code: 'Name',
          text: 'no two rows can have the same value, and none can be NULL',
        },
      ],
    });
  });

  it('reads column options, keys, names in quotes and comments', () => {
    const d = describeStatement(`create table if not exists \`my, table\` (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, -- a comment, with ( and '
      price DECIMAL(10, 2) DEFAULT -1.5 CHECK (price > 0),
      kind ENUM('a,b', 'c)') DEFAULT 'c)',
      label CHARACTER VARYING(20) UNIQUE,
      made TIMESTAMP DEFAULT CURRENT_TIMESTAMP() ON UPDATE CURRENT_TIMESTAMP,
      total INT AS (id * 2) STORED,
      a_id INT REFERENCES a (id),
      CONSTRAINT fk_b FOREIGN KEY (b, c) REFERENCES other (x, y) ON DELETE CASCADE,
      UNIQUE KEY uq (b, c),
      KEY (made),
      CHECK (price < 100)
    ) COMMENT = 'x'`)!;
    expect(d.title).toBe('Creates the table my, table with 7 columns');
    expect(d.details.map((x) => [x.name, x.code, x.text].filter(Boolean).join(' | '))).toEqual([
      'id | INT UNSIGNED | gets the next number by itself, primary key',
      'price | DECIMAL(10, 2) | default -1.5, must meet price > 0',
      "kind | ENUM('a,b', 'c)') | default 'c)'",
      'label | CHARACTER VARYING(20) | no two rows can have the same value',
      'made | TIMESTAMP | default CURRENT_TIMESTAMP()',
      'total | INT | is calculated: id * 2',
      'a_id | INT | must match a value in a (id)',
      'Foreign key | b, c | must match a value in other (x, y), ON DELETE CASCADE',
      'Unique | b, c | no two rows can have the same values together',
      'Index | made | finds rows by these values faster',
      'Check | price < 100 | every row must meet this',
      'IF NOT EXISTS | does nothing if my, table is there',
    ]);
  });

  it.each([
    ['CREATE TABLE b AS SELECT * FROM a;', 'SELECT * FROM a', 0],
    ['CREATE TABLE b (id INT)\nSELECT id FROM a', 'SELECT id FROM a', 1],
    ['CREATE TABLE b AS (SELECT 1)', '(SELECT 1)', 0],
    [
      'CREATE TABLE b\nAS\nWITH x AS (SELECT 1) SELECT * FROM x',
      'WITH x AS (SELECT 1) SELECT * FROM x',
      2,
    ],
    [
      'CREATE OR REPLACE VIEW v (n) AS SELECT n FROM a WITH CASCADED CHECK OPTION',
      'SELECT n FROM a',
      0,
    ],
    ['CREATE VIEW v AS SELECT n FROM a WITH CHECK OPTION', 'SELECT n FROM a', 0],
    ['CREATE TABLE b (id INT) WITH SYSTEM VERSIONING', undefined, 0],
    ['CREATE TABLE b (id INT DEFAULT (SELECT 1))', undefined, 0],
  ])('finds the query in %s', (sql, query, line) => {
    expect(describeStatement(sql)!.query).toEqual(query ? { sql: query, line } : undefined);
    if (query) expect(classifyForExplain(query).kind).toBe('analyze');
  });

  it.each([
    [
      'CREATE UNIQUE INDEX i ON Students (last_name, first_name)',
      'Creates the unique index i on Students (last_name, first_name)',
    ],
    ['CREATE TABLE b LIKE a', 'Creates the empty table b with the same columns as a'],
    ['DROP TABLE IF EXISTS a, `b`', 'Deletes the tables a, b and all their rows'],
    ['DROP VIEW v', 'Deletes the view v'],
    ['DROP INDEX i ON a', 'Deletes the index i of a'],
    ['TRUNCATE TABLE a', 'Deletes all rows of a and keeps the empty table'],
    ['RENAME TABLE a TO b, c TO d', 'Renames the table a to b, c to d'],
    ['ALTER TABLE a ADD x INT, DROP y', 'Changes the table a'],
    ['SHOW TABLES', 'Shows information about the database and changes nothing'],
    ['START TRANSACTION', 'Starts a transaction: changes stay open until COMMIT or ROLLBACK'],
    ['ROLLBACK', 'Ends the transaction and undoes its changes'],
    ['ROLLBACK TO SAVEPOINT s', 'Undoes the changes since a savepoint'],
    ['CALL p(1, 2)', 'Runs the procedure p'],
    ['EXPLAIN FORMAT=JSON DROP TABLE a', 'Deletes the table a and all its rows'],
    [
      'DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END //',
      'Creates the procedure p',
    ],
  ])('describes %s', (sql, title) => {
    const decision = classifyForExplain(sql);
    expect(decision.kind).toBe('describe');
    expect(describeStatement((decision as { sql: string }).sql)!.title).toBe(title);
  });

  it('describes each part of ALTER TABLE', () => {
    const d = describeStatement(
      `ALTER TABLE a ADD COLUMN x INT NOT NULL, DROP COLUMN y, DROP z, MODIFY n BIGINT,
       CHANGE o p TEXT, RENAME COLUMN q TO r, ADD INDEX i (x), DROP INDEX j, DROP FOREIGN KEY fk,
       DROP PRIMARY KEY, RENAME TO b, ENGINE = InnoDB`,
    )!;
    expect(d.details.map((x) => [x.name, x.code, x.text].filter(Boolean).join(' | '))).toEqual([
      'Adds: x | INT | cannot be NULL',
      'Removes: y | with all its values',
      'Removes: z | with all its values',
      'Changes: n | BIGINT',
      'Changes: o to p | TEXT',
      'Renames: q to r',
      'Adds: Index | x | finds rows by these values faster',
      'Removes: j',
      'Removes: fk',
      'Removes: primary key',
      'Renames the table to b',
      'Changes | ENGINE = InnoDB',
    ]);
  });

  it.each([
    'SELEC 1',
    'CREATE',
    'CREATE TABLE',
    'CREATE TABLE a (id INT',
    "DROP TABLE 'a",
    'hello',
    'constructor',
    'TRUNCATE',
  ])('does not guess for %s', (sql) => expect(describeStatement(sql)).toBeNull());

  it('is fast with a long text and a quote that is not closed', () => {
    const start = performance.now();
    expect(describeStatement(`SET @x = '${"\\'".repeat(200_000)}`)).toBeNull();
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it('sends DESCRIBE to MariaDB as it is', () => {
    expect(classifyForExplain('DESCRIBE Students')).toMatchObject({ kind: 'passthrough' });
  });

  it('shows the description, says that nothing was run, and offers no JSON', () => {
    const plan = describedPlan(describeStatement(ARTICLE)!);
    const panel = mount(PlanPanel, { props: { plan } });
    expect(panel.get('[data-testid="plan-summary"]').text()).toMatch(/3 columns\s*not run$/);
    expect(panel.findAll('[data-testid="plan-detail"]')).toHaveLength(4);
    expect(panel.get('[data-testid="plan-no-plan-note"]').text()).toContain('did not run or check');
    expect(panel.find('[data-testid="plan-json-toggle"]').exists()).toBe(false);
  });

  it('does not say that INSERT ... VALUES reads 0 rows', () => {
    const plan = parseMariaDbPlan(
      '{"query_block":{"select_id":1,"table":{"table_name":"Article"}}}',
    );
    expect(formatPlanSummary(plan)).toBe('Writes new rows to Article and reads no table');
    const panel = mount(PlanPanel, { props: { plan } });
    expect(panel.text()).not.toContain('0 rows');
  });
});
