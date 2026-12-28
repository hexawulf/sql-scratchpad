import { expect, test, type Page } from '@playwright/test';

/** Things that go wrong in a lesson: a lost answer, a false hint, a text that overlaps. */

async function open(page: Page, url = '/'): Promise<void> {
  await page.goto(url);
  await expect(page.getByTestId('schema-tree')).toContainText('Students');
}

async function write(page: Page, sql: string): Promise<void> {
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await page.keyboard.insertText(sql);
}

async function press(page: Page, button: 'run-btn' | 'explain-btn', sql?: string): Promise<void> {
  if (sql !== undefined) await write(page, sql);
  const answer = page.waitForResponse((res) => res.url().endsWith('/exec'));
  await page.getByTestId(button).click();
  await answer;
  await expect(page.getByTestId('run-btn')).toBeEnabled();
}

async function makeExercise(page: Page, sql: string, tables?: string): Promise<string> {
  await open(page);
  if (tables) {
    await page.getByTestId('welcome-empty-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Empty');
    await press(page, 'run-btn', tables);
  }
  await write(page, sql);
  await page.getByTestId('share-btn').click();
  await page.getByTestId('share-exercise').check();
  await page.getByTestId('share-task').fill('Find the rows.');
  await expect(page.getByTestId('share-exercise-preview')).toContainText('Expected');
  await expect(page.getByTestId('share-link')).toHaveValue(/#q=2\./);
  const link = await page.getByTestId('share-link').inputValue();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('share-modal')).toHaveCount(0);
  return link;
}

