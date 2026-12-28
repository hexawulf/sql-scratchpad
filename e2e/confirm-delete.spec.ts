import { expect, test } from '@playwright/test';

async function deleteWorkspace(
  page: import('@playwright/test').Page,
  request: import('@playwright/test').APIRequestContext,
  wsId: string,
): Promise<void> {
  const res = await page.request.delete(`/api/workspaces/${wsId}`).catch(() => null);
  if (res?.ok()) return;
  await request.delete(`/api/workspaces/${wsId}`).catch(() => {});
}

async function runSql(page: import('@playwright/test').Page, sql: string): Promise<void> {
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(sql);
  await page.getByTestId('run-btn').click();
}

test.describe('WP2 safety: confirm before deleting & DB restart message', () => {
  test.afterEach(async ({ page, request }) => {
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
    if (wsId) await deleteWorkspace(page, request, wsId);
  });

  test('Reset DB asks before deleting user tables; Cancel keeps them and Continue deletes them', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toBeVisible();
    await runSql(page, 'CREATE TABLE keep_me (id INT PRIMARY KEY);');
    await expect(page.getByTestId('schema-tree')).toContainText('keep_me');

    await page.getByTestId('file-menu-btn').click();
    await page.getByTestId('reset-btn').click();
    const modal = page.getByTestId('confirm-delete-modal');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('This deletes your tables.');
    await expect(page.getByTestId('confirm-cancel-btn')).toBeFocused();

    await page.getByTestId('confirm-cancel-btn').click();
    await expect(modal).toBeHidden();
    await expect(page.getByTestId('schema-tree')).toContainText('keep_me');

    await page.getByTestId('file-menu-btn').click();
    await page.getByTestId('reset-btn').click();
    await expect(modal).toBeVisible();
    await page.getByTestId('confirm-delete-btn').click();
    await expect(modal).toBeHidden();
    await expect(page.getByTestId('schema-tree')).not.toContainText('keep_me');
  });

  test('Changing dataset asks before deleting; Cancel restores previous dataset selection', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toBeVisible();
    const originalDataset = await page.getByTestId('dataset-select').inputValue();
    const otherDataset = originalDataset === 'empty' ? 'sample-library' : 'empty';

    await runSql(page, 'CREATE TABLE keep_ds (id INT PRIMARY KEY);');
    await expect(page.getByTestId('schema-tree')).toContainText('keep_ds');

    await page.getByTestId('dataset-select').selectOption(otherDataset);
    const modal = page.getByTestId('confirm-delete-modal');
    await expect(modal).toBeVisible();
    await page.getByTestId('confirm-cancel-btn').click();
    await expect(modal).toBeHidden();
    await expect(page.getByTestId('dataset-select')).toHaveValue(originalDataset);
    await expect(page.getByTestId('schema-tree')).toContainText('keep_ds');

    await page.getByTestId('dataset-select').selectOption(otherDataset);
    await expect(modal).toBeVisible();
    await page.getByTestId('confirm-delete-btn').click();
    await expect(modal).toBeHidden();
    await expect(page.getByTestId('dataset-select')).toHaveValue(otherDataset);
    await expect(page.getByTestId('schema-tree')).not.toContainText('keep_ds');
  });

  test('Import into a fresh workspace asks when tables were changed; Cancel keeps tables', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toBeVisible();
    await runSql(page, 'CREATE TABLE keep_imp (id INT PRIMARY KEY);');
    await expect(page.getByTestId('schema-tree')).toContainText('keep_imp');

    await page.getByTestId('import-file-input').setInputFiles({
      name: 'new_tbl.sql',
      mimeType: 'application/sql',
      buffer: Buffer.from('CREATE TABLE imported_tbl (id INT PRIMARY KEY);\n'),
    });
    await expect(page.getByTestId('import-modal')).toBeVisible();
    await page.getByTestId('import-confirm-btn').click();

    const confirmModal = page.getByTestId('confirm-delete-modal');
    await expect(confirmModal).toBeVisible();
    await page.getByTestId('confirm-cancel-btn').click();
    await expect(confirmModal).toBeHidden();
    await expect(page.getByTestId('schema-tree')).toContainText('keep_imp');

    await page.getByTestId('import-file-input').setInputFiles({
      name: 'new_tbl.sql',
      mimeType: 'application/sql',
      buffer: Buffer.from('CREATE TABLE imported_tbl (id INT PRIMARY KEY);\n'),
    });
    await expect(page.getByTestId('import-modal')).toBeVisible();
    await page.getByTestId('import-confirm-btn').click();
    await expect(confirmModal).toBeVisible();
    await page.getByTestId('confirm-delete-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('imported_tbl');
    await expect(page.getByTestId('schema-tree')).not.toContainText('keep_imp');
  });

  test('Failed export from confirm dialog deletes nothing', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toBeVisible();
    await runSql(page, 'CREATE TABLE keep_exp (id INT PRIMARY KEY);');
    await expect(page.getByTestId('schema-tree')).toContainText('keep_exp');

    await page.route(/\/api\/workspaces\/[^/]+\/export$/, (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'disk error' } }),
      }),
    );

    await page.getByTestId('file-menu-btn').click();
    await page.getByTestId('reset-btn').click();
    const modal = page.getByTestId('confirm-delete-modal');
    await expect(modal).toBeVisible();
    await page.getByTestId('confirm-export-btn').click();
    await expect(page.getByTestId('error-banner')).toContainText('Export failed');
    await expect(page.getByTestId('schema-tree')).toContainText('keep_exp');
  });

  test('Second window changing the database closes an open confirm dialog', async ({ context }) => {
    const p1 = await context.newPage();
    await p1.goto('/');
    await expect(p1.getByTestId('schema-tree')).toBeVisible();
    await runSql(p1, 'CREATE TABLE shared_tbl (id INT PRIMARY KEY);');
    await expect(p1.getByTestId('schema-tree')).toContainText('shared_tbl');

    const p2 = await context.newPage();
    await p2.goto('/');
    await expect(p2.getByTestId('schema-tree')).toContainText('shared_tbl');

    await p1.getByTestId('file-menu-btn').click();
    await p1.getByTestId('reset-btn').click();
    await expect(p1.getByTestId('confirm-delete-modal')).toBeVisible();

    await runSql(p2, 'CREATE TABLE second_tbl (id INT PRIMARY KEY);');
    await expect(p2.getByTestId('schema-tree')).toContainText('second_tbl');

    await expect(p1.getByTestId('confirm-delete-modal')).toBeHidden();
    await expect(p1.getByTestId('schema-tree')).toContainText('second_tbl');
    await p2.close();
  });

  test('Welcome panel buttons ask before deleting if database was already changed', async ({
    context,
  }) => {
    const p1 = await context.newPage();
    await p1.goto('/');
    await expect(p1.getByTestId('welcome-empty-state')).toBeVisible();

    // A second window creates a table while p1 still displays the welcome panel
    const p2 = await context.newPage();
    await p2.goto('/');
    await expect(p2.getByTestId('schema-tree')).toBeVisible();
    await runSql(p2, 'CREATE TABLE from_tab2 (id INT PRIMARY KEY);');
    await expect(p1.getByTestId('schema-tree')).toContainText('from_tab2');

    await p1.getByTestId('welcome-sample-btn').click();
    const modal = p1.getByTestId('confirm-delete-modal');
    await expect(modal).toBeVisible();
    await p1.getByTestId('confirm-cancel-btn').click();
    await expect(p1.getByTestId('schema-tree')).toContainText('from_tab2');

    await p1.getByTestId('welcome-sample-btn').click();
    await expect(modal).toBeVisible();
    await p1.getByTestId('confirm-delete-btn').click();
    await expect(p1.getByTestId('schema-tree')).toContainText('Books');
    await expect(p1.getByTestId('schema-tree')).not.toContainText('from_tab2');
    await p2.close();
  });

  test('Mocked 503 DB_RESTARTING shows the restart message without internal server error', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toBeVisible();
    await page.route(/\/api\/workspaces\/[^/]+\/exec$/, (route) =>
      route.fulfill({
        status: 503,
        headers: { 'retry-after': '3' },
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'DB_RESTARTING',
            message:
              'The database is restarting. Your tables are kept. Try again in a few seconds.',
          },
        }),
      }),
    );
    await runSql(page, 'SELECT 1;');
    await expect(page.getByTestId('error-banner')).toContainText(
      'The database is restarting. Your tables are kept. Try again in a few seconds.',
    );
    await expect(page.getByTestId('error-banner')).not.toContainText('Internal server error');
  });
});
