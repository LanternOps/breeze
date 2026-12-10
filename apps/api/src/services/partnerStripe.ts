import { getPartnerStripeClient } from './partnerStripeClient';
export { getPartnerStripeChargeClient, getPartnerStripeClient } from './partnerStripeClient';
import Stripe from 'stripe';
import { and, eq, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { invoiceStripePayments, stripeConnectAccounts } from '../db/schema/stripePayments';
import { orgAutopayEnrollments } from '../db/schema/autopay';
import { encryptSecret } from './secretCrypto';
import { isPgUniqueViolation } from '../utils/pgErrors';
import { stripeSessionRevocationMode } from '../config/env';
import { archiveSupersededCredential } from './stripeCredentialArchive';
import { probeAutopayCapabilities, type AutopayStripeCapability } from './autopay/stripeCapabilities';
import {
  countUnresolvedSessionsForAccount,
  DISCONNECT_PROVIDER_BUDGET_MS,
  markRevocationIntentForAccountInTx,
  rearmBlockedRevocationsForAccount,
  revokeOpenSessionsForAccount,
} from './stripeSessionRevocation';


export type PartnerStripeErrorCode =
  | 'NO_STRIPE_KEY'        // partner never configured a key / disconnected
  | 'INVALID_STRIPE_KEY'   // key rejected by Stripe (at save time, or later revoked) — PERMANENT until the key is replaced
  | 'STRIPE_KEY_UNREADABLE' // stored ciphertext can't be decrypted (corrupt / KEK rotated away) — PERMANENT
  | 'STRIPE_CONNECTION_CHANGED' // the stored connection was replaced/disconnected mid-operation —
                                 // a purely LOCAL race, nothing to do with Stripe's availability
  | 'STRIPE_ACCOUNT_CHANGE_BLOCKED' // historical payments still require the old account's event stream
  | 'STRIPE_SESSION_REVOCATION_PENDING' // open Checkout sessions on the OUTGOING key are not
                                         // provably dead yet — TRANSIENT, the sweep is finishing them
  | 'STRIPE_ACCOUNT_UNKNOWN' // Stripe answered, but not with the account: restricted key without
                             // accounts.retrieve, an untyped/unknown error. The KEY MAY BE FINE
                             // (checkout can still work) — never tell the partner to reconnect.
  | 'STRIPE_UNAVAILABLE';  // Stripe unreachable / 5xx / rate-limited — TRANSIENT, retry later

// Status is a function of the code, not an independent field — keeps the pair on
// its valid diagonal (no `('NO_STRIPE_KEY', 400)` foot-guns).
const STATUS_FOR_CODE: Record<PartnerStripeErrorCode, 400 | 409 | 500 | 503> = {
  NO_STRIPE_KEY: 409,
  INVALID_STRIPE_KEY: 400,
  STRIPE_KEY_UNREADABLE: 500,
  STRIPE_CONNECTION_CHANGED: 409,
  STRIPE_ACCOUNT_CHANGE_BLOCKED: 409,
  STRIPE_SESSION_REVOCATION_PENDING: 503,
  STRIPE_ACCOUNT_UNKNOWN: 503,
  STRIPE_UNAVAILABLE: 503,
};

/**
 * Stripe's SDK tags every error with a `type`. Only these three mean "Stripe
 * itself could not answer right now"; everything else (auth 401, permission 403,
 * invalid request, unknown) is a property of the stored key and will not fix
 * itself — a cache must never paper over those as "try again later".
 */
export function isTransientStripeError(err: unknown): boolean {
  const type = (err as { type?: string } | null)?.type;
  return type === 'StripeConnectionError' || type === 'StripeAPIError' || type === 'StripeRateLimitError';
}

/**
 * The ONLY Stripe failure that proves the stored key itself is dead: Stripe
 * refused to authenticate it (never provisioned, rotated, revoked). A
 * permission error (a restricted key that simply can't call accounts.retrieve)
 * and an untyped/unknown error say nothing about whether the key can still
 * create a checkout session, so they must NEVER drive "reconnect required" —
 * telling a partner with working checkout that payments are broken is worse
 * than an unknown currency cache.
 */
export function isStripeKeyAuthFailure(err: unknown): boolean {
  return (err as { type?: string } | null)?.type === 'StripeAuthenticationError';
}

export class PartnerStripeError extends Error {
  readonly status: 400 | 409 | 500 | 503;
  constructor(message: string, readonly code: PartnerStripeErrorCode) {
    super(message);
    this.name = 'PartnerStripeError';
    this.status = STATUS_FOR_CODE[code];
  }
}

// Discriminated so `connected: true` guarantees a non-null stripeAccountId — callers
// don't need to defensively re-check it. The disconnected arm carries only display
// leftovers (last4), never a stale account id.
export type PartnerStripeStatus =
  | { connected: false; last4: string | null }
  | {
      connected: true;
      stripeAccountId: string;
      last4: string | null;
      livemode: boolean;
      defaultCurrency: string | null;
      accountCountry: string | null;
      accountRefreshedAt: Date | null;
      financialEventLastPolledAt: Date | null;
      financialEventLastError: string | null;
    };

export const STRIPE_ACCOUNT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Age at which the daily bootstrap sweep re-checks an account it already
 * stamped. Deliberately SHORTER than both the cache TTL and the sweep's own
 * 24h cron: a row stamped by yesterday's run is a few seconds younger than
 * `now - 24h`, so an equal window skipped it and the "daily" re-check ran every
 * other day (review F5). One hour of slack absorbs cron drift and slow sweeps.
 */
export const STRIPE_ACCOUNT_BOOTSTRAP_RECHECK_MS = 23 * 60 * 60 * 1000;

/**
 * Per-partner Stripe API-key model (replaces Connect OAuth). The partner pastes
 * their OWN Stripe secret/restricted key; we validate it by retrieving the account
 * it belongs to, then store it ENCRYPTED (secretCrypto) — charges later run directly
 * on the partner's account with this key (no platform, no Connect, no Stripe-Account
 * header). One row per partner (partner-axis RLS; unique on partner_id).
 */
const ALL_AUTOPAY_PERMISSIONS: AutopayStripeCapability[] = [
  'customers_write', 'setup_intents_write', 'payment_intents_write', 'payment_methods_write', 'mandates_read',
];

async function probeAutopayPermissions(stripe: Stripe, partnerId: string): Promise<{
  missing: AutopayStripeCapability[]; confirmed: boolean;
}> {
  try { return { ...(await probeAutopayCapabilities(stripe)), confirmed: true }; }
  catch (error) {
    console.error('[partnerStripe] autopay capability probe unavailable', { partnerId, phase: 'autopay_capabilities' });
    // Fail closed for autopay without breaking existing Checkout connection flows.
    // Authentication refusal proves the key is unusable; an outage does not.
    return { missing: ALL_AUTOPAY_PERMISSIONS, confirmed: isStripeKeyAuthFailure(error) };
  }
}

/** Caller holds the connection write lock; preserve method-specific attention and all authority. */
async function setStripeEnrollmentAttention(
  partnerId: string, stripeAccountId: string,
  reason: 'stripe_account_changed' | 'key_missing_permissions' | null,
): Promise<void> {
  const stripeAttention = inArray(orgAutopayEnrollments.needsAttentionReason, ['stripe_account_changed', 'key_missing_permissions']);
  await db.update(orgAutopayEnrollments).set({ needsAttentionReason: reason }).where(and(
    eq(orgAutopayEnrollments.partnerId, partnerId),
    eq(orgAutopayEnrollments.stripeAccountId, stripeAccountId),
    reason === null ? stripeAttention : or(isNull(orgAutopayEnrollments.needsAttentionReason), stripeAttention),
  ));
}

export async function savePartnerStripeKey(input: {
  partnerId: string;
  apiKey: string;
  userId: string | null;
}): Promise<{
  stripeAccountId: string;
  last4: string;
  livemode: boolean;
  defaultCurrency: string | null;
  accountCountry: string | null;
  accountRefreshedAt: Date;
  autopayCapabilitiesCheckedAt: Date;
  autopayMissingPermissions: AutopayStripeCapability[];
}> {
  const apiKey = input.apiKey.trim();

  // Validate by retrieving the account the key belongs to. Any rejection (bad key,
  // revoked, insufficient scope) → INVALID_STRIPE_KEY rather than a 500.
  const { stripe: probe } = await getPartnerStripeClient(input.partnerId, { candidateApiKey: apiKey });
  let account: Stripe.Account;
  try {
    // No-arg accounts.retrieve() hits GET /v1/account — the account the KEY belongs
    // to (the partner's own account). The SDK's typed overload requires an id (for
    // Connect), so cast to the documented no-arg form.
    account = await runOutsideDbContext(() =>
      (probe.accounts.retrieve as unknown as () => Promise<Stripe.Account>)()
    );
  } catch (err) {
    // Always log the real reason — a money-onboarding path must not swallow it. A
    // transient Stripe outage / rate-limit isn't the partner's fault, so say so
    // rather than telling them to rotate a valid key — and carry the TRANSIENT
    // code (503) with that message, not INVALID_STRIPE_KEY/400 (review F6).
    // Shared predicate, never a second inline copy that can drift from it.
    const type = (err as { type?: string })?.type;
    const transient = isTransientStripeError(err);
    console.error('[partnerStripe] key validation failed', { partnerId: input.partnerId, type: type ?? 'unknown', transient, message: err instanceof Error ? err.message : String(err) });
    throw transient
      ? new PartnerStripeError(
          'Could not reach Stripe to verify the key right now — please try again in a moment.',
          'STRIPE_UNAVAILABLE',
        )
      : new PartnerStripeError(
          'That Stripe key was rejected — double-check it (and that it can read your account) and try again.',
          'INVALID_STRIPE_KEY',
        );
  }

  // Refund/dispute integrity depends on the direct-account event poller. A
  // restricted key that can create Checkout sessions but cannot read Events
  // would collect money without a reversal observation channel.
  try {
    await runOutsideDbContext(() => probe.events.list({ limit: 1 }));
  } catch (err) {
    const type = (err as { type?: string })?.type;
    const transient = isTransientStripeError(err);
    console.error('[partnerStripe] event-read validation failed', {
      partnerId: input.partnerId, type: type ?? 'unknown', transient,
      message: err instanceof Error ? err.message : String(err),
    });
    throw transient
      ? new PartnerStripeError(
          'Could not reach Stripe to verify Events access right now — please try again in a moment.',
          'STRIPE_UNAVAILABLE',
        )
      : new PartnerStripeError(
          'That Stripe key cannot read Events. Grant Events read access so refunds and disputes can be reconciled.',
          'INVALID_STRIPE_KEY',
        );
  }

  // Session revocation depends on Checkout WRITE access. A restricted
  // key that can create sessions but not expire them would collect money it can
  // never be told to stop collecting — and the failure would surface at the
  // first void, not here. Probe with a well-formed but non-existent session id:
  // Stripe checks the key's permissions before it checks existence, so
  // `resource_missing` proves the capability while a permission error proves its
  // absence. Anything else (an invalid-request refusal) also proves we got past
  // the permission gate.
  {
    const probeMode = apiKey.startsWith('sk_live') || apiKey.startsWith('rk_live') ? 'live' : 'test';
    const probeSessionId = `cs_${probeMode}_breeze_revocation_capability_probe`;
    try {
      await runOutsideDbContext(() => probe.checkout.sessions.expire(probeSessionId));
    } catch (err) {
      const type = (err as { type?: string })?.type;
      const transient = isTransientStripeError(err);
      const permissionDenied = type === 'StripePermissionError' || type === 'StripeAuthenticationError';
      if (transient) {
        console.error('[partnerStripe] expire-capability probe could not reach Stripe', {
          partnerId: input.partnerId, type: type ?? 'unknown',
        });
        throw new PartnerStripeError(
          'Could not reach Stripe to verify Checkout access right now — please try again in a moment.',
          'STRIPE_UNAVAILABLE',
        );
      }
      if (permissionDenied) {
        console.error('[partnerStripe] expire-capability probe denied', {
          partnerId: input.partnerId, type: type ?? 'unknown',
        });
        throw new PartnerStripeError(
          'That Stripe key cannot expire Checkout sessions. Grant Checkout Sessions write access so payment links can be revoked when an invoice is paid, voided or reset.',
          'INVALID_STRIPE_KEY',
        );
      }
      // resource_missing / invalid_request: the permission gate was passed.
    }
  }

  const capabilityProbe = await probeAutopayPermissions(probe, input.partnerId);
  const autopayMissingPermissions = capabilityProbe.missing;

  const accountId = account.id;
  const defaultCurrency = account.default_currency ? account.default_currency.toUpperCase() : null;
  const accountCountry = account.country ?? null;
  const last4 = apiKey.slice(-4);
  const livemode = apiKey.startsWith('sk_live') || apiKey.startsWith('rk_live');
  const encrypted = encryptSecret(apiKey);
  const now = new Date();
  const financialEventCursorCreated = Math.floor(now.getTime() / 1000) - (29 * 24 * 60 * 60);

  // stripe_connect_accounts_acct_uq is a GLOBAL unique index on
  // stripe_account_id (one Breeze partner per Stripe account, cross-partner),
  // while the table's RLS policy is partner-axis — from THIS partner's request
  // context another partner's claim on the account is invisible. Two
  // consequences (issue #2189):
  //   1. an in-context pre-check SELECT would silently return zero rows and
  //      the upsert would still trip the constraint, and
  //   2. letting the constraint raise inside a request transaction doesn't
  //      work either: postgres.js re-throws the raw 23505 at commit even after
  //      the catch maps it, so the route's 400 was clobbered into a 500. The
  //      route is now self-managed (#3777: no request transaction) and the
  //      upsert below runs in its own short system-context transaction, so the
  //      mapping survives — the pre-check stays as the deterministic guard.
  // So pre-check under a system context on its own short-lived transaction.
  // runOutsideDbContext is required: a nested withSystemDbAccessContext alone
  // short-circuits into the SAME partner-scoped request transaction. Only the
  // claiming partner_id is read — nothing crosses the tenant boundary back to
  // the caller.
  const claimedByOtherPartner = await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const rows = await db
        .select({ partnerId: stripeConnectAccounts.partnerId })
        .from(stripeConnectAccounts)
        .where(eq(stripeConnectAccounts.stripeAccountId, accountId))
        .limit(1);
      return rows[0] !== undefined && rows[0].partnerId !== input.partnerId;
    })
  );
  if (claimedByOtherPartner) {
    throw new PartnerStripeError(
      'That Stripe account is already connected to another partner. Use a key for a different Stripe account.',
      'INVALID_STRIPE_KEY',
    );
  }

  // FAIL-CLOSED key replacement, phases 1-2, BEFORE the write
  // transaction. Overwriting the only credential for an account is what makes
  // its open Checkout sessions unrevocable, so they are expired with the
  // OUTGOING key first. Stripe I/O must not enter the write transaction (#1105),
  // and the durable intent must survive a refusal so the sweep can finish it.
  const outgoing = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [row] = await db.select({
      stripeAccountId: stripeConnectAccounts.stripeAccountId,
      apiKey: stripeConnectAccounts.apiKey,
      status: stripeConnectAccounts.status,
    }).from(stripeConnectAccounts)
      .where(eq(stripeConnectAccounts.partnerId, input.partnerId))
      .limit(1);
    return row ?? null;
  }));
  if (outgoing && outgoing.apiKey && outgoing.status === 'connected') {
    await revokeOpenSessionsForAccount({
      stripeAccountId: outgoing.stripeAccountId,
      reason: outgoing.stripeAccountId === accountId ? 'key_replaced' : 'account_changed',
      requestedByUserId: input.userId,
    });
    const unresolved = await runOutsideDbContext(() => withSystemDbAccessContext(() =>
      countUnresolvedSessionsForAccount(outgoing.stripeAccountId)));
    // `observe` is advertised as THE rollback lever, and the incident it exists
    // for — Stripe unreachable, sweep backed up — is often the one where rotating
    // the key is the remediation. Refusing the rotation in observe mode would
    // lock the operator out of their own fix. The outgoing credential is still
    // archived below, so the sessions stay revocable either way.
    if (unresolved > 0 && stripeSessionRevocationMode() === 'observe') {
      console.warn('[partnerStripe] observe mode — replacing the key with unrevoked Checkout sessions still open', {
        partnerId: input.partnerId, stripeAccountId: outgoing.stripeAccountId, unresolved,
      });
    } else if (unresolved > 0) {
      throw new PartnerStripeError(
        `Stripe has not confirmed that ${unresolved} open payment link(s) on the current key are dead yet. `
        + 'The key was NOT replaced — try again in a moment.',
        'STRIPE_SESSION_REVOCATION_PENDING',
      );
    }
  }

  await runOutsideDbContext(async () => {
    try {
      await withSystemDbAccessContext(async () => {
        const [current] = await db.select({
          id: stripeConnectAccounts.id,
          stripeAccountId: stripeConnectAccounts.stripeAccountId,
          apiKey: stripeConnectAccounts.apiKey,
          keyLast4: stripeConnectAccounts.keyLast4,
          livemode: stripeConnectAccounts.livemode,
        }).from(stripeConnectAccounts)
          .where(eq(stripeConnectAccounts.partnerId, input.partnerId))
          .limit(1).for('update');
        // Archive the OUTGOING credential under the row lock, in the
        // same transaction that overwrites it. Unconditional: a session minted
        // between the revocation above and this lock carries no credential
        // pointer, and the archive is what re-points it. Re-pasting the same key
        // simply archives an equivalent copy — harmless, and cheaper than a
        // comparison that cannot work against non-deterministic ciphertext.
        if (current?.apiKey) {
          await archiveSupersededCredential({
            partnerId: input.partnerId,
            stripeConnectionId: current.id,
            stripeAccountId: current.stripeAccountId,
            encryptedApiKey: current.apiKey,
            keyLast4: current.keyLast4,
            livemode: current.livemode,
            now,
          });
        }
        if (current && current.stripeAccountId !== accountId) {
          const [historicalPayment] = await db.select({ id: invoiceStripePayments.id })
            .from(invoiceStripePayments)
            .where(eq(invoiceStripePayments.stripeAccountId, current.stripeAccountId))
            .limit(1);
          if (historicalPayment) {
            throw new PartnerStripeError(
              'This key belongs to a different Stripe account. Existing online payments still require the currently connected account for refund and dispute reconciliation.',
              'STRIPE_ACCOUNT_CHANGE_BLOCKED',
            );
          }
          const [activeEnrollment] = await db.select({ id: orgAutopayEnrollments.id }).from(orgAutopayEnrollments)
            .where(and(eq(orgAutopayEnrollments.partnerId, input.partnerId), eq(orgAutopayEnrollments.status, 'active'))).limit(1);
          if (activeEnrollment && current.stripeAccountId !== accountId) {
            throw new PartnerStripeError('Turn off automatic payments before changing Stripe accounts.', 'STRIPE_ACCOUNT_CHANGE_BLOCKED');
          }
        }
        await db
          .insert(stripeConnectAccounts)
          .values({
            partnerId: input.partnerId,
            stripeAccountId: accountId,
            apiKey: encrypted,
            keyLast4: last4,
            livemode,
            defaultCurrency,
            accountCountry,
            accountRefreshedAt: now,
            autopayCapabilitiesCheckedAt: now,
            autopayMissingPermissions,
            financialEventCursorCreated,
            financialEventPageAfter: null,
            financialEventScanUpperCreated: null,
            financialEventLastPolledAt: null,
            financialEventLastError: null,
            status: 'connected',
            connectedBy: input.userId,
            connectedAt: now,
            disconnectedAt: null,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: stripeConnectAccounts.partnerId,
            set: {
              stripeAccountId: accountId,
              apiKey: encrypted,
              keyLast4: last4,
              livemode,
              defaultCurrency,
              accountCountry,
              accountRefreshedAt: now,
              autopayCapabilitiesCheckedAt: now,
              autopayMissingPermissions,
              financialEventCursorCreated,
              financialEventPageAfter: null,
              financialEventScanUpperCreated: null,
              financialEventLastPolledAt: null,
              financialEventLastError: null,
              status: 'connected',
              connectedBy: input.userId,
              connectedAt: now,
              disconnectedAt: null,
              updatedAt: now,
            },
          });
        if (current && current.stripeAccountId !== accountId) {
          await setStripeEnrollmentAttention(input.partnerId, current.stripeAccountId, 'stripe_account_changed');
        }
        if (capabilityProbe.confirmed) {
          if (autopayMissingPermissions.length > 0) {
            await setStripeEnrollmentAttention(input.partnerId, accountId, 'key_missing_permissions');
          } else if (current?.stripeAccountId === accountId) {
            await setStripeEnrollmentAttention(input.partnerId, accountId, null);
          }
        }
      });
    } catch (err) {
      // Concurrent-writer backstop only: the system-context pre-check above
      // catches the deterministic case, so acct_uq (23505) can now fire solely
      // when another partner claims the same Stripe account BETWEEN the
      // pre-check and this upsert. Because this write has its own short system-
      // context transaction, the mapped error reaches the caller. Drizzle wraps
      // the postgres.js error, so the pg code/constraint live on `.cause` —
      // isPgUniqueViolation walks the chain.
      if (isPgUniqueViolation(err, 'stripe_connect_accounts_acct_uq')) {
        throw new PartnerStripeError(
          'That Stripe account is already connected to another partner. Use a key for a different Stripe account.',
          'INVALID_STRIPE_KEY',
        );
      }
      throw err;
    }
  });

  // `revocation_blocked` is otherwise ABSORBING — nothing re-selects it
  // and the sweep only drains `revocation_requested`, so a single transient auth
  // blip would brick the invoice until someone used the abandon route. A partner
  // who has just pasted a working key has supplied exactly what was missing, so
  // re-arm the rows the old credential could not kill. Operator-abandoned rows
  // are left alone: that was a decision, not a defect.
  try {
    const accountsToRearm = outgoing && outgoing.stripeAccountId !== accountId
      ? [outgoing.stripeAccountId, accountId]
      : [accountId];
    for (const account of accountsToRearm) {
      const rearmed = await runOutsideDbContext(() => withSystemDbAccessContext(() =>
        rearmBlockedRevocationsForAccount(account)));
      if (rearmed > 0) {
        console.log('[partnerStripe] re-armed blocked Checkout-session revocations after a key save', {
          partnerId: input.partnerId, stripeAccountId: account, rearmed,
        });
      }
    }
  } catch (err) {
    // The key is already saved and the rows are no worse than they were; a
    // failure here only delays the retry until the next key save or an abandon.
    console.error('[partnerStripe] failed to re-arm blocked revocations after a key save', {
      partnerId: input.partnerId, message: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    stripeAccountId: accountId,
    last4,
    livemode,
    defaultCurrency,
    accountCountry,
    accountRefreshedAt: now,
    autopayCapabilitiesCheckedAt: now,
    autopayMissingPermissions,
  };
}

/**
 * THE answer to "can a customer pay this partner's invoices online?" — a
 * connected row that still holds a key, exactly the precondition
 * getPartnerStripeClient enforces (without decrypting). Every customer-facing
 * pay affordance (public page, portal, invoice PDF line, send-email CTA) must
 * ask this instead of re-deriving it, or a CTA appears that 409s on click (#7509).
 *
 * stripe_connect_accounts is partner-axis, so an org-scoped (portal) read would be
 * silently RLS-filtered to "not available". The read therefore elects system
 * scope itself on a short-lived connection (runOutsideDbContext — a bare nested
 * system context would stay inside the caller's scoped transaction), making the
 * answer independent of the caller's context.
 *
 * That second connection is a hazard for a caller that is itself inside an open
 * transaction (#9454): see isPartnerOnlinePaymentAvailableOnCallerConnection.
 */
export async function isPartnerOnlinePaymentAvailable(partnerId: string): Promise<boolean> {
  return runOutsideDbContext(() => withSystemDbAccessContext(() =>
    isPartnerOnlinePaymentAvailableOnCallerConnection(partnerId)));
}

/**
 * The same answer as isPartnerOnlinePaymentAvailable, read on the CALLER's
 * connection (its open transaction, if any) instead of a second one. For a caller
 * holding a transaction open — the invoice PDF render inside the accepted-quote
 * auto-email (#9454), the invoice email's "View & pay" label and the public
 * invoice view (#9585) — a nested second-connection read queues behind any pending
 * ACCESS EXCLUSIVE lock request on the table while the outer transaction waits on
 * it: a lock-queue stall.
 *
 * Only correct when the caller can see the partner's partner-axis rows (system
 * scope, or partner access to `partnerId`): under any narrower scope RLS filters
 * the row out and this silently answers "not available". The guard callers use is
 * that the `partners` row itself was visible — both tables are gated on
 * breeze_has_partner_access.
 */
export async function isPartnerOnlinePaymentAvailableOnCallerConnection(partnerId: string): Promise<boolean> {
  const [row] = await db
    .select({ status: stripeConnectAccounts.status, apiKey: stripeConnectAccounts.apiKey })
    .from(stripeConnectAccounts)
    .where(eq(stripeConnectAccounts.partnerId, partnerId))
    .limit(1);
  return row != null && row.status === 'connected' && !!row.apiKey;
}

export interface StripeAccountRefreshResult {
  stripeAccountId: string;
  last4: string | null;
  livemode: boolean;
  defaultCurrency: string | null;
  accountCountry: string | null;
  accountRefreshedAt: Date;
  autopayCapabilitiesCheckedAt: Date;
  autopayMissingPermissions: AutopayStripeCapability[];
}

/**
 * Refresh cached Stripe account metadata without holding a DB context open during
 * HTTP. Returns what was actually PERSISTED (RETURNING), never what was merely
 * retrieved: the cache write is guarded on (partner, account id, status =
 * connected), so a key replacement or disconnect that lands while the Stripe
 * round-trip is in flight updates zero rows. Zero rows → one retry against the
 * row as it is now (a replaced key refreshes the NEW account; a disconnect
 * surfaces NO_STRIPE_KEY). Review F9.
 */
export async function refreshPartnerStripeAccount(partnerId: string, attempt = 0): Promise<StripeAccountRefreshResult> {
  const snapshot = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [generation] = await db.select({ apiKey: stripeConnectAccounts.apiKey, connectedAt: stripeConnectAccounts.connectedAt })
      .from(stripeConnectAccounts).where(eq(stripeConnectAccounts.partnerId, partnerId)).limit(1);
    const client = await getPartnerStripeClient(partnerId);
    if (!generation?.apiKey) throw new PartnerStripeError('Online payment is not available — connect Stripe first.', 'NO_STRIPE_KEY');
    return { ...client, encryptedKey: generation.apiKey, connectedAt: generation.connectedAt };
  }));
  const { stripe, stripeAccountId } = snapshot;

  let account: Stripe.Account;
  try {
    account = await runOutsideDbContext(() =>
      (stripe.accounts.retrieve as unknown as () => Promise<Stripe.Account>)()
    );
  } catch (err) {
    const type = (err as { type?: string })?.type;
    // Three outcomes, never two (review F2):
    //  - transient → 503, callers may serve the cached value flagged stale;
    //  - Stripe refused to AUTHENTICATE the key → it is dead, reconnect;
    //  - anything else (restricted key without accounts.retrieve, unknown /
    //    untyped error) → the account facts are simply unknown. Checkout may
    //    well still work, so this must not be reported as a broken connection.
    const classification = isTransientStripeError(err) ? 'transient'
      : isStripeKeyAuthFailure(err) ? 'key-auth-failure'
      : 'unknown';
    console.error('[partnerStripe] account refresh failed', { partnerId, type: type ?? 'unknown', classification, message: err instanceof Error ? err.message : String(err) });
    if (classification === 'transient') {
      throw new PartnerStripeError('Could not reach Stripe right now — try again in a moment.', 'STRIPE_UNAVAILABLE');
    }
    if (classification === 'key-auth-failure') {
      // Fence new collection on confirmed revocation without destroying the
      // historical credential/account binding used by reconciliation.
      await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
        const [fenced] = await db.update(stripeConnectAccounts).set({
          autopayCapabilitiesCheckedAt: new Date(), autopayMissingPermissions: ALL_AUTOPAY_PERMISSIONS,
          updatedAt: new Date(),
        }).where(and(
          eq(stripeConnectAccounts.partnerId, partnerId),
          eq(stripeConnectAccounts.stripeAccountId, stripeAccountId),
          eq(stripeConnectAccounts.status, 'connected'),
          eq(stripeConnectAccounts.apiKey, snapshot.encryptedKey),
        )).returning({ stripeAccountId: stripeConnectAccounts.stripeAccountId });
        if (fenced) await setStripeEnrollmentAttention(partnerId, stripeAccountId, 'key_missing_permissions');
      }));
      throw new PartnerStripeError('Stripe rejected the stored key — reconnect Stripe.', 'INVALID_STRIPE_KEY');
    }
    throw new PartnerStripeError(
      'Could not read your Stripe account details — your key may not allow it. Payments are unaffected.',
      'STRIPE_ACCOUNT_UNKNOWN',
    );
  }

  const defaultCurrency = account.default_currency ? account.default_currency.toUpperCase() : null;
  const accountCountry = account.country ?? null;
  const capabilityProbe = await probeAutopayPermissions(stripe, partnerId);
  const autopayMissingPermissions = capabilityProbe.missing;
  const now = new Date();

  const updated = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [updated] = await db
      .update(stripeConnectAccounts)
      .set({ defaultCurrency, accountCountry, accountRefreshedAt: now, autopayCapabilitiesCheckedAt: now, autopayMissingPermissions, updatedAt: now })
      // Guarded by the account id AND connected status read BEFORE the Stripe
      // round-trip: if an admin replaced the key (new account) or disconnected
      // while this refresh was in flight, the stale account's currency/country
      // must not land on the new/disconnected row.
      .where(and(
        eq(stripeConnectAccounts.partnerId, partnerId),
        eq(stripeConnectAccounts.stripeAccountId, stripeAccountId),
        eq(stripeConnectAccounts.status, 'connected'),
        eq(stripeConnectAccounts.apiKey, snapshot.encryptedKey),
      ))
      .returning({
        stripeAccountId: stripeConnectAccounts.stripeAccountId,
        keyLast4: stripeConnectAccounts.keyLast4,
        livemode: stripeConnectAccounts.livemode,
        defaultCurrency: stripeConnectAccounts.defaultCurrency,
        accountCountry: stripeConnectAccounts.accountCountry,
        accountRefreshedAt: stripeConnectAccounts.accountRefreshedAt,
        autopayCapabilitiesCheckedAt: stripeConnectAccounts.autopayCapabilitiesCheckedAt,
        autopayMissingPermissions: stripeConnectAccounts.autopayMissingPermissions,
      });
    if (updated && capabilityProbe.confirmed && autopayMissingPermissions.length > 0) {
      await setStripeEnrollmentAttention(partnerId, stripeAccountId, 'key_missing_permissions');
    }
    return updated;
  }));

  if (updated) {
    return {
      stripeAccountId: updated.stripeAccountId,
      last4: updated.keyLast4 ?? null,
      livemode: updated.livemode,
      defaultCurrency: updated.defaultCurrency,
      accountCountry: updated.accountCountry,
      accountRefreshedAt: updated.accountRefreshedAt ?? now,
      autopayCapabilitiesCheckedAt: updated.autopayCapabilitiesCheckedAt ?? now,
      autopayMissingPermissions: updated.autopayMissingPermissions as AutopayStripeCapability[],
    };
  }

  console.warn('[partnerStripe] account refresh raced a key replacement or disconnect — re-reading the current row', { partnerId, stripeAccountId, attempt });
  if (attempt < 1) return refreshPartnerStripeAccount(partnerId, attempt + 1);
  // An exhausted RETURNING guard is a LOCAL key-replacement/disconnect race, not
  // a Stripe outage: reporting it as STRIPE_UNAVAILABLE told the partner "we
  // could not reach Stripe" and made the sweep count a transient Stripe failure
  // that never happened (review F4). Its own code, its own message.
  throw new PartnerStripeError(
    'Your Stripe connection changed while it was being refreshed — reload the page and try again.',
    'STRIPE_CONNECTION_CHANGED',
  );
}

