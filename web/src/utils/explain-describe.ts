/**
 * Says in words what a statement does. MariaDB has plans only for SELECT, INSERT, REPLACE, UPDATE
 * and DELETE: it answers EXPLAIN CREATE TABLE with a syntax error. Nothing here runs or checks SQL.
 */
export interface StatementDetail {
  name: string;
  code?: string;
  text?: string;
}

export interface StatementDescription {
  title: string;
  details: StatementDetail[];
  /** The SELECT inside CREATE TABLE ... AS or CREATE VIEW: MariaDB has a plan for it. */
  query?: { sql: string; line: number };
}

interface Token {
  /** Upper case for a bare word, '' for quoted text, else the character. */
  word: string;
  text: string;
  from: number;
  to: number;
}

const TOKEN_RE =
  /(?<skip>\s+|--(?=\s|$)[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|(?<word>[\p{L}\p{N}_$@]+)|[\s\S]/uy;

/** The index after the quote that closes the one at `from`, or -1 if it is not closed. */
function afterQuote(sql: string, from: number): number {
  const quote = sql[from]!;
  for (let i = from + 1; i < sql.length; i += 1) {
    if (sql[i] === '\\' && quote !== '`') i += 1;
    else if (sql[i] === quote) {
      if (sql[i + 1] !== quote) return i + 1;
      i += 1;
    }
  }
  return -1;
}

/** Returns null if a quote is not closed. */
function tokenize(sql: string): Token[] | null {
  const tokens: Token[] = [];
  let from = 0;
  while (from < sql.length) {
    let to: number;
    let word = '';
    if (/['"`]/.test(sql[from]!)) {
      to = afterQuote(sql, from);
      if (to < 0) return null;
    } else {
      TOKEN_RE.lastIndex = from;
      const m = TOKEN_RE.exec(sql)!;
      to = from + m[0].length;
      if (m.groups!.skip) {
        from = to;
        continue;
      }
      word = m[0].toUpperCase();
    }
    tokens.push({ word, text: sql.slice(from, to), from, to });
    from = to;
  }
  while (tokens.at(-1)?.word === ';') tokens.pop();
  return tokens;
}

/** The text of the tokens, without comments and with single spaces. */
function textOf(tokens: Token[]): string {
  return tokens
    .map((t, i) => (i > 0 && t.from > tokens[i - 1]!.to ? ' ' : '') + t.text)
    .join('')
    .replace(/\( /g, '(')
    .replace(/ \)/g, ')');
}

/** The index after the bracket that closes the one at `open`. */
function afterBracket(tokens: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (tokens[i]!.word === '(') depth += 1;
    else if (tokens[i]!.word === ')' && (depth -= 1) === 0) return i + 1;
  }
  return tokens.length;
}

function isBalanced(tokens: Token[]): boolean {
  let depth = 0;
  for (const t of tokens) {
    if (t.word === '(') depth += 1;
    else if (t.word === ')' && (depth -= 1) < 0) return false;
  }
  return depth === 0;
}

function splitByComma(tokens: Token[]): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const t of tokens) {
    if (t.word === '(') depth += 1;
    else if (t.word === ')') depth -= 1;
    if (t.word === ',' && depth === 0) parts.push([]);
    else parts.at(-1)!.push(t);
  }
  return parts.filter((p) => p.length > 0);
}

const unquote = (text: string): string =>
  text.startsWith('`') ? text.slice(1, -1).replace(/``/g, '`') : text;

/** Reads tokens from left to right. */
class Reader {
  at = 0;
  /** A name was expected, but there was none. */
  incomplete = false;
  constructor(readonly tokens: Token[]) {}
  peek(ahead = 0): string {
    return this.tokens[this.at + ahead]?.word ?? '';
  }
  /** Skips the words if they come next, in this order. */
  take(...words: string[]): boolean {
    if (!words.every((w, i) => this.peek(i) === w)) return false;
    this.at += words.length;
    return true;
  }
  /** A name such as t, `my table` or db.t. */
  name(): string {
    const parts: string[] = [];
    do {
      const token = this.tokens[this.at];
      if (!token || /^[^\p{L}\p{N}_$@]$/u.test(token.word)) break;
      parts.push(unquote(token.text));
      this.at += 1;
    } while (this.take('.'));
    if (parts.length === 0) this.incomplete = true;
    return parts.join('.');
  }
  /** The text inside the brackets that come next, or '' if there are none. */
  brackets(): string {
    if (this.peek() !== '(') return '';
    const from = this.at;
    this.at = afterBracket(this.tokens, from);
    return textOf(this.tokens.slice(from + 1, this.at - 1));
  }
  rest(): Token[] {
    return this.tokens.slice(this.at);
  }
}

