import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test.afterEach(async ({ page, request }) => {
  const wsId = await page
    .evaluate(() => {
      try {
        return (JSON.parse(localStorage.getItem('sql-scratchpad:v1') ?? '{}') as { wsId?: string })
          .wsId;
      } catch {
        return undefined;
      }
    })
    .catch(() => undefined);
  if (wsId) {
    const response = await page.request.delete(`/api/workspaces/${wsId}`).catch(() => null);
    if (!response?.ok()) await request.delete(`/api/workspaces/${wsId}`).catch(() => {});
  }
});

test('new tabs keep distinct query numbers after closing an earlier tab', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('schema-tree')).toBeVisible();
  const tabBar = page.getByTestId('tab-bar');
  const addButton = page.getByTestId('add-tab-btn');

  await addButton.click();
  await addButton.click();
  await expect(tabBar.getByRole('tab', { name: 'query_2.sql' })).toBeVisible();
  await tabBar.getByRole('button', { name: 'Close query_2.sql' }).click();
  await addButton.click();
  await addButton.click();
  await addButton.click();

  const titles = await tabBar.getByRole('tab').allTextContents();
  expect(new Set(titles).size).toBe(titles.length);
});

test('right-click renames the selected file and Save .sql downloads its name and text', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: undefined,
    });
  });
  await page.goto('/');
  await expect(page.getByTestId('schema-tree')).toBeVisible();
  const tabBar = page.getByTestId('tab-bar');
  await page.getByTestId('add-tab-btn').click();
  const query = tabBar.getByRole('tab').nth(1);
  const editor = page.locator('[data-testid="sql-editor"] .cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText('SELECT 42;');
  await tabBar.getByRole('tab').first().click();

  await query.click({ button: 'right' });

  const input = page.getByLabel('Tab name');
  await expect(input).toBeFocused();
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(violations.map((violation) => violation.id)).toEqual([]);
  await page.keyboard.insertText('homework');
  await page.keyboard.press('Enter');
  await expect(tabBar.getByRole('tab', { name: 'homework.sql' })).toBeVisible();

  const downloadPromise = page.waitForEvent('download');
  await page.getByTestId('file-menu-btn').click();
  await page.getByTestId('save-btn').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('homework.sql');
  const stream = await download.createReadStream();
  expect(stream).not.toBeNull();
  let contents = '';
  for await (const chunk of stream!) contents += Buffer.from(chunk).toString();
  expect(contents).toBe('SELECT 42;');

  await page.reload();
  await expect(tabBar.getByRole('tab', { name: 'homework.sql' })).toBeVisible();
});

test('Escape discards a rename and keeps the existing filename', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('schema-tree')).toBeVisible();
  const tabBar = page.getByTestId('tab-bar');
  await page.getByTestId('add-tab-btn').click();
  const query = tabBar.getByRole('tab', { name: 'query_2.sql' });

  await query.click({ button: 'right' });
  await page.keyboard.insertText('discarded');
  await page.keyboard.press('Escape');

  await expect(tabBar.getByRole('tab', { name: 'query_2.sql' })).toBeVisible();
  await expect(page.getByLabel('Tab name')).toHaveCount(0);
});
