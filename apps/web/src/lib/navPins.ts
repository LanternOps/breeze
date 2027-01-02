import { currentSiteAddress } from './siteAddress';

/**
 * Pinned menu pages: the user's own short list between the daily pages and the
 * areas of the sidebar. Saved on the account (`users.preferences.navPins`), so
 * it follows the user to every browser. An entry is the `href` of a nav item.
 *
 * The saved list may name pages this user or server does not show right now (a
 * lost permission, a module that is off, an extension still loading). Those are
 * not drawn, but they stay saved: nothing here may drop them.
 */
export const DEFAULT_NAV_PINS: readonly string[] = ['/scripts', '/remote', '/patches'];

declare module '../stores/auth' {
  interface UserPreferences {
    /** Pinned sidebar pages, by nav href. Absent = the defaults. */
    navPins?: string[];
  }
}

/** The list is a shortcut, not a second menu. Counts the pins the user can see. */
export const MAX_NAV_PINS = 8;

/** One pin or unpin. Applied to a list, never sent as one: see `useNavPins`. */
export interface NavPinEdit {
  href: string;
  pinned: boolean;
}

/**
 * The whole saved list. None saved = the defaults; a saved empty list stays empty.
 * A pin saved under a former address is read as today's.
 */
export function savedNavPins(saved: unknown): string[] {
  const list: readonly unknown[] = Array.isArray(saved) ? saved : DEFAULT_NAV_PINS;
  return [...new Set(list.filter((href): href is string => typeof href === 'string').map(currentSiteAddress))];
}

/** Adds at the end, removes in place. An edit the list already has changes nothing. */
export function applyNavPinEdits(list: readonly string[], edits: readonly NavPinEdit[]): string[] {
  return edits.reduce<string[]>((pins, { href, pinned }) => {
    if (!pinned) return pins.filter((pin) => pin !== href);
    return pins.includes(href) ? pins : [...pins, href];
  }, [...list]);
}
