import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { portalCookieAttributes } from '../routes/portal/helpers';
import { CHECKOUT_RETURN_LINK_WINDOW_MS } from './checkoutReturnExchange';

/**
 * Ties a Checkout return to the browser that pressed Pay.
 *
 * A public Pay (invoice link, quote Sign & pay, quote Pay) gives the browser a
 * random value in an http-only cookie and stores its SHA-256 on the Checkout
 * session's mapping. The return page (/invoice/return) is handed the invoice's
 * public link only when the same browser presents that value; any other
 * return still settles the payment and lands on "use the link in your email".
 *
 * Both requests are fetches from portal pages to the API's
 * /api/v1/{invoices,quotes}/public/* routes, so one cookie on the API host
 * covers both.
 *
 * SameSite and Secure follow the portal session cookie (portalCookieAttributes:
 * PORTAL_COOKIE_SAME_SITE, the same connection test, PORTAL_COOKIE_FORCE_SECURE),
 * so the two cookies behave alike in every deployment the portal supports,
 * including a portal that calls the API on another site (SameSite=None).
 *
 * A Secure cookie carries the `__Host-` prefix, which only this host can set,
 * and only over HTTPS. Its value is kept per browser, not per session: a second
 * Pay in the same browser reuses it, so when Stripe hands back the page the
 * first Pay opened (same invoice, amount and hour), its stored hash still
 * matches. A cookie without the prefix (plain HTTP) can be written by anyone
 * on the connection, so its value is never reused: each Pay generates a new one.
 */
const COOKIE_BASE = 'breeze_checkout_return';
const VALUE_RE = /^[0-9a-f]{64}$/;

function cookieFor(c: Context): { name: string; secure: boolean; sameSite: 'Lax' | 'Strict' | 'None' } {
  const { secure, sameSite } = portalCookieAttributes(c);
  return { name: secure ? `__Host-${COOKIE_BASE}` : COOKIE_BASE, secure, sameSite };
}

export function hashCheckoutReturnBinding(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function presentedValue(c: Context, name: string): string | null {
  const value = getCookie(c, name);
  return value && VALUE_RE.test(value) ? value : null;
}

export interface CheckoutReturnBinding {
  /** SHA-256 of the value, to store with a new Checkout session's mapping. */
  hash: string;
  /** Sets (or refreshes) the browser's cookie on this response. */
  setCookie(): void;
}

/**
 * The browser's binding for a public Pay: its existing `__Host-` value when it
 * has one, otherwise a new one. Nothing is sent until setCookie() is called, so
 * a refused Pay answers without a cookie.
 */
export function prepareCheckoutReturnBinding(c: Context): CheckoutReturnBinding {
  const { name, secure, sameSite } = cookieFor(c);
  const value = (secure ? presentedValue(c, name) : null) ?? randomBytes(32).toString('hex');
  return {
    hash: hashCheckoutReturnBinding(value),
    setCookie: () => setCookie(c, name, value, {
      httpOnly: true,
      secure,
      sameSite,
      path: '/',
      maxAge: Math.floor(CHECKOUT_RETURN_LINK_WINDOW_MS / 1000),
    }),
  };
}

/**
 * Prepares the binding and sets the cookie at once, for a response that is
 * sent whether or not the Checkout page opens (the quote accept). Returns the
 * hash to store on the session's mapping.
 */
export function bindCheckoutReturnToBrowser(c: Context): string {
  const binding = prepareCheckoutReturnBinding(c);
  binding.setCookie();
  return binding.hash;
}

/** Did this request come from the browser whose binding hash is stored? */
export function checkoutReturnFromBoundBrowser(c: Context, storedHash: string | null): boolean {
  if (!storedHash || !VALUE_RE.test(storedHash)) return false;
  const value = presentedValue(c, cookieFor(c).name);
  if (!value) return false;
  return timingSafeEqual(Buffer.from(hashCheckoutReturnBinding(value), 'hex'), Buffer.from(storedHash, 'hex'));
}
