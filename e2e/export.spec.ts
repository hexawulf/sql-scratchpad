import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

async function run(page: Page, sql: string): Promise<void> {
  await page.locator('[data-testid="sql-editor"] .cm-content').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(sql);
  await page.getByTestId('run-btn').click();
  await expect(page.getByTestId('run-btn')).toBeEnabled();
  await expect(page.getByTestId('error-banner')).toHaveCount(0);
}

async function exportFile(
  page: Page,
  button = 'export-btn',
): Promise<{ name: string; sql: string }> {
  if (button === 'export-btn') await page.getByTestId('file-menu-btn').click();
  const download = page.waitForEvent('download');
  await page.getByTestId(button).click();
  const file = await download;
  return { name: file.suggestedFilename(), sql: await readFile(await file.path(), 'utf8') };
}

test.describe('Export .sql', () => {
  test.beforeEach(async ({ page }) => {
    // The native save dialog cannot be driven; without it the app downloads the file.
    await page.addInitScript(() => {
      delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    });
    await page.goto('/');
    await page.getByTestId('welcome-sample-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Loans');
  });

  test.afterEach(async ({ page }) => {
    const id = await page.evaluate(
      () => (JSON.parse(localStorage.getItem('sql-scratchpad:v1')!) as { wsId: string }).wsId,
    );
    await page.request.delete(`/api/workspaces/${id}`);
  });

  test('a database can be exported, reset and imported again', async ({ page }) => {
    await run(
      page,
      "CREATE TABLE my_work (note TEXT); INSERT INTO my_work VALUES ('漢字; it''s');",
    );
    const { name, sql } = await exportFile(page);
    expect(name).toMatch(/^sample-library-\d{4}-\d{2}-\d{2}\.sql$/);
    expect(sql).toMatch(/-- Export complete\n$/);
    await expect(page.getByTestId('status-log')).toContainText(`Exported ${name}`);
    await expect(page.getByTestId('expired-banner')).toHaveCount(0);

    await page.getByTestId('file-menu-btn').click();
    await page.getByTestId('reset-btn').click();
    await page.getByTestId('confirm-delete-btn').click();
    await expect(page.getByTestId('schema-tree')).not.toContainText('my_work');
    await page
      .locator('input[type="file"]')
      .setInputFiles({ name, mimeType: 'application/sql', buffer: Buffer.from(sql) });
    await page.getByTestId('import-confirm-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('my_work');
    await expect(page.getByTestId('schema-tree')).toContainText('Loans');
    await run(page, 'SELECT note FROM my_work;');
    await expect(page.getByTestId('result-grid')).toContainText("漢字; it's");
  });

  test('says that an open transaction is not included and that a file is too large to import', async ({
    page,
  }) => {
    await run(
      page,
      `CREATE TABLE big (b LONGTEXT); INSERT INTO big SELECT REPEAT('x', 1000000) FROM seq_1_to_7;
       START TRANSACTION; INSERT INTO big VALUES ('uncommitted');`,
    );
    const { sql } = await exportFile(page);
    expect(sql).not.toContain('uncommitted');
    const notice = page.getByTestId('expired-banner');
    await expect(notice).toContainText('uncommitted changes are not included');
    await expect(notice).toContainText('larger than the import limit of this site (6 MB)');
  });

  test('saves nothing when the file is not complete', async ({ page }) => {
    let downloads = 0;
    page.on('download', () => (downloads += 1));
    await page.route('**/export', (route) =>
      route.fulfill({ body: 'CREATE TABLE a (id INT);\n-- Export failed: it took too long\n' }),
    );
    await page.getByTestId('file-menu-btn').click();
    await page.getByTestId('export-btn').click();
    await expect(page.getByTestId('error-banner')).toContainText(
      'Export failed: it took too long. Nothing was saved.',
    );
    await page.getByTestId('file-menu-btn').click();
    await expect(page.getByTestId('export-btn')).toBeEnabled();
    await page.keyboard.press('Escape');
    expect(downloads).toBe(0);
  });

  test('phone menu: groups, export, inside the viewport', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId('mobile-more-btn').click();
    const menu = page.getByTestId('mobile-menu');
    await expect(menu.getByRole('group', { name: 'Query' }).getByRole('menuitem')).toHaveCount(3);
    await expect(menu.getByRole('group', { name: 'Database' }).getByRole('menuitem')).toHaveCount(
      3,
    );
    const box = (await menu.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    expect((await exportFile(page, 'mobile-menu-export')).sql).toMatch(/-- Export complete\n$/);
  });
});