/**
 * Cache health as the client must see it. `stale`: Stripe could not be reached
 * right now, the cached value is shown with its age. `unknown`: Stripe answered
 * but would not tell us about the account (restricted key, unknown error) —
 * informational only, the connection itself is fine. `reconnect_required`: Stripe
 * refused to authenticate the stored key, or the ciphertext is unreadable — the
 * cached value is NOT trustworthy and checkout will fail until the key is replaced.
 */
export type StripeAccountCacheState = 'fresh' | 'stale' | 'unknown' | 'reconnect_required';

export type PartnerStripeAccountSnapshot =
  | { connected: false; last4: string | null }
  | {
      connected: true;
      stripeAccountId: string;
      last4: string | null;
      livemode: boolean;
      defaultCurrency: string | null;
      accountCountry: string | null;
      accountRefreshedAt: Date | null;
      financialEventLastPolledAt: Date | null;
      financialEventLastError: string | null;
      cacheState: StripeAccountCacheState;
      error: { code: PartnerStripeErrorCode; message: string } | null;
    };

/**
 * ONE consistent snapshot of the partner's Stripe connection for the settings
 * route: status + display fields + cached account facts come from a single row
 * read; when the cache is past its TTL (or was never populated — pre-wave-5
 * rows), the refreshed snapshot is the row RETURNING'd by the cache write, so
 * status and cache can never come from two different rows (review F9).
 *
 * Cache-miss handling (review F4): only a TRANSIENT Stripe failure serves the
 * cached value, flagged `stale`. A permanent failure (revoked key,
 * undecryptable ciphertext) is reported as `reconnect_required` with the
 * error — never as stale success. A disconnect that lands between the read
 * and the refresh collapses to `connected: false`.
 *
 * Must be called with NO ambient request transaction (the GET route is
 * self-managed) — the refresh path performs a Stripe round-trip.
 */
