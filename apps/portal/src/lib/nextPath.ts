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

/**
 * The place in one address. The login redirect is made on the server, which
 * never sees `#…`; the browser keeps it on the sign-in page, beside `next`. A
 * `#` inside `next` itself wins.
 */
function parsePlace({ search, hash }: Pick<URL, 'search' | 'hash'>) {
  const raw = new URLSearchParams(search).get('next');
  const path = safeNextPath(raw);
  if (!raw || !path) return null;
  const fragment = path.includes('#') ? '' : safeFragment(hash);
  return {
    destination: `${path}${fragment}`,
    // `raw`, not `path`: safeNextPath decodes, and every further page would decode once more.
    suffix: `?next=${encodeURIComponent(raw)}${fragment}`
  };
}

function readPlace({ remembered = false }: PlaceOptions) {
  if (typeof window === 'undefined') return null;
  const place = parsePlace(window.location);
  if (place || !remembered) return place;
  try {
    const stored = sessionStorage.getItem(PLACE_KEY);
    return stored ? parsePlace(new URL(stored, window.location.origin)) : null;
  } catch {
    return null; // Storage blocked or not an address: the default page.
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

/** Keep this page's place (or none) for the page an emailed link opens in this tab. */
export function rememberPlace(): void {
  try {
    const suffix = readPlaceSuffix();
    if (suffix) sessionStorage.setItem(PLACE_KEY, suffix);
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