const COLUMN_OPTION = new Set(
  'NOT NULL DEFAULT PRIMARY UNIQUE KEY AUTO_INCREMENT REFERENCES CHECK COMMENT CONSTRAINT GENERATED AS ON COLLATE CHARACTER CHARSET INVISIBLE WITH WITHOUT COMPRESSED FIRST AFTER'.split(
    ' ',
  ),
);

function describeReference(r: Reader): string {
  const table = r.name();
  const columns = r.brackets();
  return `must match a value in ${table}${columns ? ` (${columns})` : ''}`;
}

function describeColumn(tokens: Token[]): StatementDetail {
  const r = new Reader(tokens);
  const name = r.name();
  const typeFrom = r.at;
  // The first word is the type, also in CHARACTER VARYING(20).
  r.at = Math.min(r.at + 1, tokens.length);
  while (r.at < tokens.length && !COLUMN_OPTION.has(r.peek())) {
    if (r.peek() === '(') r.brackets();
    else r.at += 1;
  }
  const code = textOf(tokens.slice(typeFrom, r.at));
  const notes: string[] = [];
  while (r.at < tokens.length) {
    if (r.take('NOT', 'NULL')) notes.push('cannot be NULL');
    else if (r.take('PRIMARY', 'KEY')) notes.push('primary key');
    else if (r.take('UNIQUE')) notes.push('no two rows can have the same value');
    else if (r.take('AUTO_INCREMENT')) notes.push('gets the next number by itself');
    else if (r.take('REFERENCES')) notes.push(describeReference(r));
    else if (r.take('CHECK')) notes.push(`must meet ${r.brackets()}`);
    else if (r.take('AS')) notes.push(`is calculated: ${r.brackets()}`);
    else if (r.take('DEFAULT')) {
      const from = r.at;
      if (r.peek() === '(') r.brackets();
      else {
        // One value, with a sign or brackets: -1, 'x', current_timestamp(), 1.5
        if (r.peek() === '-' || r.peek() === '+') r.at += 1;
        r.name();
        if (r.peek() === '(') r.brackets();
      }
      const value = textOf(tokens.slice(from, r.at));
      if (value) notes.push(`default ${value}`);
    } else if (r.peek() === '(') r.brackets();
    else r.at += 1;
  }
  return { name, ...(code ? { code } : {}), ...(notes.length ? { text: notes.join(', ') } : {}) };
}

/** A key, index or check in CREATE TABLE or ALTER TABLE ... ADD, or null if it is a column. */
function describeConstraint(tokens: Token[]): StatementDetail | null {
  const r = new Reader(tokens);
  if (r.take('CONSTRAINT') && !/^(?:PRIMARY|FOREIGN|UNIQUE|CHECK)$/.test(r.peek())) r.name();

  if (r.take('PRIMARY', 'KEY')) {
    while (r.at < tokens.length && r.peek() !== '(') r.at += 1;
    const code = r.brackets();
    const what = code.includes(',') ? 'the same values together' : 'the same value';
    return {
      name: 'Primary key',
      code,
      text: `no two rows can have ${what}, and none can be NULL`,
    };
  }
  if (r.take('FOREIGN', 'KEY')) {
    while (r.at < tokens.length && r.peek() !== '(') r.at += 1;
    const code = r.brackets();
    const text = r.take('REFERENCES') ? describeReference(r) : '';
    const action = textOf(r.rest());
    return { name: 'Foreign key', code, text: action ? `${text}, ${action}` : text };
  }
  if (r.take('PERIOD', 'FOR')) return { name: 'Period', code: textOf(r.rest()) };
  if (r.peek() === 'CHECK' && r.peek(1) === '(') {
    r.at += 1;
    return { name: 'Check', code: r.brackets(), text: 'every row must meet this' };
  }
  const kind = r.peek();
  if (!/^(?:UNIQUE|INDEX|KEY|FULLTEXT|SPATIAL)$/.test(kind)) return null;
  r.at += 1;
  if (kind !== 'INDEX' && kind !== 'KEY' && !r.take('INDEX')) r.take('KEY');
  while (r.at < tokens.length && r.peek() !== '(') r.at += 1;
  const code = r.brackets();
  if (!code) return null;
  if (kind !== 'UNIQUE') return { name: 'Index', code, text: 'finds rows by these values faster' };
  const what = code.includes(',') ? 'the same values together' : 'the same value';
  return { name: 'Unique', code, text: `no two rows can have ${what}` };
}

