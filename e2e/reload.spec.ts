import { expect, test, type Page } from '@playwright/test';

// A reload (F5) and a closed tab look the same to the server. Neither may cost the visitor data.

async function openEmpty(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByTestId('welcome-empty-btn').click();
  await expect(page.getByTestId('welcome-empty-btn')).toHaveCount(0);
  await expect(page.getByTestId('status-log')).toContainText('Workspace ready');
}

async function run(page: Page, sql: string): Promise<void> {
  await page.locator('[data-testid="sql-editor"] .cm-content').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(sql);
  await page.getByTestId('run-btn').click();
  await expect(page.getByTestId('run-btn')).toBeEnabled();
  await expect(page.getByTestId('error-banner')).toHaveCount(0);
}

function countCreated(page: Page): () => number {
  let created = 0;
  page.context().on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/api/workspaces')) created += 1;
  });
  return () => created;
}

test.describe('reload keeps the database', () => {
  test.afterEach(async ({ page }) => {
    const id = await page
      .evaluate(() => {
        const raw = window.localStorage.getItem('sql-scratchpad:v1');
        return raw ? (JSON.parse(raw) as { wsId?: string | null }).wsId : null;
      })
      .catch(() => null);
    if (id) await page.request.delete(`/api/workspaces/${id}`).catch(() => {});
  });

  test('tables, rows and an open transaction survive a reload', async ({ page }) => {
    const created = countCreated(page);
    await openEmpty(page);
    await run(page, 'CREATE TABLE my_work (id INT PRIMARY KEY); INSERT INTO my_work VALUES (1);');
    await expect(page.getByTestId('schema-tree')).toContainText('my_work');
    await run(page, 'START TRANSACTION; INSERT INTO my_work VALUES (2);');
    await expect(page.getByTestId('tx-badge')).toBeVisible();

    await page.reload();
    await expect(page.getByTestId('schema-tree')).toContainText('my_work');
    await expect(page.getByText(/workspace expired/i)).toHaveCount(0);
    await expect(page.getByTestId('tx-badge')).toBeVisible();

    await run(page, 'ROLLBACK; SELECT * FROM my_work;');
    await expect(page.getByTestId('tx-badge')).toHaveCount(0);
    await expect(page.getByTestId('row-count-summary')).toContainText('Total rows loaded: 1');
    expect(created()).toBe(1);
  });

  test('closing one of two tabs keeps the database for the other', async ({ page, context }) => {
    const created = countCreated(page);
    await openEmpty(page);
    await run(page, 'CREATE TABLE my_work (id INT PRIMARY KEY); INSERT INTO my_work VALUES (1);');
    await expect(page.getByTestId('schema-tree')).toContainText('my_work');

    const other = await context.newPage();
    await other.goto('/');
    await expect(other.getByTestId('schema-tree')).toContainText('my_work');
    await other.goto('about:blank');
    await other.close();
    // Playwright does not report the beacon of a page that is gone, so give it time to arrive.
    await page.waitForTimeout(500);

    await run(page, 'SELECT * FROM my_work;');
    await expect(page.getByTestId('row-count-summary')).toContainText('Total rows loaded: 1');
    expect(created()).toBe(1);
  });

  test('ten quick reloads end in the same workspace', async ({ page }) => {
    const created = countCreated(page);
    await openEmpty(page);
    await run(page, 'CREATE TABLE my_work (id INT PRIMARY KEY);');
    await expect(page.getByTestId('schema-tree')).toContainText('my_work');
    for (let i = 0; i < 10; i += 1) {
      // Chromium refuses the command while it still swaps the last page for the new one.
      await expect(() => page.reload({ waitUntil: 'commit' })).toPass({ timeout: 5000 });
    }
    await expect(page.getByTestId('schema-tree')).toContainText('my_work');
    expect(created()).toBe(1);
  });
});
