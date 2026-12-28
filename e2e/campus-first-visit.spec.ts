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

test.describe('WP3 Campus dataset and first-minute experience', () => {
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

  test('first visit opens directly on Campus with tour.sql and one click returns 20 course averages', async ({
    page,
  }) => {
    const createBodies: string[] = [];
    let resetCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/workspaces')) {
        createBodies.push(req.postData() ?? '');
      }
      if (req.method() === 'POST' && req.url().endsWith('/reset')) {
        resetCount += 1;
      }
    });

    await page.goto('/');
    await expect(page.getByTestId('dataset-select')).toHaveValue('sample-campus');
    await expect(page.getByTestId('schema-tree')).toContainText('Enrolments');
    await expect(page.getByTestId('tab-bar')).toContainText('tour.sql');
    await expect(page.getByTestId('welcome-empty-state')).toBeVisible();
    await expect(page.getByTestId('welcome-run-first-btn')).toBeVisible();

    // Workspace must have been created directly with sample-campus (no empty + reset)
    expect(createBodies).toHaveLength(1);
    expect(JSON.parse(createBodies[0]!)).toEqual({ dataset: 'sample-campus' });
    expect(resetCount).toBe(0);

    // One click runs the first query and returns 20 rows of course averages
    await page.getByTestId('welcome-run-first-btn').click();
    await expect(page.getByTestId('row-count-summary')).toContainText('20');
    await expect(page.getByTestId('result-grid')).toContainText('Bioinformatics');
  });

  test('two windows opened at once on first visit share one Campus workspace', async ({
    context,
  }) => {
    const [p1, p2] = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all([p1.goto('/'), p2.goto('/')]);
    await expect(p1.getByTestId('schema-tree')).toContainText('Enrolments');
    await expect(p2.getByTestId('schema-tree')).toContainText('Enrolments');

    // Wait briefly for window sync to converge
    await expect
      .poll(async () => {
        const id1 = await p1.evaluate(
          () => JSON.parse(localStorage.getItem('sql-scratchpad:v1') || '{}').wsId,
        );
        const id2 = await p2.evaluate(
          () => JSON.parse(localStorage.getItem('sql-scratchpad:v1') || '{}').wsId,
        );
        return Boolean(id1) && id1 === id2;
      })
      .toBe(true);
    await p2.close();
  });
});
