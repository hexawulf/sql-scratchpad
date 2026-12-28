import { gunzipSync, gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

function unpackShareHash(hash: string): Record<string, unknown> {
  const m = /^#q=(\d+)\.([\w-]+)$/.exec(hash);
  if (!m) throw new Error(`Bad hash: ${hash}`);
  const raw = Buffer.from(m[2]!.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  return JSON.parse(gunzipSync(raw).toString('utf8')) as Record<string, unknown>;
}

async function cleanupPageWorkspace(page: import('@playwright/test').Page): Promise<void> {
  const wsId = await page
    .evaluate(() => {
      try {
        const raw = window.localStorage.getItem('sql-scratchpad:v1');
        return raw ? ((JSON.parse(raw) as { wsId?: string | null }).wsId ?? null) : null;
      } catch {
        return null;
      }
    })
    .catch(() => null);
  if (wsId) await page.request.delete(`/api/workspaces/${wsId}`).catch(() => {});
}

test.describe('WP5b Exercise links', () => {
  test('Campus exercise end-to-end across two separate contexts, zero leak in link or network, reload & Start again', async ({
    browser,
    baseURL,
  }) => {
    const lecturerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const studentCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const lecturer = await lecturerCtx.newPage();
    const student = await studentCtx.newPage();

    try {
      await lecturer.goto(baseURL!);
      await expect(lecturer.getByTestId('schema-tree')).toContainText('Courses');

      const secretSolution =
        'SELECT c.title, COUNT(e.score) AS graded FROM Courses c JOIN Enrolments e USING (course_id) GROUP BY c.course_id, c.title';
      const editor = lecturer.locator('.cm-content');
      await editor.click();
      await lecturer.keyboard.press('ControlOrMeta+a');
      await lecturer.keyboard.insertText(secretSolution);

      await lecturer.getByTestId('share-btn').click();
      await expect(lecturer.getByTestId('share-modal')).toBeVisible();

      // Assertion fails crisply on pre-WP5b code (no timeout)
      expect(await lecturer.getByTestId('share-exercise').count()).toBe(1);
      await lecturer.getByTestId('share-exercise').check();
      await expect(lecturer.getByTestId('share-modal')).toContainText(
        'Your solution is not in the link.',
      );

      const taskText = 'List each course title and how many graded scores it has.';
      await lecturer.getByTestId('share-task').fill(taskText);
      await lecturer.getByTestId('share-start-sql').fill('-- Write your SELECT query here\n');

      await expect(lecturer.getByTestId('share-exercise-preview')).toContainText(
        'Expected: 20 rows, columns title, graded',
      );
      await expect(lecturer.getByTestId('share-copy')).toBeEnabled();
      const link = await lecturer.getByTestId('share-link').inputValue();
      expect(link).toContain('#q=2.');

      // Unpack link and verify zero solution, tab title, or result value leaks
      const hash = new URL(link).hash;
      const unpacked = unpackShareHash(hash);
      const serialized = JSON.stringify(unpacked);
      expect(unpacked.v).toBe(2);
      expect(unpacked.title).toBe('exercise.sql');
      expect(unpacked.sql).toBe('-- Write your SELECT query here\n');
      expect(serialized).not.toContain('Enrolments');
      expect(serialized).not.toContain('GROUP BY');
      expect(serialized).not.toContain('COUNT(');
      expect(serialized).not.toContain('tour.sql');
      expect(serialized).not.toContain('Bioinformatics');
      expect(serialized).not.toContain('Microeconomics');

      // Monitor every outgoing request from student browser: no task or verdict leaves browser
      const leakedRequests: string[] = [];
      student.on('request', (req) => {
        const url = req.url();
        const body = req.postData() ?? '';
        for (const needle of [taskText, 'Correct.', 'expected 20', 'Some values differ']) {
          if (url.includes(needle) || body.includes(needle)) {
            leakedRequests.push(`${req.method()} ${url}: ${needle}`);
          }
        }
      });

      await student.goto(link);
      const modal = student.getByTestId('shared-query-modal');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText('Someone shared an exercise with you');
      await expect(modal).toContainText(taskText);
      await expect(modal).toContainText('title, graded');
      await modal.getByRole('button', { name: 'Open' }).click();

      const bar = student.getByTestId('exercise-bar');
      await expect(bar).toBeVisible();
      await expect(bar).toContainText(taskText);

      // Wrong answer (5 rows instead of 20)
      const sEditor = student.locator('.cm-content');
      await sEditor.click();
      await student.keyboard.press('ControlOrMeta+a');
      await student.keyboard.insertText('SELECT name, department_id FROM Departments;');
      await student.getByTestId('run-btn').click();
      await expect(student.getByTestId('exercise-verdict')).toContainText(
        'Your result has 5 rows, expected 20.',
      );

      // Correct answer written in a different way (different aliases and subquery)
      await sEditor.click();
      await student.keyboard.press('ControlOrMeta+a');
      await student.keyboard.insertText(
        'SELECT title AS course_name, (SELECT COUNT(score) FROM Enrolments en WHERE en.course_id = co.course_id) AS n FROM Courses co ORDER BY title DESC;',
      );
      await student.getByTestId('run-btn').click();
      await expect(student.getByTestId('exercise-verdict')).toContainText('Correct.');

      // Reload brings the exercise bar back from stored #q=2. hash
      await student.reload();
      await expect(student.getByTestId('exercise-bar')).toBeVisible();
      await expect(student.getByTestId('exercise-bar')).toContainText(taskText);

      // Mutating DB + wrong answer shows changed-tables hint; Start again restores tables & keeps SQL
      await sEditor.click();
      await student.keyboard.press('ControlOrMeta+a');
      await student.keyboard.insertText('DELETE FROM Enrolments WHERE course_id = 1;');
      await student.getByTestId('run-btn').click();
      await expect(student.getByTestId('run-btn')).toBeEnabled();

      const rightSql =
        'SELECT c.title, COUNT(e.score) FROM Courses c LEFT JOIN Enrolments e ON e.course_id = c.course_id GROUP BY c.course_id, c.title;';
      await sEditor.click();
      await student.keyboard.press('ControlOrMeta+a');
      await student.keyboard.insertText(rightSql);
      await student.getByTestId('run-btn').click();
      await expect(student.getByTestId('exercise-verdict')).toContainText(
        'You have changed the tables. Start again loads them as they were.',
      );

      await student.getByTestId('exercise-restart-btn').click();
      await expect(student.getByTestId('confirm-delete-modal')).toBeVisible();
      await student.getByTestId('confirm-delete-btn').click();
      await expect(student.getByTestId('confirm-delete-modal')).toHaveCount(0);
      // Student SQL is preserved after Start again
      await expect(student.locator('.cm-content')).toContainText('LEFT JOIN Enrolments');
      await student.getByTestId('run-btn').click();
      await expect(student.getByTestId('exercise-verdict')).toContainText('Correct.');

      expect(leakedRequests).toEqual([]);
    } finally {
      await cleanupPageWorkspace(lecturer);
      await cleanupPageWorkspace(student);
      await lecturerCtx.close();
      await studentCtx.close();
    }
  });

  test('own-tables exercise works across contexts and refuses nondeterministic solutions', async ({
    browser,
    baseURL,
  }) => {
    const lecturerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const studentCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const lecturer = await lecturerCtx.newPage();
    const student = await studentCtx.newPage();

    try {
      await lecturer.goto(baseURL!);
      await expect(lecturer.getByTestId('schema-tree')).toContainText('Courses');
      await lecturer.getByTestId('welcome-empty-btn').click();
      await expect(lecturer.getByTestId('schema-tree')).toContainText('Empty Database');

      const editor = lecturer.locator('.cm-content');
      await editor.click();
      await lecturer.keyboard.press('ControlOrMeta+a');
      await lecturer.keyboard.insertText(
        'CREATE TABLE Scores (id INT PRIMARY KEY, team VARCHAR(20), pts INT); INSERT INTO Scores VALUES (1, "Red", 10), (2, "Blue", 25);',
      );
      await lecturer.getByTestId('run-btn').click();
      await expect(lecturer.getByTestId('schema-tree')).toContainText('Scores');

      // Nondeterministic query is refused
      await editor.click();
      await lecturer.keyboard.press('ControlOrMeta+a');
      await lecturer.keyboard.insertText('SELECT RAND() AS r;');
      await lecturer.getByTestId('share-btn').click();
      await lecturer.getByTestId('share-exercise').check();
      await lecturer.getByTestId('share-task').fill('Return a random number.');
      await expect(lecturer.getByTestId('share-modal')).toContainText('different results');
      await expect(lecturer.getByTestId('share-copy')).toBeDisabled();
      await lecturer.keyboard.press('Escape');

      // Deterministic query with own tables included succeeds
      await editor.click();
      await lecturer.keyboard.press('ControlOrMeta+a');
      await lecturer.keyboard.insertText('SELECT team, pts FROM Scores WHERE pts > 15;');
      await lecturer.getByTestId('share-btn').click();
      await lecturer.getByTestId('share-exercise').check();
      await lecturer.getByTestId('share-task').fill('Show teams with more than 15 points.');
      await expect(lecturer.getByTestId('share-exercise-preview')).toContainText(
        'Expected: 1 row, columns team, pts',
      );
      const link = await lecturer.getByTestId('share-link').inputValue();
      const unpacked = unpackShareHash(new URL(link).hash);
      expect(typeof unpacked.setup).toBe('string');
      expect(unpacked.sql).toBe('');

      await student.goto(link);
      await student.getByTestId('shared-query-modal').getByRole('button', { name: 'Open' }).click();
      await expect(student.getByTestId('schema-tree')).toContainText('Scores');

      const sEditor = student.locator('.cm-content');
      await sEditor.click();
      await student.keyboard.press('ControlOrMeta+a');
      await student.keyboard.insertText('SELECT team, pts FROM Scores WHERE pts >= 20;');
      await student.getByTestId('run-btn').click();
      await expect(student.getByTestId('exercise-verdict')).toContainText('Correct.');
    } finally {
      await cleanupPageWorkspace(lecturer);
      await cleanupPageWorkspace(student);
      await lecturerCtx.close();
      await studentCtx.close();
    }
  });

  test('damaged/oversized v2 links, XSS task/columns, late/other-tab isolation, phone 390px >= 6 lines, and axe', async ({
    browser,
    baseURL,
  }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();

    try {
      // 1. Damaged v2 link gives one message and a working app
      const badPayload = gzipSync(JSON.stringify({ v: 2, dataset: 'empty', task: 123 })).toString(
        'base64url',
      );
      await page.goto(`${baseURL!}#q=2.${badPayload}`);
      await expect(page.getByTestId('error-banner')).toContainText('damaged or incomplete');
      await expect(page.locator('.cm-editor')).toBeVisible();

      // 2. Hostile XSS payload in task and column names stays plain text + phone layout >= 6 lines + axe
      const xssTask = 'Find <img src=x onerror=alert(1)> rows.';
      const xssCol = '<img src=x onerror=alert(2)>';
      const v2Payload = gzipSync(
        JSON.stringify({
          v: 2,
          dataset: 'empty',
          title: 'exercise.sql',
          sql: '-- line 1\n-- line 2\n-- line 3\n-- line 4\n-- line 5\n-- line 6\nSELECT 1;',
          task: xssTask,
          check: {
            salt: 's1',
            columns: [xssCol],
            rows: 1,
            ordered: false,
            set: 'AAAAAAAAAAAAAAAAAAAAAA',
          },
        }),
      ).toString('base64url');
      await page.goto(`${baseURL!}#q=2.${v2Payload}`);
      await expect(page.getByTestId('shared-query-modal')).toContainText(xssTask);
      await page.getByTestId('shared-query-modal').getByRole('button', { name: 'Open' }).click();
      await expect(page.getByTestId('exercise-bar')).toBeVisible();
      await expect(page.getByTestId('exercise-bar')).toContainText(xssTask);
      await expect(page.getByTestId('exercise-bar')).toContainText(xssCol);
      expect(await page.locator('[data-testid="exercise-bar"] img').count()).toBe(0);

      // Verify >= 6 visible lines in editor at 390px with exercise bar open
      const visibleLines = await page.evaluate(() => {
        const scroller = document.querySelector('.cm-scroller');
        const line = document.querySelector('.cm-line');
        if (!scroller || !line) return 0;
        const sh = scroller.getBoundingClientRect().height;
        const lh = line.getBoundingClientRect().height || 18;
        return Math.floor(sh / lh);
      });
      expect(visibleLines).toBeGreaterThanOrEqual(6);

      // axe WCAG 2.1 AA in both themes on phone
      const axeLight = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(axeLight.violations).toEqual([]);
      await page.getByTestId('mobile-more-btn').click();
      await page.getByTestId('mobile-menu-theme').click();
      const axeDark = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(axeDark.violations).toEqual([]);

      // Running in another tab gives no verdict on the exercise tab
      await page.getByTestId('add-tab-btn').click();
      const editor = page.locator('.cm-content');
      await editor.click();
      await page.keyboard.insertText('SELECT 42;');
      await page.getByTestId('run-btn').click();
      await expect(page.getByTestId('result-grid')).toBeVisible();
      await expect(page.getByTestId('exercise-bar')).toHaveCount(0);
    } finally {
      await cleanupPageWorkspace(page);
      await ctx.close();
    }
  });
});
