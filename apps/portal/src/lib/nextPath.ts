/**
 * Validation for the `?next=` deep-link destination.
 *
 * Emailed portal links (an invoice, a proposal) land on the login wall when the
 * session has expired. Before this, the wall redirected to a bare `/login` and
 * the form always navigated to a fixed landing page, so the thing the customer
 * clicked was simply lost — the single most common way into the portal was also
 * the one the portal discarded.
 *
 * `next` arrives from the query string, so it is attacker-controllable and is a
 * classic open-redirect sink: `?next=https://evil.test` or `?next=//evil.test`
 * must never leave the origin. Only app-internal absolute paths pass, and only
 * for routes the portal actually owns.
 *
 * The rest of this file carries that place from one sign-in page to the next
 * ("Forgot your password?", "Request access" and back).
 */

import { useCallback, useEffect, useState } from 'react';
import { PORTAL_ACCOUNT_DISABLED_PAGE } from './accountStatus';
import { withBase } from './basePath';
import { isProtectedPath } from './protectedPaths';

/** Control characters can smuggle a scheme past naive prefix checks. */
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/;

/**
 * Narrow a raw `next` value to a safe in-app path, or null when it is missing,
 * malformed, or points anywhere but a known portal route. Callers fall back to
 * the default landing page on null.
 *
 * NB: the returned path is app-relative (no base prefix). Pass it through
 * `withBase()` before navigating.
 */
export function safeNextPath(raw: string | null | undefined): string | null {
  if (!raw) return null;

  let value = raw.trim();
  if (!value) return null;

  // A browser may hand back a percent-encoded value; decode once so the checks
  // below see the real shape. A malformed escape sequence is simply rejected.
  try {
    value = decodeURIComponent(value);
  } catch {
    return null;
  }

  // Must be a plain absolute path. This rejects "https://evil.test",
  // "//evil.test" (protocol-relative), "javascript:..." and the backslash
  // variants some browsers normalise to "//".
  if (!value.startsWith('/')) return null;
  if (value.startsWith('//')) return null;
  if (value.includes('\\')) return null;
  if (CONTROL_OR_SPACE.test(value)) return null;

  const pathOnly = value.split(/[?#]/)[0];
  if (pathOnly.includes('..')) return null;

  // The pages behind the login wall are exactly the places to come back to,
  // except the one that tells a person their access is off.
  const disabledPage =
    pathOnly === PORTAL_ACCOUNT_DISABLED_PAGE || pathOnly.startsWith(`${PORTAL_ACCOUNT_DISABLED_PAGE}/`);
  return isProtectedPath(pathOnly) && !disabledPage ? value : null;
}

/** Where a place waits while the person is in their mail program. One browser tab only. */
const PLACE_KEY = 'portal-sign-in-place';
/** A tab can stay open for days, and the next person in it is going somewhere else. */
const PLACE_MAX_AGE_MS = 60 * 60 * 1000;

interface PlaceOptions {
  /** Fall back to the place kept by `rememberPlace` when the address has none. */
  remembered?: boolean;
}

/**
 * The part after `#` as the browser holds it, or '' when it holds characters
 * `safeNextPath` refuses. It is only ever appended behind a checked path, so it
 * can never change which page is opened.
 */
function safeFragment(hash: string): string {
  if (hash.length < 2) return '';
  try {
    const decoded = decodeURIComponent(hash);
    return decoded.includes('\\') || CONTROL_OR_SPACE.test(decoded) ? '' : hash;
  } catch {
    return '';
  }
}

interface Place {
  /** What to open after signing in. */
  destination: string;
  /** The same, still encoded, for keeping: `parsePlace` decodes it exactly once. */
  kept: string;
  /** `?next=…#…` for a link to another sign-in page. */
  suffix: string;
}

/**
 * Check a raw `next` and the `#…` beside it. The login redirect is made on the
 * server, which never sees `#…`; the browser keeps it on the sign-in page,
 * next to `next`. A `#` inside `next` itself wins.
 */
export function parsePlace(raw: string | null, hash = ''): Place | null {
  if (!raw || !safeNextPath(raw)) return null;
  const cut = raw.indexOf('#');
  const page = cut < 0 ? raw : raw.slice(0, cut);
  const path = safeNextPath(page);
  if (!path) return null;
  const fragment = path.includes('#') ? '' : safeFragment(cut < 0 ? hash : raw.slice(cut));
  return {
    destination: `${path}${fragment}`,
    kept: `${page}${fragment}`,
    suffix: `?next=${encodeURIComponent(page)}${fragment}`
  };
}

/** The place of this sign-in page, or null. */
export function readPlace({ remembered = false }: PlaceOptions = {}): Place | null {
  if (typeof window === 'undefined') return null;
  const place = parsePlace(new URLSearchParams(window.location.search).get('next'), window.location.hash);
  if (place || !remembered) return place;
  const kept = readKeptPlace();
  if (!kept) forgetPlace();
  return kept;
}

/** The place kept in this tab, or null when it is too old, has no time, or cannot be read. */
function readKeptPlace(): Place | null {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(PLACE_KEY) ?? 'null');
    if (!stored || typeof stored !== 'object') return null;
    const { place, at } = stored as { place?: unknown; at?: unknown };
    if (typeof place !== 'string' || typeof at !== 'number') return null;
    const age = Date.now() - at;
    return age >= 0 && age <= PLACE_MAX_AGE_MS ? parsePlace(place) : null;
  } catch {
    return null; // Storage blocked or not our value: the default page.
  }
}

/** The checked place to open after signing in, or null for the default page. */
export function readDestination(options: PlaceOptions = {}): string | null {
  return readPlace(options)?.destination ?? null;
}

/** `?next=…#…` to append to a link to another sign-in page, or ''. */
export function readPlaceSuffix(options: PlaceOptions = {}): string {
  return readPlace(options)?.suffix ?? '';
}

/** Keep this page's place (or none) for an hour, for the page an emailed link opens in this tab. */
export function rememberPlace(): void {
  try {
    const place = readPlace();
    if (place) sessionStorage.setItem(PLACE_KEY, JSON.stringify({ place: place.kept, at: Date.now() }));
    else sessionStorage.removeItem(PLACE_KEY);
  } catch {
    // Storage blocked: the customer lands on the default page instead.
  }
}

export function forgetPlace(): void {
  try {
    sessionStorage.removeItem(PLACE_KEY);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/**
 * Links between the sign-in pages that keep the place. Read after mount: the
 * server never sees `#…`, so reading it while rendering would make the hydrated
 * tree differ from the server HTML.
 */
export function useSignInLink({ remembered = false }: PlaceOptions = {}): (path: string) => string {
  const [suffix, setSuffix] = useState('');
  useEffect(() => setSuffix(readPlaceSuffix({ remembered })), [remembered]);
  return useCallback((path: string) => `${withBase(path)}${suffix}`, [suffix]);
}
