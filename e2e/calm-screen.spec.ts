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

test.describe('WP6 calm screen, toolbar, words, and layout height', () => {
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

  test('toolbar stays one row (<48px) from 1024 to 1920px in both themes, and editor+results height is >=15% higher at 1280x720', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toContainText('Students');

    // Measure editor + results combined height at 1280x720 (baseline on d7e8dfe was 495.41px; +15% = 569.72px)
    const combinedH = await page.evaluate(() => {
      const panes = [
        ...document.querySelectorAll('.splitpanes--horizontal > .splitpanes__pane'),
      ].map((e) => e.getBoundingClientRect().height);
      return (panes[0] ?? 0) + (panes[1] ?? 0);
    });
    expect(combinedH, 'editor+results height at 1280x720').toBeGreaterThanOrEqual(570);

    // Toolbar single-row check across projector & desktop widths in light and dark themes
    for (const theme of ['light', 'dark'] as const) {
      if (theme === 'dark') {
        await page.getByTestId('theme-btn').click();
      }
      for (const width of [1024, 1280, 1366, 1440, 1920]) {
        await page.setViewportSize({ width, height: 768 });
        const h = await page
          .locator('header.toolbar')
          .evaluate((el) => el.getBoundingClientRect().height);
        expect(h, `toolbar height at ${width}px (${theme})`).toBeLessThan(48);
      }
    }

    // Check words & headings
    await expect(page.getByRole('tab', { name: 'Results' })).toBeVisible();
    await expect(page.getByTestId('schema-tree')).toContainText('Database');
    await expect(page.getByTestId('schema-tree')).toContainText('Sample: Campus');

    // Run first query -> clean status & grid wording
    await page.getByTestId('welcome-run-first-btn').click();
    await expect(page.getByTestId('row-count-summary')).toContainText('20 rows');
    await expect(page.getByTestId('status-bar')).toContainText(/20 rows in \d+(\.\d+)? (ms|s)/);
  });

  test('phone 390px has no horizontal scrolling and compact status bar when closed', async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await ctx.newPage();
    await page.goto('/');
    await expect(page.getByTestId('welcome-empty-state')).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);

    const statusBarH = await page
      .getByTestId('status-bar')
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(statusBarH).toBeLessThan(44);
    await ctx.close();
  });
});
