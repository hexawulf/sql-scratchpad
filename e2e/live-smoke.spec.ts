import { expect, test, type Page } from '@playwright/test';

// Read-only smoke test. Safe against production:
//   SQLSCRATCHPAD_BASE_URL=https://sql-scratchpad.com pnpm test:e2e:live
// Every non-GET API call and every /api/workspaces call is aborted in the browser, so
// the page can never create a workspace, run SQL or import a file. It checks the
// security headers, the public read-only endpoints, the rendered UI and the About
// attribution. It also runs in the normal E2E suite against the local server.

const KNOWN_INJECTED_ORIGINS = ['https://static.cloudflareinsights.com'];

async function blockWrites(page: Page): Promise<string[]> {
  const blocked: string[] = [];
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET' || path.startsWith('/api/workspaces')) {
      blocked.push(
        `${req.method()} ${path.startsWith('/api/workspaces') ? '/api/workspaces…' : path}`,
      );
      await route.abort();
      return;
    }
    await route.continue();
  });
  return blocked;
}

test.describe('read-only smoke (safe against the live site)', () => {
  test('security headers on the SPA and on the API', async ({ request }) => {
    const home = await request.get('/');
    expect(home.status()).toBe(200);
    const csp = home.headers()['content-security-policy'] ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(home.headers()['x-content-type-options']).toBe('nosniff');
    expect(home.headers()['referrer-policy']).toBe('no-referrer');
    expect(home.headers()['cross-origin-opener-policy']).toBe('same-origin');

    const health = await request.get('/api/health');
    expect(health.status()).toBe(200);
    expect(health.headers()['content-security-policy']).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(health.headers()['cache-control']).toBe('no-store');
    const body = (await health.json()) as { status: string; version: string };
    expect(body.status).toBe('ok');
    expect(body.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test('public read-only endpoints', async ({ request }) => {
    const datasets = (await (await request.get('/api/datasets')).json()) as Array<{ id: string }>;
    expect(datasets.map((d) => d.id)).toEqual(expect.arrayContaining(['sample-library', 'empty']));

    const robots = await request.get('/robots.txt');
    expect(robots.headers()['content-type']).toContain('text/plain');
    expect(await robots.text()).toContain('Sitemap: https://sql-scratchpad.com/sitemap.xml');

    const sitemap = await request.get('/sitemap.xml');
    expect(sitemap.headers()['content-type']).toContain('application/xml');

    const dotfile = await request.get('/.env');
    expect(dotfile.status()).toBe(404);
  });

  test('UI renders, About shows the attribution, no workspace is created', async ({ page }) => {
    const blocked = await blockWrites(page);
    const cspErrors: string[] = [];
    const knownInjected: string[] = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (msg.type() === 'error' && /Content Security Policy/i.test(text)) {
        if (KNOWN_INJECTED_ORIGINS.some((o) => text.includes(o))) knownInjected.push(text);
        else cspErrors.push(text);
      }
    });
    const foreignRequests: string[] = [];
    page.on('request', (req) => {
      const origin = new URL(req.url()).origin;
      const base = new URL(page.url() === 'about:blank' ? req.url() : page.url()).origin;
      if (origin !== base && !KNOWN_INJECTED_ORIGINS.includes(origin)) foreignRequests.push(origin);
    });

    await page.goto('/');
    await expect(page).toHaveTitle('SQL Scratchpad');
    await expect(page.getByTestId('run-btn')).toBeVisible();
    await expect(page.locator('meta[name="description"]')).toHaveAttribute(
      'content',
      /SQL playground/,
    );

    await page.getByTestId('about-btn').click();
    const about = page.getByTestId('about-modal');
    await expect(about).toContainText('Erling Wulf Weinreich (0xWulf)');
    await expect(page.getByTestId('about-email-link')).toHaveText('dev@0xwulf.dev');
    await expect(page.getByTestId('about-version')).toContainText(/\d+\.\d+\.\d+/);

    // The page tried to create a workspace on load and the browser aborted it.
    await expect.poll(() => blocked.some((b) => b.startsWith('POST /api/workspaces'))).toBe(true);
    expect(blocked.every((b) => b.startsWith('POST ') || b.includes('/api/workspaces'))).toBe(true);
    expect(cspErrors).toEqual([]);
    expect(foreignRequests).toEqual([]);
    if (knownInjected.length > 0) {
      test.info().annotations.push({
        type: 'warning',
        description: `Edge-injected script blocked by the CSP (${knownInjected.length}x); switch it off at the CDN.`,
      });
    }
  });
});
