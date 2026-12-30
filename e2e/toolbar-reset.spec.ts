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

async function runSql(page: import('@playwright/test').Page, sql: string): Promise<void> {
  const editor = page.locator('[data-testid="sql-editor"] .cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(sql);
  await page.getByTestId('run-btn').click();
  await expect(page.getByTestId('run-btn')).toBeEnabled();
}

test('desktop Reset DB sits between Stop and Format and preserves its confirmation rules', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByTestId('schema-tree')).toBeVisible();
  const stop = page.getByTestId('stop-btn');
  const reset = page.getByTestId('reset-btn');
  const format = page.getByTestId('format-btn');
  await expect(reset).toBeVisible();
  await expect(reset).toHaveAttribute('title', 'Reset the database to the selected dataset');
  const stopBox = await stop.boundingBox();
  const resetBox = await reset.boundingBox();
  const formatBox = await format.boundingBox();
  expect(stopBox).not.toBeNull();
  expect(resetBox).not.toBeNull();
  expect(formatBox).not.toBeNull();
  expect(stopBox!.x).toBeLessThan(resetBox!.x);
  expect(resetBox!.x).toBeLessThan(formatBox!.x);

  await reset.click();
  await expect(page.getByTestId('confirm-delete-modal')).toBeHidden();
  await expect(page.getByTestId('status-log')).toContainText('Database reset');

  await runSql(page, 'CREATE TABLE keep_me (id INT PRIMARY KEY);');
  await reset.click();
  const modal = page.getByTestId('confirm-delete-modal');
  await expect(modal).toBeVisible();
  await page.getByTestId('confirm-cancel-btn').click();
  await expect(page.getByTestId('schema-tree')).toContainText('keep_me');

  await page.getByTestId('file-menu-btn').click();
  await expect(
    page.getByTestId('file-menu').getByRole('menuitem', { name: 'Reset DB' }),
  ).toHaveCount(0);
});

test('the mobile overflow menu keeps a working Reset DB action', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByTestId('mobile-more-btn')).toBeVisible();
  await expect(page.getByTestId('run-btn')).toBeEnabled();
  await page.getByTestId('mobile-more-btn').click();
  const reset = page.getByTestId('mobile-menu-reset');
  await expect(reset).toBeVisible();
  await reset.click();
  await expect(page.getByTestId('status-log')).toContainText('Database reset');
});

test('Reset DB is disabled only while a query is running', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('schema-tree')).toBeVisible();
  const reset = page.getByTestId('reset-btn');

  const editor = page.locator('[data-testid="sql-editor"] .cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText('SELECT SLEEP(2);');
  await page.getByTestId('run-btn').click();
  await expect(reset).toBeDisabled();
  await expect(page.getByTestId('run-btn')).toBeEnabled({ timeout: 10000 });
  await expect(reset).toBeEnabled();
});

for (const width of [768, 820, 900, 980, 1024, 1280] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test.describe(`desktop toolbar at ${width}px in ${theme} theme`, () => {
      test.use({ viewport: { width, height: width === 768 ? 1024 : 900 } });

      test('fits one row and keeps About inside the window', async ({ page }) => {
        await page.goto('/');
        await expect(page.getByTestId('schema-tree')).toBeVisible();
        if (theme === 'dark') await page.getByTestId('theme-btn').click();

        const toolbar = page.getByRole('toolbar');
        const metrics = await toolbar.evaluate((element) => {
          const about = document.querySelector<HTMLElement>('[data-testid="about-btn"]');
          return {
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth,
            height: element.getBoundingClientRect().height,
            aboutRight: about?.getBoundingClientRect().right ?? Number.POSITIVE_INFINITY,
            viewportWidth: window.innerWidth,
          };
        });
        expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
        expect(metrics.height).toBeLessThan(48);
        expect(metrics.aboutRight).toBeLessThanOrEqual(metrics.viewportWidth);

        const brandWidth = (await page.locator('.brand').boundingBox())?.width ?? 0;
        const settingsLabelWidth =
          (await page.locator('.settings-label').boundingBox())?.width ?? 0;
        if (width >= 1024) {
          expect(brandWidth).toBeGreaterThan(20);
          expect(settingsLabelWidth).toBeGreaterThan(20);
          await expect(page.getByTestId('settings-btn')).toContainText('Session');
        } else {
          expect(brandWidth).toBeLessThanOrEqual(1);
          expect(settingsLabelWidth).toBeLessThanOrEqual(1);
          await expect(page.getByTestId('run-btn')).toHaveAccessibleName('Run');
          await expect(page.getByTestId('settings-btn')).toHaveAccessibleName('Session');
        }
      });
    });
  }
}

test('768px toolbar still fits while the File button says Exporting…', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: undefined,
    });
  });
  await page.goto('/');
  await expect(page.getByTestId('schema-tree')).toBeVisible();

  let releaseExport!: () => void;
  const exportResponse = new Promise<void>((resolve) => {
    releaseExport = resolve;
  });
  await page.route('**/export', async (route) => {
    await exportResponse;
    await route.fulfill({ contentType: 'application/sql', body: '-- Export complete\n' });
  });

  const downloadPromise = page.waitForEvent('download');
  void downloadPromise.catch(() => {});
  await page.getByTestId('file-menu-btn').click();
  await page.getByTestId('export-btn').click();
  await expect(page.getByTestId('file-menu-btn')).toContainText('Exporting…');
  const metrics = await page.getByRole('toolbar').evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
    height: element.getBoundingClientRect().height,
    aboutRight: document
      .querySelector<HTMLElement>('[data-testid="about-btn"]')!
      .getBoundingClientRect().right,
  }));
  try {
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
    expect(metrics.height).toBeLessThan(48);
    expect(metrics.aboutRight).toBeLessThanOrEqual(768);
  } finally {
    releaseExport();
  }
  await downloadPromise;
});
