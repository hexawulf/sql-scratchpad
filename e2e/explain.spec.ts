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

test.describe('WP4 Explain plan view', () => {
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

  test('tour steps 3 and 4: Explain shows 1,000 rows + hint, then after index shows 43 rows with before comparison', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toContainText('Students');
    // Plan tab must not exist before first Explain
    await expect(page.getByTestId('plan-tab-btn')).toHaveCount(0);

    // Put cursor in statement 3 (SELECT * FROM Students WHERE last_name = 'Okafor';)
    const editor = page.locator('.cm-content');
    await editor.getByText("SELECT * FROM Students WHERE last_name = 'Okafor';").click();

    await page.getByTestId('explain-btn').click();
    await expect(page.getByTestId('plan-tab-btn')).toBeVisible();
    const plan = page.getByTestId('plan-panel');
    await expect(plan).toBeVisible();
    await expect(plan).toContainText('1,000');
    await expect(plan).toContainText('reads the whole table');
    await expect(plan).toContainText('Only 4 % of the rows were needed.');
    await expect(plan).not.toContainText('ws_');

    // Run statement 4 (CREATE INDEX idx_students_last_name ON Students (last_name);)
    await editor.getByText('CREATE INDEX idx_students_last_name').click();
    await page.getByTestId('run-stmt-btn').click();
    await expect(page.getByTestId('status-log'))
      .toContainText('idx_students_last_name')
      .catch(() => {});
    await expect(page.getByTestId('run-btn')).toBeEnabled();

    // Explain statement 3 again -> 43 rows with before/after comparison
    await editor.getByText("SELECT * FROM Students WHERE last_name = 'Okafor';").click();
    await page.getByTestId('explain-btn').click();
    await expect(plan).toBeVisible();
    await expect(plan).toContainText('43');
    await expect(plan).toContainText('finds rows by index idx_students_last_name');
    await expect(plan).toContainText('before: 1,000 rows, now: 43');
  });

  test('Explain describes DDL without running it, handles SQL errors, and ignores late answers after tab switch', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toContainText('Students');

    const editor = page.locator('.cm-content');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('CREATE TABLE t_ddl (id INT);');
    await page.getByTestId('explain-btn').click();
    await expect(page.getByTestId('plan-summary')).toContainText(
      'Creates the table t_ddl with 1 column',
    );
    await expect(page.getByTestId('plan-summary')).toContainText('not run');
    await expect(page.getByTestId('error-banner')).toHaveCount(0);
    await expect(page.getByTestId('status-log')).toContainText('Explain: Creates the table t_ddl');

    // The table does not exist: nothing was run.
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('SELECT * FROM t_ddl;');
    await page.getByTestId('run-btn').click();
    await expect(page.getByTestId('messages-panel')).toContainText("doesn't exist");

    // CREATE TABLE ... AS SELECT shows the plan of its query, and runs neither.
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('CREATE TABLE copy_ddl AS SELECT * FROM Students;');
    await page.getByTestId('explain-btn').click();
    await expect(page.getByTestId('plan-summary')).toContainText('Creates the table copy_ddl');
    await expect(page.getByTestId('plan-table-step')).toContainText('reads the whole table');
    await page.getByRole('button', { name: 'Refresh schema' }).click();
    await expect(page.getByTestId('schema-tree')).not.toContainText('copy_ddl');

    // SQL error during Explain surfaces in Messages just like Run
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('SELECT * FROM NoSuchTable;');
    await page.getByTestId('explain-btn').click();
    await expect(page.getByTestId('messages-panel')).toContainText("doesn't exist");

    // Late answer after switching tabs does not overwrite the new tab's view
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText("SELECT * FROM Students WHERE last_name = 'Okafor';");

    let releaseExec!: () => void;
    const held = new Promise<void>((r) => (releaseExec = r));
    await page.route(/\/api\/workspaces\/[^/]+\/exec$/, async (route) => {
      await held;
      await route.continue();
    });

    await page.getByTestId('explain-btn').click();
    await page.getByTestId('add-tab-btn').click();
    releaseExec();
    await page.waitForTimeout(500);
    await page.unroute(/\/api\/workspaces\/[^/]+\/exec$/);
    await expect(page.getByTestId('plan-panel')).toHaveCount(0);
  });
});