export async function getPartnerStripeAccountSnapshot(partnerId: string): Promise<PartnerStripeAccountSnapshot> {
  const status = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() => getPartnerStripeStatus(partnerId))
  );
  if (!status.connected) return status;

  const stale = status.accountRefreshedAt === null
    || Date.now() - status.accountRefreshedAt.getTime() > STRIPE_ACCOUNT_CACHE_TTL_MS;
  if (!stale) return { ...status, cacheState: 'fresh', error: null };

  try {
    const { autopayCapabilitiesCheckedAt: _autopayChecked, autopayMissingPermissions: _autopayMissing, ...fresh } = await refreshPartnerStripeAccount(partnerId);
    return {
      connected: true, ...fresh,
      financialEventLastPolledAt: status.financialEventLastPolledAt,
      financialEventLastError: status.financialEventLastError,
      cacheState: 'fresh', error: null,
    };
  } catch (err) {
    if (!(err instanceof PartnerStripeError)) throw err;
    if (err.code === 'NO_STRIPE_KEY') return { connected: false, last4: status.last4 };
    if (err.code === 'STRIPE_UNAVAILABLE') {
      console.warn('[partnerStripe] account cache refresh failed transiently — serving cached value flagged stale', { partnerId, message: err.message });
      return { ...status, cacheState: 'stale', error: { code: err.code, message: err.message } };
    }
    if (err.code === 'STRIPE_ACCOUNT_UNKNOWN' || err.code === 'STRIPE_CONNECTION_CHANGED') {
      // The key may be perfectly usable for checkout; we just can't read the
      // account. Report the cache as unknown, NOT the connection as broken (F2).
      console.warn('[partnerStripe] account facts unavailable — cache reported as unknown', { partnerId, code: err.code, message: err.message });
      return { ...status, cacheState: 'unknown', error: { code: err.code, message: err.message } };
    }
    // INVALID_STRIPE_KEY / STRIPE_KEY_UNREADABLE: already logged at error level
    // by the refresh path. Surface the state; do NOT pretend the cache is good.
    return { ...status, cacheState: 'reconnect_required', error: { code: err.code, message: err.message } };
  }
}