test.describe('Safe to use in a lesson', () => {
  test.afterEach(async ({ page }) => {
    const id = await page
      .evaluate(
        () =>
          (JSON.parse(localStorage.getItem('sql-scratchpad:v1') ?? '{}') as { wsId?: string }).wsId,
      )
      .catch(() => null);
    if (id) await page.request.delete(`/api/workspaces/${id}`).catch(() => null);
  });

  test('Explain refuses ANALYZE DELETE and keeps every row', async ({ page }) => {
    await open(page);
    await write(page, 'ANALYZE DELETE FROM Enrolments WHERE score < 50;');
    await page.getByTestId('explain-btn').click();
    await expect.soft(page.getByTestId('error-banner')).toContainText('ANALYZE runs the statement');
    await press(page, 'run-btn', 'SELECT COUNT(*) FROM Enrolments;');
    await expect(page.getByTestId('grid-cell-0-0')).toHaveText('3465');
  });

  test('Explain shows the table of a sorted query', async ({ page }) => {
    await open(page);
    await press(page, 'explain-btn', 'SELECT * FROM Students ORDER BY last_name;');
    await expect(page.getByTestId('plan-summary')).toContainText(
      'Reads 1,000 rows to return 1,000',
    );
    await expect(page.getByTestId('plan-table-step')).toHaveCount(1);
  });

  test('a verdict does not outlive a failed run or a reset', async ({ page }) => {
    const sql = 'SELECT title FROM Courses WHERE credits > 3';
    const link = await makeExercise(page, sql);
    await page.goto(link);
    await page.getByRole('button', { name: 'Open', exact: true }).click();
    const verdict = page.getByTestId('exercise-verdict');
    await press(page, 'run-btn', sql);
    await expect(verdict).toContainText('Correct.');

    await page.route('**/exec', (route) => route.fulfill({ status: 503, body: '{}' }));
    await press(page, 'run-btn', 'SELECT 1');
    await expect.soft(verdict).toContainText('Press Run to check your query.');
    await page.unroute('**/exec');

    await press(page, 'run-btn', sql);
    await expect(verdict).toContainText('Correct.');
    await page.getByTestId('file-menu-btn').click();
    await page.getByTestId('reset-btn').click();
    await expect(verdict).toContainText('Press Run to check your query.');
  });

  test('an exercise with its own tables does not blame the student', async ({ page }) => {
    const link = await makeExercise(
      page,
      'SELECT name FROM pets WHERE age > 2',
      "CREATE TABLE pets (id INT PRIMARY KEY, name VARCHAR(20), age INT); INSERT INTO pets VALUES (1,'Bo',3),(2,'Mia',1),(3,'Rex',7);",
    );
    await page.goto(link);
    await page.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(page.getByTestId('exercise-bar')).toBeVisible();
    await press(page, 'run-btn', 'SELECT name FROM pets WHERE age > 5');
    const verdict = page.getByTestId('exercise-verdict');
    await expect(verdict).toContainText('Your result has 1 row, expected 2.');
    await expect(verdict).toContainText('If you changed the tables');
    await expect(verdict).not.toContainText('You have changed the tables');
  });

  test('the Library button keeps a tour that the user has edited', async ({ page }) => {
    await open(page);
    await write(page, '-- my own query\nSELECT 42;');
    await page.getByTestId('welcome-sample-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Books');
    await expect(page.locator('.cm-content')).toContainText('my own query');
  });

  test('the name fix changes only the statement that failed', async ({ page }) => {
    await open(page);
    await press(page, 'run-btn', 'SELECT * FROM Studnets;\nSELECT 1 AS Studnets;');
    await page.getByTestId('did-you-mean-btn').click();
    const editor = page.locator('.cm-content');
    await expect(editor).toContainText('SELECT * FROM Students;');
    await expect(editor).toContainText('SELECT 1 AS Studnets;');

    await press(page, 'run-btn', 'SELECT * FROM Studnets;');
    await page.getByTestId('add-tab-btn').click();
    await write(page, 'SELECT 2 AS Studnets;');
    await page.getByTestId('did-you-mean-btn').click();
    await expect(page.getByTestId('error-banner')).toContainText('Open its tab first');
    await expect(editor).toContainText('SELECT 2 AS Studnets;');
  });

  test('a result part that is gone after a deploy gives a message', async ({ page }) => {
    await page.route('**/assets/ResultGrid-*.js', (route) => route.fulfill({ status: 404 }));
    await open(page);
    await press(page, 'run-btn', 'SELECT 1;');
    await expect(page.getByTestId('error-banner')).toContainText('This part could not be loaded.');
  });

  test('a new text size fits the open result and the diagram', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await open(page);
    await press(page, 'run-btn', 'SELECT * FROM Students;');
    await expect(page.getByTestId('grid-cell-1-0')).toBeVisible();
    await page.getByTestId('settings-btn').click();
    await page.getByTestId('text-size-select').selectOption('presentation');
    await page.keyboard.press('Escape');
    await expect
      .soft(async () => {
        const [first, second] = await Promise.all(
          [0, 1].map((row) => page.getByTestId(`grid-cell-${row}-0`).boundingBox()),
        );
        expect(second!.y - first!.y).toBeGreaterThanOrEqual(first!.height);
      })
      .toPass({ timeout: 3000 });

    await page.getByTestId('diagram-tab-btn').click();
    await expect(page.getByTestId('diagram-svg')).toBeVisible();
    const diagram = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.diagram-box g')];
      const overlaps = rows.filter((row) => {
        const name = row.querySelector('.col-name')!.getBoundingClientRect();
        return name.right > row.querySelector('.col-type')!.getBoundingClientRect().left;
      }).length;
      const svg = document.querySelector<SVGSVGElement>('.diagram-svg')!;
      const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
      return {
        rows: rows.length,
        overlaps,
        textPx: scale * parseFloat(getComputedStyle(svg).fontSize),
      };
    });
    expect(diagram.rows).toBe(21);
    expect(diagram.overlaps).toBe(0);
    expect(diagram.textPx).toBeGreaterThanOrEqual(15.5);
  });

  test('columns use the full pane when Run is the first action after a reload', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    await press(page, 'run-btn', 'SELECT name, building FROM Departments;');
    await expect(page.getByTestId('grid-cell-0-0')).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('schema-tree')).toContainText('Students');
    await press(page, 'run-btn');
    await expect(page.getByTestId('grid-cell-0-1')).toBeVisible();
    const gap = await page.evaluate(() => {
      const pane = document.querySelector('.grid-scroll')!.getBoundingClientRect();
      const cell = document.querySelector('[data-testid="grid-cell-0-1"]')!;
      return Math.abs(pane.right - cell.getBoundingClientRect().right);
    });
    expect(gap).toBeLessThan(24);
  });

  test('the keyboard sorts from a title, reaches every column and keeps big JSON numbers', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await open(page);
    await press(
      page,
      'run-btn',
      `SELECT '{"id": 12345678901234567890}' AS j, s.*, d.*, c.* FROM Students s JOIN Departments d USING (department_id) JOIN Courses c ON c.course_id = 1 LIMIT 3;`,
    );
    const grid = page.getByTestId('result-grid');
    await grid.focus();
    await page.keyboard.press('ArrowDown');
    await expect.soft(page.getByTestId('grid-cell-0-0')).toHaveClass(/is-active/);
    await page.getByTestId('grid-cell-0-0').click();
    for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowRight');
    await expect.soft(page.locator('.grid-cell.is-active')).toBeInViewport({ ratio: 0.9 });

    const title = page.locator('.header-btn').nth(1);
    await title.focus();
    await page.keyboard.press('Enter');
    await expect.soft(title).toHaveAttribute('aria-sort', 'ascending');
    await expect.soft(page.getByTestId('cell-viewer-modal')).toHaveCount(0);
    await page.keyboard.press('Escape');

    await page.getByTestId('grid-cell-0-0').dblclick();
    await expect(page.getByTestId('cell-viewer-content')).toContainText('12345678901234567890');
  });

  test('clicks while the page still loads are not lost', async ({ page }) => {
    await page.route('**/api/datasets', async (route) => {
      await new Promise((done) => setTimeout(done, 500));
      await route.continue();
    });
    await page.goto('/');
    await page.getByTestId('welcome-empty-btn').click();
    await page
      .getByTestId('welcome-sample-btn')
      .click({ timeout: 300 })
      .catch(() => null);
    await write(page, 'CREATE TABLE mine (id INT);');
    await page.getByTestId('run-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('mine');
  });

  test('a visit through a link does not offer a tour that is not there', async ({ page }) => {
    const link = await makeExercise(page, 'SELECT title FROM Courses WHERE credits > 3');
    const visitor = await page.context().browser()!.newContext();
    const guest = await visitor.newPage();
    try {
      await guest.goto(link);
      await guest.getByRole('button', { name: 'Not now' }).click();
      const welcome = guest.getByTestId('welcome-empty-state');
      await expect(welcome).toContainText('Real MariaDB, only for you.');
      await expect(welcome).not.toContainText('tour');
      await expect(guest.getByTestId('welcome-run-first-btn')).toHaveCount(0);
      const id = await guest.evaluate(
        () =>
          (JSON.parse(localStorage.getItem('sql-scratchpad:v1') ?? '{}') as { wsId?: string }).wsId,
      );
      if (id) await guest.request.delete(`/api/workspaces/${id}`);
    } finally {
      await visitor.close();
    }
  });
});
