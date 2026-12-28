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

// Mobile layout (< 768 px). These tests drive a 390x844 viewport. Desktop behaviour is
// asserted separately at the end (mobile-only controls must stay hidden >= 768 px).

async function loadSample(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/');
  await page.getByTestId('welcome-sample-btn').click();
  // The dataset list changes at once. Run and Format stay off until the reset is done.
  await expect(page.getByTestId('status-log')).toContainText(
    'Database reset to dataset "sample-library"',
    { timeout: 15000 },
  );
  await expect(page.getByTestId('dataset-select')).toHaveValue('sample-library');
  await expect(page.getByTestId('run-btn')).toBeEnabled();
}

test.describe('mobile layout (390 px)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  const trackedWsIds = new Set<string>();

  test.beforeEach(({ page }) => {
    trackedWsIds.clear();
    page.on('response', async (res) => {
      if (res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/workspaces') {
        if (res.status() === 201) {
          try {
            const body = (await res.json()) as { wsId?: string };
            if (body.wsId) trackedWsIds.add(body.wsId);
          } catch {
            // ignore
          }
        }
      }
    });
  });

  test.afterEach(async ({ page, request }) => {
    const stored = await page
      .evaluate(() => {
        try {
          const raw = window.localStorage.getItem('sql-scratchpad:v1');
          return raw ? ((JSON.parse(raw) as { wsId?: string | null }).wsId ?? null) : null;
        } catch {
          return null;
        }
      })
      .catch(() => null);
    if (stored) trackedWsIds.add(stored);
    for (const id of [...trackedWsIds]) {
      trackedWsIds.delete(id);
      await deleteWorkspace(page, request, id);
    }
  });

  test('shows one toolbar row with the schema and overflow buttons; secondary buttons are hidden', async ({
    page,
  }) => {
    await loadSample(page);
    await expect(page.getByTestId('mobile-schema-btn')).toBeVisible();
    await expect(page.getByTestId('mobile-more-btn')).toBeVisible();
    // Secondary desktop buttons are not shown inline on mobile.
    await expect(page.getByTestId('reset-btn')).toBeHidden();
    await expect(page.getByTestId('format-btn')).toBeHidden();
    await expect(page.getByTestId('settings-btn')).toBeHidden();
    await expect(page.getByTestId('about-btn')).toBeHidden();
    // Run / Stmt / Stop stay inline.
    await expect(page.getByTestId('run-btn')).toBeVisible();
    await expect(page.getByTestId('run-stmt-btn')).toBeVisible();
  });

  test('has no horizontal page scroll at 390 px', async ({ page }) => {
    await loadSample(page);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  });

  test('every toolbar control is on screen and every menu item is visible (not clipped)', async ({
    page,
  }) => {
    await loadSample(page);
    // Playwright scrolls hidden elements into view before clicking, so check geometry and
    // hit-testing directly: a user must see the controls without swiping the toolbar.
    for (const id of [
      'dataset-select',
      'run-btn',
      'run-stmt-btn',
      'stop-btn',
      'mobile-schema-btn',
      'mobile-more-btn',
    ]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box, id).not.toBeNull();
      expect(box!.x, id).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width, id).toBeLessThanOrEqual(390);
    }
    await page.getByTestId('mobile-more-btn').click();
    const hidden = await page.getByTestId('mobile-menu').evaluate((menu) =>
      [...menu.querySelectorAll('[role="menuitem"]')]
        .filter((item) => {
          const r = item.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return !(hit && (hit === item || item.contains(hit)));
        })
        .map((item) => item.textContent?.trim()),
    );
    expect(hidden).toEqual([]);
  });

  test('overflow menu opens as a role=menu with arrow-key navigation, Esc closes and returns focus', async ({
    page,
  }) => {
    await loadSample(page);
    const more = page.getByTestId('mobile-more-btn');
    await more.click();
    const menu = page.getByTestId('mobile-menu');
    await expect(menu).toBeVisible();
    await expect(menu).toHaveAttribute('role', 'menu');
    // First item is focused on open; ArrowDown moves to the next.
    await page.keyboard.press('ArrowDown');
    const afterDown = await page.evaluate(() => document.activeElement?.getAttribute('role'));
    expect(afterDown).toBe('menuitem');
    // Esc closes and focus returns to the trigger.
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();
  });

  test('overflow menu works with the keyboard while a query runs', async ({ page }) => {
    await loadSample(page);
    let answer = (): void => {};
    const held = new Promise<void>((done) => (answer = done));
    await page.route('**/exec', async (route) => {
      await held;
      await route.continue();
    });
    await page.locator('.cm-content').fill('SELECT 1;');
    await page.getByTestId('run-btn').click();
    const more = page.getByTestId('mobile-more-btn');
    await more.click();
    const menu = page.getByTestId('mobile-menu');
    // Format is the first item and is off during a query: the focus goes to the first item that is on.
    await expect(menu.getByRole('menuitem').first()).toBeDisabled();
    const focused = menu.locator('[role="menuitem"]:focus');
    await expect(focused).toHaveCount(1);
    const first = await focused.textContent();
    await page.keyboard.press('ArrowDown');
    await expect(focused).toHaveCount(1);
    expect(await focused.textContent()).not.toBe(first);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();
    answer();
  });

  test('schema drawer opens, traps focus, Esc and backdrop close it, and picking a table closes it', async ({
    page,
  }) => {
    await loadSample(page);
    const schemaBtn = page.getByTestId('mobile-schema-btn');
    await schemaBtn.click();
    const drawer = page.getByTestId('mobile-schema-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute('aria-modal', 'true');
    await expect(drawer.getByText('Books').first()).toBeVisible();

    // Esc closes and returns focus to the Schema button.
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(schemaBtn).toBeFocused();

    // Backdrop closes it. The drawer covers the left 85vw, so click the exposed strip on the right.
    await schemaBtn.click();
    await expect(drawer).toBeVisible();
    await page.getByTestId('mobile-schema-backdrop').click({ position: { x: 380, y: 400 } });
    await expect(drawer).toBeHidden();

    // Picking a table (double-click previews it) closes the drawer.
    await schemaBtn.click();
    await expect(drawer).toBeVisible();
    await drawer.getByText('Books').first().dblclick();
    await expect(drawer).toBeHidden();
  });

  test('status log collapses to a one-line toggle and expands on demand', async ({ page }) => {
    await loadSample(page);
    const toggle = page.getByTestId('status-bar');
    await expect(toggle).toBeVisible();
    await expect(page.getByTestId('mobile-show-log')).toHaveText('Log');
    await expect(page.getByTestId('status-log')).toBeHidden();
    await toggle.click();
    await expect(page.getByTestId('mobile-show-log')).toHaveText('Hide log');
    await expect(page.getByTestId('status-log')).toBeVisible();
  });

  test('Run executes a query and shows rows on mobile', async ({ page }) => {
    await loadSample(page);
    const editor = page.locator('[data-testid="sql-editor"] .cm-content');
    await editor.click();
    await page.keyboard.type('SELECT * FROM Books;');
    await page.getByTestId('run-btn').click();
    await expect(page.getByTestId('row-count-summary')).toContainText('12 rows');
  });
});

test.describe('desktop is unaffected by the mobile layer (>= 768 px)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('mobile-only controls stay hidden and the schema tree is in the split view', async ({
    page,
  }) => {
    await page.goto('/');
    const sampleBtn = page.getByTestId('welcome-sample-btn');
    if (await sampleBtn.isVisible().catch(() => false)) {
      await sampleBtn.click();
    }
    await expect(page.getByTestId('schema-tree')).toContainText('Books', { timeout: 15000 });
    await expect(page.getByTestId('mobile-schema-btn')).toBeHidden();
    await expect(page.getByTestId('mobile-more-btn')).toBeHidden();
    // Desktop toolbar shows File menu and About inline.
    await expect(page.getByTestId('file-menu-btn')).toBeVisible();
    await expect(page.getByTestId('about-btn')).toBeVisible();

    const wsId = await page.evaluate(() => {
      try {
        const raw = window.localStorage.getItem('sql-scratchpad:v1');
        return raw ? ((JSON.parse(raw) as { wsId?: string | null }).wsId ?? null) : null;
      } catch {
        return null;
      }
    });
    if (wsId) await page.request.delete(`/api/workspaces/${wsId}`).catch(() => {});
  });
});