/**
 * Connected accounts whose currency cache needs a bootstrap (#3777 review F6):
 * rows never refreshed (pre-cache connections migrate with every cache column
 * NULL), plus rows where Stripe reported no default currency and the re-check
 * window has elapsed (STRIPE_ACCOUNT_BOOTSTRAP_RECHECK_MS — under the sweep's
 * own cadence, so "daily" really is daily; review F5). Caller supplies the DB
 * context (system scope — this is a cross-partner sweep).
 */
export async function listPartnersNeedingStripeAccountBootstrap(now: Date = new Date()): Promise<{ partnerId: string }[]> {
  const recheckBefore = new Date(now.getTime() - STRIPE_ACCOUNT_BOOTSTRAP_RECHECK_MS);
  return db
    .select({ partnerId: stripeConnectAccounts.partnerId })
    .from(stripeConnectAccounts)
    .where(and(
      eq(stripeConnectAccounts.status, 'connected'),
      isNotNull(stripeConnectAccounts.apiKey),
      or(
        isNull(stripeConnectAccounts.accountRefreshedAt),
        and(isNull(stripeConnectAccounts.defaultCurrency), lt(stripeConnectAccounts.accountRefreshedAt, recheckBefore)),
      ),
    ))
    .orderBy(stripeConnectAccounts.partnerId);
}