/** Finds the query of CREATE TABLE ... AS SELECT or CREATE VIEW ... AS SELECT. */
function findQuery(sql: string, tokens: Token[], from: number): StatementDescription['query'] {
  for (let i = from; i < tokens.length; i += 1) {
    const word = tokens[i]!.word;
    let inner = i;
    while (tokens[inner]?.word === '(') inner += 1;
    const first = tokens[inner]?.word ?? '';
    const isWith = first === 'WITH' && tokens[inner + 1]?.word !== 'SYSTEM';
    if (first === 'SELECT' || isWith) {
      let end = tokens.length;
      // CREATE VIEW ... WITH [CASCADED | LOCAL] CHECK OPTION is not a part of the query.
      if (tokens[end - 1]?.word === 'OPTION' && tokens[end - 2]?.word === 'CHECK') {
        end -= /^(?:CASCADED|LOCAL)$/.test(tokens[end - 3]?.word ?? '') ? 4 : 3;
      }
      const start = tokens[i]!.from;
      return {
        sql: sql.slice(start, tokens[end - 1]!.to),
        line: sql.slice(0, start).split('\n').length - 1,
      };
    }
    if (word === '(') i = afterBracket(tokens, i) - 1;
  }
  return undefined;
}

function count(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? '' : 's'}`;
}

function describeCreateTable(sql: string, r: Reader, replace: boolean): StatementDescription {
  const ifNew = r.take('IF', 'NOT', 'EXISTS');
  const table = r.name();
  const details: StatementDetail[] = [];
  const like = r.peek() === 'LIKE' || (r.peek() === '(' && r.peek(1) === 'LIKE');
  if (like) {
    r.at += r.peek() === '(' ? 2 : 1;
    return {
      title: `Creates the empty table ${table} with the same columns as ${r.name()}`,
      details,
    };
  }

  const query = findQuery(sql, r.tokens, r.at);
  let columns = 0;
  if (r.peek() === '(' && !/^(?:SELECT|WITH|\()$/.test(r.peek(1))) {
    const close = afterBracket(r.tokens, r.at);
    for (const part of splitByComma(r.tokens.slice(r.at + 1, close - 1))) {
      const constraint = describeConstraint(part);
      if (!constraint) columns += 1;
      details.push(constraint ?? describeColumn(part));
    }
  }
  if (replace) details.push({ name: 'OR REPLACE', text: `deletes an old table ${table} first` });
  if (ifNew) details.push({ name: 'IF NOT EXISTS', text: `does nothing if ${table} is there` });
  const parts = [
    ...(columns > 0 ? [count(columns, 'column')] : []),
    ...(query ? ['the rows of a query'] : []),
  ];
  const title = `Creates the table ${table}${parts.length ? ` with ${parts.join(' and ')}` : ''}`;
  return { title, details, ...(query ? { query } : {}) };
}

function describeAlterPart(tokens: Token[]): StatementDetail {
  const r = new Reader(tokens);
  const raw = textOf(tokens);
  if (r.take('ADD')) {
    const constraint = describeConstraint(r.rest());
    if (constraint) return { ...constraint, name: `Adds: ${constraint.name}` };
    r.take('COLUMN');
    r.take('IF', 'NOT', 'EXISTS');
    if (r.peek() === '(' || r.peek() === 'PARTITION') return { name: 'Adds', code: raw };
    const column = describeColumn(r.rest());
    return { ...column, name: `Adds: ${column.name}` };
  }
  if (r.take('DROP')) {
    if (r.take('PRIMARY', 'KEY')) return { name: 'Removes: primary key' };
    const kind = /^(?:COLUMN|INDEX|KEY|CONSTRAINT|PARTITION)$/.test(r.peek()) ? r.peek() : '';
    if (kind) r.at += 1;
    else if (r.take('FOREIGN', 'KEY')) r.take('IF', 'EXISTS');
    r.take('IF', 'EXISTS');
    const name = r.name();
    const isColumn = kind === 'COLUMN' || tokens[1] === r.tokens[r.at - 1];
    return { name: `Removes: ${name}`, ...(isColumn ? { text: 'with all its values' } : {}) };
  }
  if (r.take('MODIFY')) {
    r.take('COLUMN');
    r.take('IF', 'EXISTS');
    const column = describeColumn(r.rest());
    return { ...column, name: `Changes: ${column.name}` };
  }
  if (r.take('CHANGE')) {
    r.take('COLUMN');
    r.take('IF', 'EXISTS');
    const old = r.name();
    const column = describeColumn(r.rest());
    return { ...column, name: `Changes: ${old} to ${column.name}` };
  }
  if (r.take('RENAME', 'COLUMN') || r.take('RENAME', 'INDEX') || r.take('RENAME', 'KEY')) {
    const old = r.name();
    r.take('TO');
    return { name: `Renames: ${old} to ${r.name()}` };
  }
  if (r.take('RENAME')) {
    if (!r.take('TO')) r.take('AS');
    return { name: `Renames the table to ${r.name()}` };
  }
  return { name: 'Changes', code: raw };
}

const OBJECT_WORDS =
  /^(?:TABLE|TABLES|VIEW|INDEX|DATABASE|SCHEMA|PROCEDURE|FUNCTION|TRIGGER|EVENT|SEQUENCE|USER|ROLE)$/;

/** CREATE OR REPLACE DEFINER = x SQL SECURITY INVOKER VIEW: goes to the word after VIEW. */
function takeObject(r: Reader): string {
  for (let i = r.at; i < Math.min(r.tokens.length, r.at + 24); i += 1) {
    const word = r.tokens[i]!.word;
    if (word === '(') break;
    if (OBJECT_WORDS.test(word)) {
      r.at = i + 1;
      return word === 'TABLES' ? 'TABLE' : word === 'SCHEMA' ? 'DATABASE' : word;
    }
  }
  return '';
}

function describeCreate(sql: string, r: Reader): StatementDescription | null {
  const from = r.at;
  const object = takeObject(r);
  const before = new Set(r.tokens.slice(from, r.at).map((t) => t.word));
  const replace = before.has('REPLACE');
  if (!object) return null;
  if (object === 'TABLE') {
    const table = describeCreateTable(sql, r, replace);
    if (before.has('TEMPORARY')) {
      table.details.push({ name: 'TEMPORARY', text: 'the table is gone when the session ends' });
    }
    return table;
  }
  r.take('IF', 'NOT', 'EXISTS');
  const name = r.name();
  if (object === 'INDEX') {
    while (r.at < r.tokens.length && !r.take('ON')) r.at += 1;
    const table = r.name();
    const unique = before.has('UNIQUE');
    return {
      title: `Creates the ${unique ? 'unique ' : ''}index ${name} on ${table} (${r.brackets()})`,
      details: [
        ...(unique ? [{ name: 'UNIQUE', text: 'no two rows can have the same values' }] : []),
        {
          name: 'Next step',
          text: `run it, then press Explain on a query of ${table} to see if MariaDB uses it`,
        },
      ],
    };
  }
  if (object === 'VIEW') {
    const query = findQuery(sql, r.tokens, r.at);
    return {
      title: `Saves a query as the view ${name}`,
      details: [{ name, text: 'can be read like a table, and has no rows of its own' }],
      ...(query ? { query } : {}),
    };
  }
  return { title: `Creates the ${object.toLowerCase()} ${name}`, details: [] };
}

function describeDrop(r: Reader): StatementDescription | null {
  const object = takeObject(r);
  if (!object) return null;
  const ifThere = r.take('IF', 'EXISTS');
  const names = [r.name()];
  while (r.take(',')) names.push(r.name());
  const details: StatementDetail[] = ifThere
    ? [{ name: 'IF EXISTS', text: 'gives no error if it is not there' }]
    : [];
  const list = names.join(', ');
  const kind = object.toLowerCase() + (names.length > 1 ? 's' : '');
  if (object === 'INDEX') {
    const table = r.take('ON') ? r.name() : '';
    return { title: `Deletes the index ${list}${table ? ` of ${table}` : ''}`, details };
  }
  const extra =
    object === 'TABLE'
      ? ` and all ${names.length > 1 ? 'their' : 'its'} rows`
      : object === 'DATABASE'
        ? ' and all its tables'
        : '';
  return { title: `Deletes the ${kind} ${list}${extra}`, details };
}

function describeRename(r: Reader): StatementDescription | null {
  if (!r.take('TABLE') && !r.take('TABLES')) return null;
  r.take('IF', 'EXISTS');
  const pairs = splitByComma(r.rest()).map((part) => {
    const p = new Reader(part);
    const old = p.name();
    p.take('TO');
    return `${old} to ${p.name()}`;
  });
  return { title: `Renames the table ${pairs.join(', ')}`, details: [] };
}

/** Statements that one sentence explains. */
const SENTENCES: Record<string, string> = {
  SHOW: 'Shows information about the database and changes nothing',
  USE: 'Selects the database for the next statements',
  SET: 'Sets a variable or an option of the session',
  START: 'Starts a transaction: changes stay open until COMMIT or ROLLBACK',
  BEGIN: 'Starts a transaction: changes stay open until COMMIT or ROLLBACK',
  COMMIT: 'Ends the transaction and keeps its changes',
  ROLLBACK: 'Ends the transaction and undoes its changes',
  SAVEPOINT: 'Sets a point in the transaction to go back to',
  RELEASE: 'Removes a savepoint and keeps the changes',
  VALUES: 'Returns the rows in the list and reads no table',
  GRANT: 'Gives rights to a user',
  REVOKE: 'Takes rights from a user',
  LOCK: 'Locks tables for this session',
  UNLOCK: 'Releases the table locks of this session',
  CHECK: 'Checks a table for errors',
  CHECKSUM: 'Calculates a checksum of a table',
  OPTIMIZE: 'Rebuilds a table to save space',
  PREPARE: 'Prepares a statement to run later with EXECUTE',
  EXECUTE: 'Runs a prepared statement',
  DEALLOCATE: 'Removes a prepared statement',
};

/** Returns null for a statement that it does not know, or that is not complete. */
export function describeStatement(sql: string): StatementDescription | null {
  const tokens = tokenize(sql);
  if (!tokens || !isBalanced(tokens)) return null;
  const r = new Reader(tokens);
  const description = describeTokens(sql, r);
  return r.incomplete ? null : description;
}

function describeTokens(sql: string, r: Reader): StatementDescription | null {
  const command = r.peek();
  r.at += 1;
  switch (command) {
    case 'CREATE':
      return describeCreate(sql, r);
    case 'DROP':
      return describeDrop(r);
    case 'RENAME':
      return describeRename(r);
    case 'TRUNCATE':
      r.take('TABLE');
      return { title: `Deletes all rows of ${r.name()} and keeps the empty table`, details: [] };
    case 'ALTER': {
      const object = takeObject(r);
      if (!object) return null;
      r.take('IF', 'EXISTS');
      const title = `Changes the ${object.toLowerCase()} ${r.name()}`;
      const parts = object === 'TABLE' ? splitByComma(r.rest()) : [];
      return { title, details: parts.map(describeAlterPart) };
    }
    case 'START':
      if (r.peek() !== 'TRANSACTION') return null;
      break;
    case 'CALL':
      return { title: `Runs the procedure ${r.name()}`, details: [] };
    case 'ROLLBACK':
      if (r.peek() === 'TO' || r.peek(1) === 'TO') {
        return { title: 'Undoes the changes since a savepoint', details: [] };
      }
  }
  const title = Object.hasOwn(SENTENCES, command) ? SENTENCES[command] : undefined;
  return title ? { title, details: [] } : null;
}
