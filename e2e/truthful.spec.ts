import { expect, test, type Page } from '@playwright/test';

const editor = (page: Page) => page.locator('[data-testid="sql-editor"] .cm-content');

async function type(page: Page, sql: string): Promise<void> {
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(sql);
}

async function run(page: Page, sql: string): Promise<void> {
  await type(page, sql);
  await page.getByTestId('run-btn').click();
  await expect(page.getByTestId('run-btn')).toBeEnabled();
}

async function resetDatabase(page: Page): Promise<void> {
  const done = page.getByTestId('status-log').getByText('Database reset');
  const before = await done.count();
  await page.getByTestId('file-menu-btn').click();
  await page.getByTestId('reset-btn').click();
  await expect(done).toHaveCount(before + 1);
}

const tab = (page: Page, name: string) =>
  page.getByTestId('tab-bar').getByRole('tab').filter({ hasText: name });

test.describe('The screen tells the truth', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('welcome-sample-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Loans');
    await expect(page.getByTestId('status-log')).toContainText('Database reset');
  });

  test.afterEach(async ({ page }) => {
    const id = await page.evaluate(
      () => (JSON.parse(localStorage.getItem('sql-scratchpad:v1')!) as { wsId: string }).wsId,
    );
    await page.request.delete(`/api/workspaces/${id}`);
  });

  test('Safe Update Mode still protects after Reset DB', async ({ page }) => {
    await page.getByTestId('settings-btn').click();
    await page.getByLabel(/Safe Update/).click();
    await expect(page.getByLabel(/Safe Update/)).toBeChecked();
    await page.getByLabel('Close settings').click();
    await resetDatabase(page);
    await run(page, 'DELETE FROM Loans;');
    await expect(page.getByTestId('status-log')).toContainText('ERROR 1175');
  });

  test('says when a new database session replaced the old one', async ({ page }) => {
    await page.route('**/exec', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), sessionReplaced: true },
      });
    });
    await run(page, 'SELECT 1;');
    const text =
      'New database session. Open transactions, temporary tables and @variables are gone.';
    await expect(page.getByTestId('expired-banner')).toContainText(text);
    await expect(page.getByTestId('status-log')).toContainText(text);
  });

  test('a table preview never replaces the text of the visitor', async ({ page }) => {
    const mine = "SELECT 'my long work';";
    await type(page, mine);
    const tree = page.getByTestId('schema-tree');
    await tree.getByText('Loans', { exact: true }).dblclick();
    await expect(editor(page)).toContainText('SELECT * FROM `Loans`');
    await expect(page.getByTestId('result-grid')).toContainText('loan_id');
    await tree.getByText('Books', { exact: true }).dblclick();
    await expect(editor(page)).toContainText('SELECT * FROM `Books`');
    await expect(page.getByTestId('tab-bar').getByRole('tab')).toHaveText([/tour\.sql/, /Books/]);

    // Once the visitor has changed it, the preview is an ordinary tab.
    await type(page, 'SELECT 2;');
    await tree.getByText('Loans', { exact: true }).dblclick();
    await expect(page.getByTestId('tab-bar').getByRole('tab')).toHaveCount(3);
    await tab(page, 'Books').click();
    await expect(editor(page)).toHaveText('SELECT 2;');
    await tab(page, 'tour.sql').click();
    await expect(editor(page)).toHaveText(mine);
  });

  test('History opens a new tab, unless nothing would be lost', async ({ page }) => {
    await run(page, "SELECT 'first';");
    await type(page, 'SELECT not_finished');
    const pick = async (): Promise<void> => {
      await page.getByTestId('history-tab-btn').click();
      await page.getByTestId('history-panel').getByText("SELECT 'first';").click();
    };
    await pick();
    await expect(editor(page)).toHaveText("SELECT 'first';");
    await expect(page.getByTestId('tab-bar').getByRole('tab')).toHaveCount(2);
    await pick(); // nobody has changed this tab
    await expect(page.getByTestId('tab-bar').getByRole('tab')).toHaveCount(2);
    await tab(page, 'tour.sql').click();
    await expect(editor(page)).toHaveText('SELECT not_finished');
  });

  test('each tab has its own undo history, cursor and scroll position', async ({ page }) => {
    const lines = Array.from({ length: 80 }, (_, i) => `SELECT ${i + 1};`).join('\n');
    await type(page, lines);
    await page.keyboard.type(' -- end');
    const scroller = page.locator('[data-testid="sql-editor"] .cm-scroller');
    const top = await scroller.evaluate((el) => el.scrollTop);
    expect(top).toBeGreaterThan(300);

    await page.getByTestId('add-tab-btn').click();
    await expect(editor(page)).toHaveText('');
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+Z');
    await expect(editor(page)).toHaveText('');
    await page.keyboard.type('SELECT 7;');

    await tab(page, 'tour.sql').click();
    await expect(editor(page)).toContainText('SELECT 80; -- end');
    await expect
      .poll(async () => Math.abs((await scroller.evaluate((el) => el.scrollTop)) - top))
      .toBeLessThan(5);
    await editor(page).focus();
    await page.keyboard.type('!');
    await expect(editor(page)).toContainText('SELECT 80; -- end!');
    await page.keyboard.press('ControlOrMeta+Z');
    await page.keyboard.press('ControlOrMeta+Z');
    await expect(editor(page)).not.toContainText('-- end');
    await expect(editor(page)).not.toContainText('SELECT 7;');
  });

  test('a busy server is asked again, without an error on the screen', async ({ page }) => {
    let refused = 0;
    await page.route('**/schema', async (route) => {
      if (refused === 2) return route.fallback();
      refused += 1;
      await route.fulfill({
        status: 503,
        headers: { 'retry-after': '1' },
        json: { error: { code: 'SCHEMA_BUSY', message: 'Busy.' } },
      });
    });
    await resetDatabase(page);
    expect(refused).toBe(2);
    await expect(page.getByTestId('error-banner')).toHaveCount(0);
    await expect(page.getByTestId('schema-tree')).toContainText('Loans');
  });

  test('a table list that cannot be read is not shown as an old or empty one', async ({ page }) => {
    await page.route('**/schema', (route) =>
      route.fulfill({
        status: 503,
        headers: { 'retry-after': '30' },
        json: { error: { code: 'DB_BUSY', message: 'Busy.' } },
      }),
    );
    await page.getByTestId('dataset-select').selectOption('empty');
    await expect(page.getByTestId('schema-tree-error')).toContainText('try again in 30 seconds');
    await expect(page.getByTestId('schema-tree')).not.toContainText('Tables (');
  });

  test('the error mark goes away when the statement works', async ({ page }) => {
    const mark = page.locator('.cm-error-line');
    await run(page, 'SELECT * FROM later;');
    await expect(mark).toHaveCount(1);
    await page.getByTestId('add-tab-btn').click();
    await run(page, 'CREATE TABLE later (id INT);');
    await tab(page, 'tour.sql').click();
    await page.getByTestId('run-btn').click();
    await expect(page.getByTestId('row-count-summary')).toContainText('0');
    await expect(mark).toHaveCount(0);
  });

  test('an import that leaves a transaction open shows it', async ({ page }) => {
    await page.getByTestId('import-file-input').setInputFiles({
      name: 'open.sql',
      mimeType: 'text/plain',
      buffer: Buffer.from('CREATE TABLE a (i INT); START TRANSACTION; INSERT INTO a VALUES (1);'),
    });
    await page.getByTestId('import-confirm-btn').click();
    await expect(page.getByTestId('status-log')).toContainText('Imported open.sql');
    await expect(page.getByTestId('tx-badge').first()).toBeVisible();
  });

  test('a query from History does not get the name of a table', async ({ page }) => {
    await run(page, "SELECT 'mine';");
    await page.getByTestId('schema-tree').getByText('Loans', { exact: true }).dblclick();
    await expect(tab(page, 'Loans.sql')).toHaveCount(1);
    await page.getByTestId('history-tab-btn').click();
    await page.getByTestId('history-panel').getByText("SELECT 'mine';").click();
    await expect(editor(page)).toHaveText("SELECT 'mine';");
    await expect(tab(page, 'Loans.sql')).toHaveCount(0);
  });
});
