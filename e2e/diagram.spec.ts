import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

async function deleteWorkspace(
  page: import('@playwright/test').Page,
  request: import('@playwright/test').APIRequestContext,
  wsId: string,
): Promise<void> {
  const res = await page.request.delete(`/api/workspaces/${wsId}`).catch(() => null);
  if (res?.ok()) return;
  await request.delete(`/api/workspaces/${wsId}`).catch(() => {});
}

test.describe('WP5 Schema Diagram', () => {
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

  test('loads diagram on demand, updates live after CREATE TABLE, supports keyboard and preview, and passes axe', async ({
    page,
  }) => {
    const loadedJs: string[] = [];
    page.on('response', (res) => {
      const url = res.url();
      if (url.includes('/assets/') && url.endsWith('.js')) {
        loadedJs.push(url.split('/').pop() ?? url);
      }
    });

    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toContainText('Courses');

    // Diagram chunk must not load at initial page load
    expect(loadedJs.some((f) => f.startsWith('diagram-'))).toBe(false);

    // Diagram tab must exist next to Query and History
    expect(await page.getByTestId('diagram-tab-btn').count()).toBe(1);
    await page.getByTestId('diagram-tab-btn').click();

    await expect(page.getByTestId('schema-diagram')).toBeVisible();
    await expect(page.getByTestId('diagram-svg')).toBeVisible();
    expect(loadedJs.some((f) => f.startsWith('diagram-'))).toBe(true);

    // All 5 Campus tables and screen-reader relation list present
    const svg = page.getByTestId('diagram-svg');
    for (const table of ['Departments', 'Lecturers', 'Courses', 'Students', 'Enrolments']) {
      await expect(svg).toContainText(table);
    }
    const srList = page.getByTestId('diagram-relations-list');
    await expect(srList).toContainText('Enrolments.course_id references Courses.course_id');

    // Keyboard-only highlight: focus a table box and press Enter
    const coursesNode = page.locator('[data-testid="diagram-table-Courses"]');
    await coursesNode.focus();
    await page.keyboard.press('Enter');
    await expect(coursesNode).toHaveAttribute('data-selected', 'true');
    // Unrelated table dimmed, related kept
    await expect(page.locator('[data-testid="diagram-table-Departments"]')).toHaveAttribute(
      'data-dimmed',
      'true',
    );
    // Enter again clears highlight
    await page.keyboard.press('Enter');
    await expect(coursesNode).toHaveAttribute('data-selected', 'false');

    // Accessibility check in light & dark mode (WCAG 2.1 AA, matching e2e/a11y.spec.ts)
    const axeLight = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect(axeLight.violations).toEqual([]);
    await page.getByTestId('theme-btn').click();
    const axeDark = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect(axeDark.violations).toEqual([]);
    await page.getByTestId('theme-btn').click();

    // Double-click table opens preview tab & executes SELECT
    await coursesNode.dblclick();
    await expect(page.getByTestId('result-grid')).toBeVisible();

    // Create a new table with FK -> diagram updates automatically without manual refresh
    const editor = page.locator('.cm-content');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(
      'CREATE TABLE Clubs (club_id INT PRIMARY KEY, lead_id INT, FOREIGN KEY (lead_id) REFERENCES Students(student_id));',
    );
    await page.getByTestId('run-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('Clubs');

    await page.getByTestId('diagram-tab-btn').click();
    await expect(page.getByTestId('diagram-svg')).toContainText('Clubs');
    await expect(page.getByTestId('diagram-relations-list')).toContainText(
      'Clubs.lead_id references Students.student_id',
    );
  });

  test('renders hostile HTML table name as plain text without XSS', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('schema-tree')).toContainText('Courses');

    const editor = page.locator('.cm-content');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(
      'CREATE TABLE `<img src=x onerror=alert(1)>` (id INT PRIMARY KEY);',
    );
    await page.getByTestId('run-btn').click();
    await expect(page.getByTestId('schema-tree')).toContainText('<img src=x onerror=alert(1)>');

    await page.getByTestId('diagram-tab-btn').click();
    await expect(page.getByTestId('diagram-svg')).toContainText('<img src=x');
    const injectedImgs = await page.locator('[data-testid="schema-diagram"] img').count();
    expect(injectedImgs).toBe(0);
  });
});
