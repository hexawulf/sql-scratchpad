import { expect, test } from '@playwright/test';

// Since 0.5.0 a DELETE needs the workspace's ownership cookie. Workspaces created by the app
// have it in the browser jar (page.request); ones created with the request fixture have it in
// that fixture's own jar. Try the browser jar first, then the fixture.
async function deleteWorkspace(
  page: import('@playwright/test').Page,
  request: import('@playwright/test').APIRequestContext,
  wsId: string,
): Promise<void> {
  const res = await page.request.delete(`/api/workspaces/${wsId}`).catch(() => null);
  if (res?.ok()) return;
  await request.delete(`/api/workspaces/${wsId}`).catch(() => {});
}

// The SQL formatter is only needed when the user clicks Format (or Ctrl+Shift+F),
// so it ships as its own chunk and is fetched on first use.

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

test('Format loads the formatter chunk on first use and formats the editor text', async ({
  page,
}) => {
  const scripts: string[] = [];
  page.on('request', (req) => {
    if (req.resourceType() === 'script') scripts.push(new URL(req.url()).pathname);
  });

  await page.goto('/');
  await expect(page.getByTestId('welcome-empty-state')).toBeVisible();
  const loadedAtStart = [...scripts];

  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('select book_id,title from Books where book_id=101');

  await page.getByTestId('format-btn').click();
  await expect(editor).toContainText('SELECT');
  await expect(page.locator('.cm-line')).toHaveCount(7);
  await expect(page.locator('.cm-line').nth(0)).toHaveText('SELECT');
  await expect(page.locator('.cm-line').nth(3)).toHaveText('FROM');
  await expect(page.locator('.cm-line').nth(6)).toHaveText('  book_id = 101');

  const fetchedForFormat = scripts.filter((s) => !loadedAtStart.includes(s));
  // First load ships app index + split CodeMirror editor chunk; formatter loads on demand.
  expect(loadedAtStart).toHaveLength(2);
  expect(loadedAtStart.some((s) => s.includes('sql-format'))).toBe(false);
  expect(fetchedForFormat.some((s) => s.includes('sql-format'))).toBe(true);
});

test('Format reports a reload message when its chunk cannot be loaded', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('welcome-empty-state')).toBeVisible();
  await page.route(/\/assets\/sql-format-.*\.js$/, (route) => route.abort());
  await page.getByTestId('format-btn').click();
  await expect(page.getByTestId('error-banner')).toContainText(
    'This part could not be loaded. Reload the page and try again.',
  );
});

test('an error from before the end of the page load stays on the screen', async ({ page }) => {
  let open = (): void => {};
  const held = new Promise<void>((done) => (open = done));
  await page.route('**/api/workspaces', async (route) => {
    await held;
    await route.continue();
  });
  await page.route(/\/assets\/sql-format-.*\.js$/, (route) => route.abort());
  await page.goto('/');
  await page.getByTestId('format-btn').click();
  const banner = page.getByTestId('error-banner');
  await expect(banner).toContainText('This part could not be loaded.');
  open();
  await expect(page.getByTestId('schema-tree')).toContainText('Courses');
  await expect(banner).toContainText('This part could not be loaded.');
});
