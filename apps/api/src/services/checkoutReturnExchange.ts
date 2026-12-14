import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { invoices, invoiceStripePayments } from '../db/schema';

/**
 * How long after a Checkout session was opened its return may still exchange
 * the session id for the invoice's public link.
 *
 * Measured from the session's creation, not from its last update: every
 * settlement, refund, dispute or revocation write bumps `updated_at`, and an
 * unpaid session's mapping stays `pending` until it is deleted, so neither
 * gives a bound. Two hours covers a session the public Pay button reuses (the
 * invoice-anchored Checkout bucket is one hour wide, see
 * `checkoutSessionExpiry`) plus the time a customer spends on Stripe's page.
 * A later return still settles; it just lands on "use the link in your email".
 */
export const CHECKOUT_RETURN_LINK_WINDOW_MS = 2 * 60 * 60 * 1000;

export interface CheckoutReturnSession {
  invoiceId: string;
  status: string;
  createdAt: Date;
  revocationState: string;
  providerExpiresAt: Date | null;
  /** SHA-256 of the return cookie of the browser that opened it; null when none was bound. */
  checkoutReturnBindingHash: string | null;
}

export type CheckoutReturnInvoice = typeof invoices.$inferSelect;

// `created_at` is a timestamp without time zone filled by the column default
// now(), so it holds the database session time zone's wall clock. Read raw, it
// would be taken as UTC and be off by the zone's offset on a non-UTC database;
// this reads it as the instant it records, to compare with the timestamptz
// `public_link_reset_at` and the clock.
//
// A wall-clock time inside the hour a fall-back repeats names two instants,
// and `ts AT TIME ZONE tz` picks the later one. Reading the time an hour
// earlier and adding the hour back gives the earlier one there, and (for a
// one-hour shift) the same instant everywhere else; after a spring-forward gap
// it gives a later one, which LEAST drops. The earlier instant fails closed:
// the session counts as older, so the window and the "reset since it was
// opened" check are stricter.
const sessionCreatedAt = sql<Date>`(extract(epoch from LEAST(
  ${invoiceStripePayments.createdAt} AT TIME ZONE current_setting('TimeZone'),
  ((${invoiceStripePayments.createdAt} - interval '1 hour') AT TIME ZONE current_setting('TimeZone')) + interval '1 hour'
)) * 1000)`
  .mapWith((value: unknown) => new Date(Number(value)));

function selectSession(sessionId: string) {
  return db.select({
    invoiceId: invoiceStripePayments.invoiceId,
    status: invoiceStripePayments.status,
    createdAt: sessionCreatedAt,
    revocationState: invoiceStripePayments.revocationState,
    providerExpiresAt: invoiceStripePayments.providerExpiresAt,
    checkoutReturnBindingHash: invoiceStripePayments.checkoutReturnBindingHash,
  }).from(invoiceStripePayments)
    .where(and(
      eq(invoiceStripePayments.stripeObjectId, sessionId),
      eq(invoiceStripePayments.stripeObjectType, 'checkout_session'),
    )).limit(1);
}

/**
 * The Checkout mapping for a session id and the invoice it was opened for, or
 * null when we did not create that session. Run it inside a system context:
 * the caller holds no token, so the mapping row is the only authority.
 *
 * `lockInvoice` takes the invoice row FOR UPDATE and then re-reads the
 * mapping, for the caller about to issue the link in the same transaction. A
 * link reset and a session revocation both lock that row first, so either one
 * has committed and is visible here, or it waits until the link is issued.
 * Without the lock, a reset committing between this read and the mint could
 * hand the caller the link the reset just issued.
 */
export async function loadCheckoutReturn(
  sessionId: string,
  opts: { lockInvoice?: boolean } = {},
): Promise<{ mapping: CheckoutReturnSession; inv: CheckoutReturnInvoice } | null> {
  const [mapping] = await selectSession(sessionId);
  if (!mapping) return null;
  const invoiceQuery = db.select().from(invoices).where(eq(invoices.id, mapping.invoiceId)).limit(1);
  const [inv] = opts.lockInvoice ? await invoiceQuery.for('update') : await invoiceQuery;
  if (!inv) return null;
  if (!opts.lockInvoice) return { mapping, inv };
  const [locked] = await selectSession(sessionId);
  if (!locked || locked.invoiceId !== inv.id) return null;
  return { mapping: locked, inv };
}

/**
 * May this Checkout return be handed the invoice's public link?
 *
 * Only when all hold:
 * - the session is still `active`: any revocation state (requested, revoked,
 *   blocked, charged after revocation, or a legacy unbounded row) means
 *   someone set out to end it, usually a link reset or a void;
 * - it was opened within CHECKOUT_RETURN_LINK_WINDOW_MS;
 * - Stripe's own expiry for it has not passed;
 * - the invoice link has not been reset since the session was opened, so a
 *   session never yields a link issued after it (this also covers a paid
 *   session, which a reset does not revoke).
 */
export function checkoutReturnMayRevealLink(
  mapping: Pick<CheckoutReturnSession, 'createdAt' | 'revocationState' | 'providerExpiresAt'>,
  inv: { publicLinkResetAt: Date | null },
  now: number = Date.now(),
): boolean {
  if (mapping.revocationState !== 'active') return false;
  const createdAt = mapping.createdAt instanceof Date ? mapping.createdAt.getTime() : Number.NaN;
  if (!Number.isFinite(createdAt) || now - createdAt > CHECKOUT_RETURN_LINK_WINDOW_MS) return false;
  if (mapping.providerExpiresAt != null && mapping.providerExpiresAt.getTime() <= now) return false;
  if (inv.publicLinkResetAt != null && inv.publicLinkResetAt.getTime() >= createdAt) return false;
  return true;
}
