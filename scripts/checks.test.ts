import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'checks-'))));
afterEach(() => rmSync(dir, { recursive: true }));

const run = (script: string, ...args: string[]) =>
  spawnSync(process.execPath, [`scripts/${script}`, ...args], { encoding: 'utf8' });

describe('leak guard', () => {
  // Put together here, so that this file passes the guard itself.
  it.each([
    ['private address', ['192', '168', '7', '20'].join('.')],
    ['private address', ['10', '9', '8', '7'].join('.')],
    ['home directory', ['', 'home', 'someone', 'app'].join('/')],
    ['e-mail address', ['someone', 'gmail.com'].join('@')],
    ['key or token', `ghp_${'a1'.repeat(18)}`],
    ['key or token', ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')],
    ['private address', ['192', '168', '7', 'x'].join('.')],
    ['private address', ['100', '101', '8', '7'].join('.')],
    ['private address', ['fd12', '3456', '', '1'].join(':')],
    ['home directory', ['', 'root', 'backup'].join('/')],
    ['home directory', ['C:', 'Users', 'someone'].join('\\\\')],
    ['key or token', `glpat-${'a1'.repeat(10)}`],
    ['key or token', `AIza${'a1'.repeat(17)}`],
  ])('finds a %s and does not print it', (name, leak) => {
    writeFileSync(join(dir, 'page.js'), `ok\nconst x = "${leak}";\n`);
    const { status, stdout, stderr } = run('leak-guard.ts', dir);
    expect(status).toBe(1);
    expect(stderr).toContain(`page.js:2: ${name}`);
    expect(stdout + stderr).not.toContain(leak);
  });

  it('finds host names from a list that is not in the repository [SECRETS-001]', () => {
    const list = join(mkdtempSync(join(tmpdir(), 'hosts-')), 'hosts');
    writeFileSync(list, 'box-7\nattic\n');
    writeFileSync(join(dir, 'a.md'), 'ok\nsee Attic-old\nbox-77 atticus\nssh box-7\n');
    const { status, stderr } = spawnSync(process.execPath, ['scripts/leak-guard.ts', dir], {
      encoding: 'utf8',
      env: { ...process.env, LEAK_GUARD_HOSTS: list },
    });
    rmSync(dirname(list), { recursive: true });
    expect(status).toBe(1);
    expect(stderr.match(/a\.md:\d+/g)).toEqual(['a.md:2', 'a.md:4']);
  });

  it('reads files in UTF-16 [SECRETS-002]', () => {
    const leak = ['', 'home', 'someone'].join('/');
    const little = Buffer.from(`\ufeff${leak}`, 'utf16le');
    writeFileSync(join(dir, 'le.txt'), little);
    writeFileSync(join(dir, 'be.txt'), Buffer.from(little).swap16());
    expect(run('leak-guard.ts', dir).stdout).toContain('2 found');
  });

  it('accepts public values', () => {
    writeFileSync(
      join(dir, 'a.md'),
      'dev@0xwulf.dev, a@example.org, 127.0.0.1, 192.0.2.7, 10.4.0\n',
    );
    expect(run('leak-guard.ts', dir).status).toBe(0);
  });
});

describe('test results', () => {
  const check = (report: object, minimum: string) => {
    writeFileSync(join(dir, 'r.json'), JSON.stringify(report));
    return run('assert-results.ts', join(dir, 'r.json'), minimum).status;
  };
  const vitest = { numPassedTests: 5, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0 };
  const playwright = { stats: { expected: 5, unexpected: 0, flaky: 0, skipped: 0 } };

  it('passes only without skipped, failed or missing tests', () => {
    expect(check(vitest, '5')).toBe(0);
    expect(check(vitest, '6')).toBe(1);
    expect(check({ ...vitest, numPendingTests: 1 }, '5')).toBe(1);
    expect(check({ ...vitest, numTodoTests: 1 }, '5')).toBe(1);
    expect(check(playwright, '5')).toBe(0);
    expect(check(playwright, '6')).toBe(1);
    expect(check({ stats: { ...playwright.stats, skipped: 1 } }, '5')).toBe(1);
    // An error outside a test, for example in afterAll.
    expect(check({ ...vitest, success: false }, '5')).toBe(1);
    expect(check({ ...playwright, errors: [{}] }, '5')).toBe(1);
    expect(check({}, '5')).toBe(1);
    expect(check(vitest, '')).toBe(1);
  });
});

describe('release notes', () => {
  const notes = (version: string) =>
    execFileSync('bash', ['scripts/release-files.sh', 'notes', version, 'sha256:aa', 'sha256:bb'], {
      encoding: 'utf8',
      stdio: 'pipe',
    });

  it('come from the section of the version and stop at the next one', () => {
    const text = notes('0.5.3');
    expect(text).toContain('0xwulf/sql-scratchpad:0.5.3');
    expect(text).toContain('sql-scratchpad-db@sha256:bb');
    expect(text).not.toContain('## [');
  });

  it('refuse a version without a section', () => {
    expect(() => notes('9.9.9')).toThrow(/no non-empty section for 9\.9\.9/);
  });
});
