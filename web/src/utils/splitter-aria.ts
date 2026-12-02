// splitpanes renders focusable splitters with role="separator" but without the
// value attributes that a focusable separator needs (WCAG 4.1.2, axe
// aria-required-attr). Mirror the size of the pane before each splitter.
export function syncSplitterAria(root: ParentNode | null | undefined): void {
  if (!root) return;
  const splitters = root.querySelectorAll<HTMLElement>('.splitpanes__splitter[role="separator"]');
  for (const el of Array.from(splitters)) {
    const prev = el.previousElementSibling as HTMLElement | null;
    const horizontal = el.getAttribute('aria-orientation') === 'horizontal';
    const raw = horizontal ? prev?.style.height : prev?.style.width;
    const size = Math.max(0, Math.min(100, Math.round(Number.parseFloat(raw ?? '') || 0)));
    el.setAttribute('aria-valuenow', String(size));
    el.setAttribute('aria-valuemin', '0');
    el.setAttribute('aria-valuemax', '100');
    if (!el.hasAttribute('aria-label')) {
      el.setAttribute('aria-label', horizontal ? 'Resize panes vertically' : 'Resize sidebar');
    }
  }
}
