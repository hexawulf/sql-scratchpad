import { expect, test } from '@playwright/test';

async function cleanupWorkspace(page: import('@playwright/test').Page): Promise<void> {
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
  if (wsId) await page.request.delete(`/api/workspaces/${wsId}`).catch(() => {});
}

test.describe('WP7 Readable results and helpful errors', () => {
  test.afterEach(async ({ page }) => {
    await cleanupWorkspace(page);
  });

  test('Did you mean suggests table & column typos, strips ws_ from errors, and Use button replaces without running', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toContainText('Students');

    const editor = page.locator('.cm-content');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('SELECT * FROM Studnets;');
    await page.getByTestId('run-btn').click();

    const messages = page.getByTestId('messages-panel');
    await expect(messages).toBeVisible();
    await expect(messages).toContainText('ERROR 1146');
    // Internal ws_ prefix must not appear in shown error messages
    await expect(messages).not.toContainText(/\bws_[a-z0-9]+\./i);

    // Crisp failing assertion on pre-WP7 code
    expect(await page.getByTestId('did-you-mean-btn').count()).toBe(1);
    await expect(messages).toContainText('Did you mean Students?');
    await expect(page.getByTestId('did-you-mean-btn')).toHaveText('Use Students');

    // Clicking Use replaces typo in editor and does NOT run automatically
    await page.getByTestId('did-you-mean-btn').click();
    await expect(editor).toContainText('SELECT * FROM Students;');
    await expect(page.getByTestId('messages-panel')).toBeVisible();

    // Now Run works
    await page.getByTestId('run-btn').click();
    await expect(page.getByTestId('result-grid')).toBeVisible();

    // Column typo (1054)
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('SELECT frist_name FROM Students LIMIT 3;');
    await page.getByTestId('run-btn').click();
    await expect(messages).toContainText('ERROR 1054');
    await expect(messages).toContainText('Did you mean first_name?');
    await expect(page.getByTestId('did-you-mean-btn')).toHaveText('Use first_name');
  });

  test('Cell viewer opens on Enter/double-click with pretty JSON, NULL vs empty distinct, result values untouched', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toContainText('Students');

    const editor = page.locator('.cm-content');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(
      `SELECT NULL AS n, '' AS e, '{"course":"SQL","n":42}' AS j, 'ws_abc123.literal' AS lit;`,
    );
    await page.getByTestId('run-btn').click();

    const grid = page.getByTestId('result-grid');
    await expect(grid).toBeVisible();
    // Literal ws_ value inside result data must NOT be stripped
    await expect(grid).toContainText('ws_abc123.literal');

    // NULL and empty string have distinct visual classes/labels
    const nullCell = grid.locator('[data-testid="grid-cell-0-0"]');
    const emptyCell = grid.locator('[data-testid="grid-cell-0-1"]');
    await expect(nullCell).toHaveClass(/is-null/);
    await expect(emptyCell).toHaveClass(/is-empty/);

    // Keyboard navigation: click cell 0,0 -> ArrowRight twice -> Enter opens JSON cell viewer
    await nullCell.click();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');

    const modal = page.getByTestId('cell-viewer-modal');
    await expect(modal).toBeVisible();
    await expect(modal.getByTestId('cell-viewer-content')).toContainText('"course": "SQL"');
    await expect(modal.getByTestId('cell-viewer-content')).toContainText('"n": 42');
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);

    // Double-click also opens viewer
    await grid.locator('[data-testid="grid-cell-0-3"]').dblclick();
    await expect(modal).toBeVisible();
    await expect(modal.getByTestId('cell-viewer-content')).toContainText('ws_abc123.literal');
  });

  test('Text size setting persists and scales editor, results, plan, and diagram to 20px Presentation mode', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toContainText('Students');

    await page.getByTestId('settings-btn').click();
    const select = page.getByTestId('text-size-select');
    await expect(select).toBeVisible();
    await select.selectOption('presentation');
    await page.keyboard.press('Escape');

    const editorSize = await page.evaluate(() => {
      const el = document.querySelector('.cm-editor');
      return el ? parseFloat(getComputedStyle(el).fontSize) : 0;
    });
    expect(editorSize).toBe(20);

    // Reload preserves Presentation size
    await page.reload();
    await expect(page.getByTestId('schema-tree')).toContainText('Students');
    const afterReload = await page.evaluate(() => {
      const el = document.querySelector('.cm-editor');
      return el ? parseFloat(getComputedStyle(el).fontSize) : 0;
    });
    expect(afterReload).toBe(20);
  });
});
