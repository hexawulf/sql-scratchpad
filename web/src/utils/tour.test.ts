import { describe, expect, it } from 'vitest';
import { adaptShortcuts, isMacPlatform } from './platform';
import { buildTourTab } from './tour';
import { extractStatementAtCursor } from './sql-statement';

describe('WP3 platform shortcuts and first-visit tour', () => {
  it('detects macOS and adapts Ctrl+ hints to ⌘+', () => {
    expect(isMacPlatform({ platform: 'MacIntel', userAgent: '' })).toBe(true);
    expect(isMacPlatform({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 X11' })).toBe(false);
    expect(adaptShortcuts('Press Ctrl+Enter or Ctrl+Shift+F', true)).toBe(
      'Press ⌘+Enter or ⌘+Shift+F',
    );
    expect(adaptShortcuts('Press Ctrl+Enter or Ctrl+Shift+F', false)).toBe(
      'Press Ctrl+Enter or Ctrl+Shift+F',
    );
  });

  it('builds Campus tour with cursor inside statement 1 and Mac hints when on Mac', () => {
    const linuxTour = buildTourTab('sample-campus', false)!;
    expect(linuxTour.title).toBe('tour.sql');
    expect(linuxTour.sql).toContain('Ctrl+Enter');
    expect(linuxTour.sql).not.toContain('⌘+Enter');
    const stmt = extractStatementAtCursor(linuxTour.sql, linuxTour.cursor);
    expect(stmt?.sql).toContain('ROUND(AVG(e.score), 1) AS average');

    const macTour = buildTourTab('sample-campus', true)!;
    expect(macTour.sql).toContain('⌘+Enter');
    expect(macTour.sql).not.toContain('Ctrl+Enter');
  });

  it('provides a Library fallback tour and returns null for empty', () => {
    const lib = buildTourTab('sample-library', false)!;
    expect(lib.title).toBe('tour.sql');
    expect(lib.sql).toContain('FROM Books');
    expect(buildTourTab('empty', false)).toBeNull();
  });
});
