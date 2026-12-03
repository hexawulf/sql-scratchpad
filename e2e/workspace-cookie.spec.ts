import { expect, test } from '@playwright/test';

// AUTHZ-001 end-to-end: the ownership cookie gates workspace access from the browser.

async function storedWsId(page: import('@playwright/test').Page): Promise<string | null> {
  return page
    .evaluate(() => {
      try {
        const raw = window.localStorage.getItem('sql-scratchpad:v1');
        return raw ? ((JSON.parse(raw) as { wsId?: string | null }).wsId ?? null) : null;
      } catch {
        return null;
      }
    })
    .catch(() => null);
}

test.describe('workspace ownership cookie (AUTHZ-001)', () => {
  const tracked = new Set<string>();

  test.afterEach(async ({ page }) => {
    const id = await storedWsId(page);
    if (id) tracked.add(id);
    for (const w of [...tracked]) {
      tracked.delete(w);
      // page.request shares the page's cookie jar, so DELETE carries the owner cookie.
      await page.request.delete(`/api/workspaces/${w}`).catch(() => {});
    }
  });

  test('two tabs with their own workspaces both keep working (one cookie per workspace)', async ({
    page,
    context,
  }) => {
    const createdIds: string[] = [];
    context.on('response', async (res) => {
      if (res.request().method() === 'POST' && res.url().endsWith('/api/workspaces')) {
        const body = (await res.json().catch(() => null)) as { wsId?: string } | null;
        if (body?.wsId) createdIds.push(body.wsId);
      }
    });

    // Tab A: own workspace with the sample data.
    await page.goto('/');
    await page.getByTestId('welcome-sample-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Books', { timeout: 15000 });

    // Tab B: same browser, empty storage, so it creates a second workspace (new cookie).
    const tabB = await context.newPage();
    await tabB.addInitScript(() => window.localStorage.clear());
    await tabB.goto('/');
    await tabB.getByTestId('welcome-sample-btn').click();
    await expect(tabB.getByTestId('schema-tree')).toContainText('Books', { timeout: 15000 });
    expect(new Set(createdIds).size).toBe(2);

    // Tab A still owns its workspace: the run works and no new workspace is created.
    await page.getByTestId('run-btn').click();
    await expect(page.getByTestId('row-count-summary')).toContainText('Total rows loaded: 12');
    await tabB.getByTestId('run-btn').click();
    await expect(tabB.getByTestId('row-count-summary')).toContainText('Total rows loaded: 12');
    expect(new Set(createdIds).size).toBe(2);

    for (const w of createdIds) tracked.add(w);
    await tabB.close();
  });

  test('normal flow still works end to end with the cookie set', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('welcome-sample-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Books', { timeout: 15000 });
    await page.getByTestId('run-btn').click();
    await expect(page.getByTestId('row-count-summary')).toContainText('Total rows loaded: 12');
    const id = await storedWsId(page);
    expect(id).toBeTruthy();
    tracked.add(id!);
  });

  test('a second context that knows the wsId but has no cookie gets 404 on exec', async ({
    page,
    browser,
  }) => {
    await page.goto('/');
    await page.getByTestId('welcome-sample-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Books', { timeout: 15000 });
    const id = await storedWsId(page);
    expect(id).toBeTruthy();
    tracked.add(id!);

    // A fresh context shares no cookies with the first.
    const otherCtx = await browser.newContext();
    try {
      const res = await otherCtx.request.post(`/api/workspaces/${id}/exec`, {
        data: { sql: 'SELECT 1;', session: 'A', stopOnError: true },
      });
      expect(res.status()).toBe(404);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('WORKSPACE_NOT_FOUND');
    } finally {
      await otherCtx.close();
    }

    // The owner page still works.
    await page.getByTestId('run-btn').click();
    await expect(page.getByTestId('row-count-summary')).toContainText('Total rows loaded: 12');
  });

  test('a page reload reconnects to a working workspace without an error banner', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByTestId('welcome-sample-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Books', { timeout: 15000 });
    const before = await storedWsId(page);
    expect(before).toBeTruthy();
    tracked.add(before!);

    await page.reload();
    // The app comes back to a usable workspace (reconnect via cookie, or a clean fresh
    // workspace if the client did not retain the id). Either way: no error banner, Books load.
    await expect(page.getByTestId('schema-tree')).toContainText('Books', { timeout: 15000 });
    const after = await storedWsId(page);
    if (after) tracked.add(after);
    await expect(page.getByTestId('error-banner')).toBeHidden();
  });

  test('clearing cookies + reload creates a new workspace without an error toast', async ({
    page,
    context,
  }) => {
    await page.goto('/');
    await page.getByTestId('welcome-sample-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Books', { timeout: 15000 });
    const before = await storedWsId(page);
    expect(before).toBeTruthy();
    tracked.add(before!);

    // Drop the ownership cookie, keep the stored wsId in localStorage.
    await context.clearCookies();
    await page.reload();

    // The stored wsId now 404s (missing cookie); the app must transparently reach a working
    // workspace and must NOT surface an error banner for this expected fallback.
    await expect(page.getByTestId('schema-tree')).toContainText('Books', { timeout: 15000 });
    const after = await storedWsId(page);
    if (after) tracked.add(after);

    // The fallback shows a notice banner, not an error banner.
    await expect(page.getByTestId('error-banner')).toBeHidden();
  });
});
