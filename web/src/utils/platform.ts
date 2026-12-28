/** Detects macOS so keyboard hints can show ⌘ instead of Ctrl. */
export function isMacPlatform(
  nav: { platform?: string; userAgent?: string } | undefined = typeof navigator !== 'undefined'
    ? navigator
    : undefined,
): boolean {
  if (!nav) return false;
  const source = `${nav.platform ?? ''} ${nav.userAgent ?? ''}`;
  return /mac|iphone|ipad|ipod/i.test(source);
}

/** Replaces Ctrl+ shortcut hints with ⌘+ on macOS. */
export function adaptShortcuts(text: string, mac = isMacPlatform()): string {
  return mac ? text.replace(/\bCtrl\+/g, '⌘+') : text;
}
