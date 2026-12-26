import { gzipSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';

const editor = (page: Page) => page.locator('[data-testid="sql-editor"] .cm-content');
const tabs = (page: Page) => page.getByTestId('tab-bar').getByRole('tab');
const incoming = (page: Page) => page.getByTestId('shared-query-modal');

async function run(page: Page, sql: string): Promise<void> {
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(sql);
  await page.getByTestId('run-btn').click();
  await expect(page.getByTestId('run-btn')).toBeEnabled();
}

async function openSample(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByTestId('welcome-sample-btn').click();
  await expect(page.getByTestId('schema-tree')).toContainText('Loans');
}

const shared = (data: object): string =>
  `/#q=1.${gzipSync(JSON.stringify({ v: 1, dataset: 'sample-library', title: 'theirs.sql', sql: 'SELECT 1;', ...data })).toString('base64url')}`;

async function deleteWorkspace(page: Page): Promise<void> {
  const id = await page.evaluate(
    () => (JSON.parse(localStorage.getItem('sql-scratchpad:v1') ?? '{}') as { wsId?: string }).wsId,
  );
  if (id) await page.request.delete(`/api/workspaces/${id}`);
}

test.describe('Share link', () => {
  test.afterEach(async ({ page }) => deleteWorkspace(page));

  test('a query with own tables opens in another browser and shows the same rows', async ({
    page,
    browser,
    baseURL,
  }) => {
    await openSample(page);
    await run(
      page,
      "CREATE TABLE secret_plan (step TEXT); INSERT INTO secret_plan VALUES ('漢字');",
    );
    await run(page, 'SELECT * FROM secret_plan;');
    await page.getByTestId('share-btn').click();
    await expect(page.getByTestId('share-include')).toBeChecked();
    await expect(page.getByTestId('share-link')).toHaveValue(/#q=1\.[\w-]+$/);
    const link = await page.getByTestId('share-link').inputValue();
    expect(link.length).toBeLessThanOrEqual(8000);

    const context = await browser.newContext({ baseURL });
    const other = await context.newPage();
    const sent: string[] = [];
    other.on('request', (req) => sent.push(`${req.url()} ${req.postData() ?? ''}`));
    await other.goto(link);
    await expect(incoming(other)).toBeVisible();
    await expect(other.getByTestId('shared-sql')).toHaveText('SELECT * FROM secret_plan;');
    await expect(other).toHaveURL(/^[^#]*$/);
    await other.waitForTimeout(500);
    expect(sent.length).toBeGreaterThan(3);
    const code = link.split('#q=')[1]!;
    expect(sent.filter((r) => r.includes('secret_plan') || r.includes(code))).toEqual([]);

    await other.getByRole('button', { name: 'Open', exact: true }).last().click();
    await expect(incoming(other)).toHaveCount(0);
    await expect(other.getByTestId('schema-tree')).toContainText('secret_plan');
    await expect(editor(other)).toHaveText('SELECT * FROM secret_plan;');
    expect(sent.filter((r) => r.includes('/exec'))).toEqual([]); // nothing runs by itself
    await other.getByTestId('run-btn').click();
    await expect(other.getByTestId('result-grid')).toContainText('漢字');

    await other.reload();
    await expect(other.getByTestId('schema-tree')).toContainText('secret_plan');
    await expect(incoming(other)).toHaveCount(0);
    await deleteWorkspace(other);
    await context.close();
  });

  test('without tables, the query opens next to the tabs that are there', async ({ page }) => {
    await openSample(page);
    await run(page, 'CREATE TABLE mine (id INT);');
    await page.goto(shared({ sql: 'SELECT COUNT(*) FROM Books;' }));
    await expect(incoming(page)).toContainText('1 statement.');
    await expect(page.getByTestId('shared-warning')).toHaveCount(0); // the same dataset
    await incoming(page).getByRole('button', { name: 'Open' }).click();
    await expect(tabs(page)).toHaveCount(2);
    await expect(page.getByTestId('schema-tree')).toContainText('mine');
  });

  test('warns before it replaces own work, and offers the export', async ({ page }) => {
    await openSample(page);
    await run(page, 'CREATE TABLE mine (id INT);');
    await page.goto(shared({ dataset: 'empty' }));
    await expect(page.getByTestId('shared-warning')).toContainText(
      'Your changes in it will be lost',
    );
    await page.evaluate(() => {
      delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    });
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export it first' }).click();
    expect((await download).suggestedFilename()).toMatch(/^sample-library-.*\.sql$/);

    await page.getByRole('button', { name: 'Not now' }).click();
    await expect(incoming(page)).toHaveCount(0);
    await expect(page.getByTestId('schema-tree')).toContainText('mine');

    await page.goto(shared({ dataset: 'empty' }));
    await incoming(page).getByRole('button', { name: 'Open' }).click();
    await expect(page.getByTestId('schema-tree')).toContainText('Tables (0)');
    await expect(page.getByTestId('dataset-select')).toHaveValue('empty');
  });

  for (const [name, hash, message] of [
    ['damaged', '/#q=1.AAAA', 'damaged or incomplete'],
    ['of another version', '/#q=9.AAAA', 'another version'],
    ['with an unknown dataset', shared({ dataset: 'nope' }), 'does not have'],
    ['with extra fields', shared({ run: true }), 'damaged or incomplete'],
    [
      'that unpacks to 100 MB',
      `/#q=1.${gzipSync(Buffer.alloc(100 * 1024 * 1024)).toString('base64url')}`,
      'more than 1 MB',
    ],
  ] as const) {
    test(`a link ${name} gives one message and a working app`, async ({ page }) => {
      await page.goto(hash);
      await expect(page.getByTestId('error-banner')).toContainText(message);
      await expect(incoming(page)).toHaveCount(0);
      await expect(page).toHaveURL(/^[^#]*$/);
      await page.getByTestId('welcome-sample-btn').click();
      await expect(page.getByTestId('schema-tree')).toContainText('Loans');
    });
  }

  test('markup in a link stays text', async ({ page }) => {
    const evil = '<img src=x onerror="document.title=\'owned\'">';
    await page.goto(shared({ title: evil, sql: `SELECT '${evil}';\u202E`, setup: `-- ${evil}` }));
    await expect(incoming(page)).toContainText(evil);
    await expect(page.getByTestId('shared-sql')).toContainText('⟨U+202E⟩');
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    await incoming(page).getByRole('button', { name: 'Open' }).click();
    await expect(tabs(page).last()).toContainText(evil);
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    await expect(page).toHaveTitle(/SQL Scratchpad/);
  });

  test('a database that is too large for a link can go without it', async ({ page }) => {
    await openSample(page);
    await run(
      page,
      'CREATE TABLE big (v CHAR(32)); INSERT INTO big SELECT MD5(seq) FROM seq_1_to_900;',
    );
    await page.getByTestId('share-btn').click();
    await expect(page.getByTestId('share-too-long')).toContainText('8,000 characters');
    await page.getByRole('button', { name: 'Share the query alone' }).click();
    await expect(page.getByTestId('share-link')).toHaveValue(/#q=1\.[\w-]+$/);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByTestId('share-copy').click();
    await expect(page.getByTestId('share-modal')).toContainText('Link copied.');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('share-modal')).toHaveCount(0);
    await expect(page.getByTestId('share-btn')).toBeFocused();
    await page.getByTestId('add-tab-btn').click();
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+V');
    await expect(editor(page)).toContainText(/#q=1\.[\w-]+/);
  });

  test('Escape cannot hide the dialog while the tables load', async ({ page }) => {
    await page.goto(shared({ setup: 'CREATE TABLE theirs (id INT);' }));
    await expect(incoming(page)).toBeVisible();
    let answer = (): void => {};
    const pressed = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/import', async (route) => {
      await pressed;
      await route.abort();
    });
    await incoming(page).getByRole('button', { name: 'Open', exact: true }).click();
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('Escape');
    answer();
    await expect(incoming(page).getByRole('alert')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(incoming(page)).toHaveCount(0);
  });

  test('work done in a compound statement counts as own work', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('welcome-empty-btn').click();
    await run(
      page,
      'DELIMITER //\nBEGIN NOT ATOMIC CREATE TABLE mine (id INT); INSERT INTO mine VALUES (1); END//',
    );
    await expect(page.getByTestId('schema-tree')).toContainText('mine');
    await page.goto(shared({ setup: 'CREATE TABLE theirs (id INT);' }));
    await expect(page.getByTestId('shared-warning')).toContainText('will be lost');
  });

  test('a link cannot freeze the page', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('status-log')).toContainText('Workspace ready');
    for (const text of ['\u202e'.repeat(300_000), 'א a'.repeat(200_000), '/*'.repeat(400_000)]) {
      await page.evaluate((hash) => (location.hash = hash), shared({ sql: text }).slice(1));
      await expect(incoming(page)).toBeVisible();
      await incoming(page).getByRole('button', { name: 'Not now' }).click();
      await expect(incoming(page)).toHaveCount(0);
    }
  });

  test('a link is not lost when the page part for sharing cannot be loaded', async ({ page }) => {
    const chunk = /\/assets\/share-.*\.js$/;
    const requests: string[] = [];
    page.on('request', (req) => requests.push(req.url()));
    await page.goto('/');
    await expect(page.getByTestId('status-log')).toContainText('Workspace ready');
    expect(requests.filter((url) => chunk.test(url))).toEqual([]);

    await page.route(chunk, (route) => route.abort());
    await page.goto(shared({ dataset: 'empty' }));
    await page.reload();
    await expect(page.getByTestId('error-banner')).toContainText('Reload the page and try again');
    await page.unroute(chunk);
    await page.reload();
    await expect(incoming(page)).toBeVisible();
  });

  test('a carriage return in a link hides nothing, and the editor keeps working', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('status-log')).toContainText('Workspace ready');
    const sql = `SELECT 1; -- list${'\r'.repeat(3)}DROP TABLE Loans;`;
    await page.goto(shared({ dataset: 'sample-library', sql }));
    await expect(incoming(page)).toContainText('2 statements.');
    await incoming(page).getByRole('button', { name: 'Open' }).click();
    await expect(editor(page).locator('.cm-line')).toHaveCount(4);

    // With everything selected, a change of tabs used to break the editor for all tabs.
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+A');
    await tabs(page).first().click();
    await tabs(page).last().click();
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText('SELECT 42;');
    await tabs(page).first().click();
    await tabs(page).last().click();
    await expect(editor(page)).toHaveText('SELECT 42;');
    await page.reload();
    await expect(editor(page)).toHaveText('SELECT 42;');
  });

  test('work of a run that was cut off by a reload counts as own work', async ({ page }) => {
    await openSample(page);
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText('CREATE TABLE mine (id INT); SELECT SLEEP(3);');
    await page.getByTestId('run-btn').click();
    await page.waitForTimeout(500);
    await page.goto(shared({ dataset: 'empty' }));
    await page.reload();
    await expect(page.getByTestId('shared-warning')).toContainText('will be lost');
  });

  test('a second link waits for the first, and cannot take over a click', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('status-log')).toContainText('Workspace ready');
    const open = incoming(page).getByRole('button', { name: 'Open', exact: true });
    const go = (data: object) =>
      page.evaluate((hash) => (location.hash = hash), shared(data).slice(1));

    await go({ title: 'first.sql', sql: 'SELECT 1;' });
    await expect(open).toBeEnabled();
    await go({ title: 'second.sql', sql: 'SELECT 2;', setup: 'CREATE TABLE two (id INT);' });
    await expect(incoming(page)).toContainText('second.sql');
    await expect(open).toBeDisabled();
    await expect(open).toBeEnabled();

    let answer = (): void => {};
    const pressed = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/import', async (route) => {
      await pressed;
      await route.continue();
    });
    await open.click();
    await go({ title: 'third.sql', sql: 'SELECT 3;' });
    await page.waitForTimeout(300);
    await expect(incoming(page)).toContainText('second.sql');
    answer();
    await expect(incoming(page)).toContainText('third.sql');
    await expect(tabs(page).last()).toContainText('second.sql');
    await expect(page.getByTestId('schema-tree')).toContainText('two');
    await expect(page).toHaveURL(/^[^#]*$/);
  });
});
