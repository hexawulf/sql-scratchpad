import { expect, test, type Page } from '@playwright/test';

const editor = (page: Page) => page.locator('[data-testid="sql-editor"] .cm-content');
const tabs = (page: Page) => page.getByTestId('tab-bar').getByRole('tab');

async function type(page: Page, sql: string): Promise<void> {
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type(sql);
}

/** The text of every tab, as a visitor finds it by clicking through them. */
async function texts(page: Page): Promise<string[]> {
  const all: string[] = [];
  for (let i = 0; i < (await tabs(page).count()); i += 1) {
    await tabs(page).nth(i).click();
    all.push(await editor(page).innerText());
  }
  return all;
}

test.describe('Two windows', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('welcome-sample-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Loans');
  });

  test.afterEach(async ({ context }) => {
    const page = await context.newPage();
    await page.goto('/');
    const id = await page.evaluate(
      () => (JSON.parse(localStorage.getItem('sql-scratchpad:v1')!) as { wsId: string }).wsId,
    );
    await page.request.delete(`/api/workspaces/${id}`);
  });

  test('text typed in both windows is there after closing both', async ({ page, context }) => {
    const second = await context.newPage();
    await second.goto('/');
    await expect(second.getByTestId('schema-tree')).toContainText('Loans');

    await type(page, "SELECT 'first window';");
    await type(second, "SELECT 'second window';");
    await expect(editor(page)).toHaveText("SELECT 'first window';");
    // The text of the first window is still being edited, with its own undo history.
    await page.keyboard.type(' -- more');
    await expect(editor(page)).toHaveText("SELECT 'first window'; -- more");
    await expect(editor(second)).toHaveText("SELECT 'second window';");
    await page.close();
    await second.close();

    const again = await context.newPage();
    await again.goto('/');
    expect((await texts(again)).sort()).toEqual([
      "SELECT 'first window'; -- more",
      "SELECT 'second window';",
    ]);
  });

  test('new and closed tabs, settings and history follow', async ({ page, context }) => {
    const second = await context.newPage();
    await second.goto('/');
    await second.getByTestId('add-tab-btn').click();
    await type(second, 'SELECT 42;');
    await second.getByTestId('run-btn').click();
    await expect(tabs(page)).toHaveCount(2);
    await expect(page.getByTestId('history-tab-btn')).toContainText('(1)');
    await second.getByTestId('theme-btn').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await page.getByRole('button', { name: 'Close query_2.sql' }).click();
    await expect(tabs(second)).toHaveCount(1);
    // Neither window brings it back.
    await type(second, 'SELECT 43;');
    await type(page, 'SELECT 44;');
    expect((await texts(second)).join()).not.toContain('42');
    expect((await texts(page)).join()).not.toContain('42');
  });

  test('after both windows changed one tab, Undo still belongs to one text', async ({
    page,
    context,
  }) => {
    const second = await context.newPage();
    await second.goto('/');
    await expect(second.getByTestId('schema-tree')).toContainText('Loans');
    await type(page, "SELECT 'first';");
    await type(second, "SELECT 'second';");
    await expect(tabs(page)).toHaveCount(2);

    const own = page.getByTestId('tab-bar').getByRole('tab', { selected: true });
    const name = (await own.innerText()).trim().split('\n')[0]!;
    await tabs(page).filter({ hasNotText: '(2)' }).click();
    await expect(editor(page)).toHaveText("SELECT 'second';");
    await tabs(page).filter({ hasText: '(2)' }).click();
    expect(name).toContain('(2)');
    await expect(editor(page)).toHaveText("SELECT 'first';");
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+Z');
    await expect(editor(page)).not.toContainText('second');
  });

  test('text that is selected stays selected when the other window changes it', async ({
    page,
    context,
  }) => {
    const second = await context.newPage();
    await second.goto('/');
    await expect(second.getByTestId('schema-tree')).toContainText('Loans');
    await editor(second).click();
    await second.keyboard.press('ControlOrMeta+A');
    await type(page, "SELECT 'first';");
    await expect(editor(second)).toHaveText("SELECT 'first';");
    await second.keyboard.insertText('SELECT 2;');
    await expect(editor(second)).toHaveText('SELECT 2;');
  });

  test('tables, dataset and open transaction follow, also after a query that was running', async ({
    page,
    context,
  }) => {
    const second = await context.newPage();
    await second.goto('/');
    const tree = second.getByTestId('schema-tree');
    await expect(tree).toContainText('Loans');

    await type(page, 'CREATE TABLE fresh_one (id INT); START TRANSACTION;');
    await page.getByTestId('run-btn').click();
    await expect(tree).toContainText('fresh_one');
    await expect(second.getByTestId('tx-badge').first()).toBeVisible();

    await page.getByTestId('dataset-select').selectOption('empty');
    await page.getByTestId('confirm-delete-btn').click();
    await expect(tree).toContainText('Tables (0)');
    await expect(second.getByTestId('dataset-select')).toHaveValue('empty');
    await expect(second.getByTestId('tx-badge')).toHaveCount(0);

    // The second window is busy while the first one loads the sample again.
    await second.route('**/exec', async (route) => {
      const response = await route.fetch();
      await expect(page.getByTestId('schema-tree')).toContainText('Loans');
      await route.fulfill({ response });
    });
    await type(second, 'SELECT 1;');
    await second.getByTestId('run-btn').click();
    await expect(second.getByTestId('run-btn')).toBeDisabled();
    await page.getByTestId('dataset-select').selectOption('sample-library');
    await expect(tree).toContainText('Loans');
    await expect(second.getByTestId('dataset-select')).toHaveValue('sample-library');
    const stored = await second.evaluate(
      () => (JSON.parse(localStorage.getItem('sql-scratchpad:v1')!) as { dataset: string }).dataset,
    );
    expect(stored).toBe('sample-library');
  });
});
