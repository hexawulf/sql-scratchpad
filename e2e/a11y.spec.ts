import { gzipSync } from 'node:zlib';
import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const SHARED = gzipSync(
  JSON.stringify({ v: 1, dataset: 'empty', title: 'theirs.sql', sql: 'SELECT 1;' }),
).toString('base64url');

// WCAG 2.1 AA in every state of the app, with one workspace per theme and width.
for (const [width, height] of [
  [390, 844],
  [1440, 900],
] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test.describe(`accessibility, ${width} px, ${theme}`, () => {
      test.use({ viewport: { width, height } });

      test('no violations in the main window and in every dialog', async ({ page }) => {
        const phone = width < 768;
        const check = async (state: string): Promise<void> => {
          const { violations } = await new AxeBuilder({ page })
            .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
            .analyze();
          expect
            .soft(
              violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`),
              state,
            )
            .toEqual([]);
          const right = await page.evaluate(() => document.documentElement.scrollWidth);
          expect.soft(right, `${state}: width`).toBeLessThanOrEqual(width);
        };
        /** Presses a toolbar button, which is in the menu on a phone. */
        const press = async (name: string): Promise<void> => {
          if (phone) {
            await page.getByTestId('mobile-more-btn').click();
            await page.getByTestId(`mobile-menu-${name}`).click();
          } else {
            await page.getByTestId(`${name}-btn`).click();
          }
        };
        const run = async (sql: string): Promise<void> => {
          await page.locator('[data-testid="sql-editor"] .cm-content').click();
          await page.keyboard.press('ControlOrMeta+A');
          await page.keyboard.insertText(sql);
          await page.getByTestId('run-btn').click();
        };

        /** With its foreign key badges. */
        const openLoans = async (): Promise<void> => {
          const tree = page.getByTestId('schema-tree').filter({ visible: true });
          await tree.getByText('Loans', { exact: true }).click();
          await expect(tree.locator('.key-badge.fk').first()).toBeVisible();
        };

        await page.goto('/');
        if (theme === 'dark') await press('theme');
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(page.getByTestId('welcome-empty-state')).toBeVisible();
        await check('welcome');

        await page.getByTestId('welcome-sample-btn').click();
        await expect(page.getByTestId('status-log')).toContainText('Database reset');
        await run('START TRANSACTION; SELECT * FROM Books;');
        await expect(page.getByTestId('tx-badge').first()).toBeVisible();
        await check('result and open transaction');
        if (!phone) await openLoans();
        await run('SELECT * FROM nothing_here;');
        await expect(page.getByTestId('status-log')).toContainText('ERROR 1146');
        await check('error');

        await press('about');
        await expect(page.getByTestId('about-modal')).toBeVisible();
        await check('about');
        await page.getByTestId('about-close-btn').click();

        await press('share');
        await expect(page.getByTestId('share-link')).toHaveValue(/#q=1\./);
        await check('share');
        await page.keyboard.press('Escape');

        await page.getByTestId('import-file-input').setInputFiles({
          name: 'mine.sql',
          mimeType: 'text/plain',
          buffer: Buffer.from('CREATE TABLE t (a INT);'),
        });
        await expect(page.getByTestId('import-modal')).toBeVisible();
        await check('import');
        await page.keyboard.press('Escape');

        await page.evaluate((data) => (location.hash = `#q=1.${data}`), SHARED);
        await expect(page.getByTestId('shared-query-modal')).toBeVisible();
        await check('shared query');
        await page.keyboard.press('Escape');

        if (phone) {
          await page.getByTestId('mobile-more-btn').click();
          await expect(page.getByTestId('mobile-menu')).toBeVisible();
          await check('menu');
          await page.keyboard.press('Escape');
          await page.getByTestId('mobile-schema-btn').click();
          await expect(page.getByTestId('mobile-schema-drawer')).toBeVisible();
          await openLoans();
          await check('schema drawer');
        } else {
          await page.getByTestId('settings-btn').click();
          await expect(page.getByTestId('settings-drawer')).toBeVisible();
          await check('session settings');
          await page.getByLabel('Close settings').click();
          await page.getByTestId('history-tab-btn').click();
          await check('history');
        }

        const id = await page.evaluate(
          () =>
            (JSON.parse(localStorage.getItem('sql-scratchpad:v1') ?? '{}') as { wsId?: string })
              .wsId,
        );
        await page.request.delete(`/api/workspaces/${id}`);
      });
    });
  }
}
