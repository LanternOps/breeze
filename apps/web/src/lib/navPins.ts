/**
 * Pinned menu pages: the user's own short list between the daily pages and the
 * areas of the sidebar. Saved on the account (`users.preferences.navPins`), so
 * it follows the user to every browser. An entry is the `href` of a nav item.
 */
export const DEFAULT_NAV_PINS: readonly string[] = ['/scripts', '/remote', '/patches'];

declare module '../stores/auth' {
  interface UserPreferences {
    /** Pinned sidebar pages, by nav href. Absent = the defaults. */
    navPins?: string[];
  }
}

/** The list is a shortcut, not a second menu. */
export const MAX_NAV_PINS = 8;

/**
 * The pins to draw. No saved list = the defaults; a saved empty list stays
 * empty. A href that is no longer in the menu is dropped, not shown dead.
 */
export function resolveNavPins(saved: unknown, known: ReadonlySet<string>): string[] {
  const list: readonly unknown[] = Array.isArray(saved) ? saved : DEFAULT_NAV_PINS;
  const pins = new Set<string>();
  for (const href of list) {
    if (typeof href === 'string' && known.has(href)) pins.add(href);
  }
  return [...pins].slice(0, MAX_NAV_PINS);
}

export function toggleNavPin(pins: readonly string[], href: string): string[] {
  if (pins.includes(href)) return pins.filter((p) => p !== href);
  return pins.length >= MAX_NAV_PINS ? [...pins] : [...pins, href];
}