/** Build a Stripe client bound to the partner's own key. Throws NO_STRIPE_KEY if unconfigured. */
export async function getPartnerStripe(partnerId: string): Promise<Stripe> {
  return (await getPartnerStripeClient(partnerId)).stripe;
}

/** Display status for the settings UI (never returns the key itself). */
export async function getPartnerStripeStatus(partnerId: string): Promise<PartnerStripeStatus> {
  const [row] = await db
    .select()
    .from(stripeConnectAccounts)
    .where(eq(stripeConnectAccounts.partnerId, partnerId))
    .limit(1);
  if (row && row.status === 'connected' && row.apiKey) {
    return {
      connected: true,
      stripeAccountId: row.stripeAccountId,
      last4: row.keyLast4 ?? null,
      livemode: row.livemode,
      defaultCurrency: row.defaultCurrency,
      accountCountry: row.accountCountry,
      accountRefreshedAt: row.accountRefreshedAt,
      financialEventLastPolledAt: row.financialEventLastPolledAt,
      financialEventLastError: row.financialEventLastError,
    };
  }
  return { connected: false, last4: row?.keyLast4 ?? null };
}

/**
 * Disconnect: wipe the stored secret + last4 and mark disconnected.
 *
 * BOUNDED-ASYNC (the single Option-B exception). Emergency
 * de-integration must succeed while Stripe is unreachable, so this NEVER
 * refuses. Phases 1 and 3 commit TOGETHER — the credential is archived, the open
 * sessions are stamped `revocation_requested`, and the live key is wiped in one
 * transaction — and phase 2 is attempted best-effort inside a tight budget. Any
 * session Stripe would not confirm is the sweep's, using the archived key.
 */
