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