export async function disconnectPartnerStripe(partnerId: string, actorUserId: string | null = null): Promise<void> {
  const now = new Date();
  const disconnectedAccountId = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [current] = await db.select({
      id: stripeConnectAccounts.id,
      stripeAccountId: stripeConnectAccounts.stripeAccountId,
      apiKey: stripeConnectAccounts.apiKey,
      keyLast4: stripeConnectAccounts.keyLast4,
      livemode: stripeConnectAccounts.livemode,
    }).from(stripeConnectAccounts)
      .where(eq(stripeConnectAccounts.partnerId, partnerId))
      .limit(1).for('update');
    if (!current) return null;

    if (current.apiKey) {
      // Archive BEFORE the wipe: after it, nothing on this row can expire a
      // session the outgoing key minted.
      await archiveSupersededCredential({
        partnerId,
        stripeConnectionId: current.id,
        stripeAccountId: current.stripeAccountId,
        encryptedApiKey: current.apiKey,
        keyLast4: current.keyLast4,
        livemode: current.livemode,
        now,
      });
      // Intent in the SAME transaction — an operator must never end up with a
      // wiped key and no durable record that the open sessions were meant to die.
      await markRevocationIntentForAccountInTx({
        stripeAccountId: current.stripeAccountId,
        reason: 'disconnect',
        requestedByUserId: actorUserId,
      });
    }

    await db
      .update(stripeConnectAccounts)
      .set({ status: 'disconnected', apiKey: null, keyLast4: null, disconnectedAt: now, updatedAt: now })
      .where(eq(stripeConnectAccounts.partnerId, partnerId));
    await setStripeEnrollmentAttention(partnerId, current.stripeAccountId, 'stripe_account_changed');
    return current.apiKey ? current.stripeAccountId : null;
  }));

  if (!disconnectedAccountId) return;

  // Best effort, tightly bounded, never fatal. The intent above already committed.
  try {
    await revokeOpenSessionsForAccount({
      stripeAccountId: disconnectedAccountId,
      reason: 'disconnect',
      requestedByUserId: actorUserId,
      budgetMs: DISCONNECT_PROVIDER_BUDGET_MS,
      attemptsPerRow: 1,
    });
  } catch (err) {
    console.error('[partnerStripe] best-effort session revocation failed during disconnect (sweep will retry)', {
      partnerId, stripeAccountId: disconnectedAccountId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
