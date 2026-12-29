/**
 * What an invoice still owes the accounting system (#15344).
 *
 * An invoice push or void used to exist only as a queue job. It is now owed on
 * the invoice's `accounting_entity_mappings` row, written in the transaction
 * that issues or voids the invoice; the job is only a nudge. The row says:
 *
 *   pending_op      'push' or 'void' = still owed; NULL = nothing owed
 *   pending_since   when it began, for the maximum age
 *   claimed_at      a push is at work (the push coordinator's lease)
 *   create_unclear_since, create_checked_at
 *                   whether a create may be in the books without Breeze knowing
 *                   it: see `unclearCreateSince`
 *
 * The 15-minute sweep (`sweepOwedInvoiceWork`, jobs/accountingSyncWorker.ts)
 * reads these rows and queues the job again. Payments have the same idea in
 * accountingPaymentPush.ts; the two never touch each other's rows.
 *
 * Rows from before this change have no `pending_op`, so nothing here picks them
 * up. They keep their status on the invoice page, where a person can push them.
 */
import { and, eq, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { accountingConnections, accountingEntityMappings } from '../../db/schema/accounting';
import type { DbExecutor } from './accountingConnectionService';
import { invoicePushMessages } from './accountingInvoicePushMessages';
import { PAYMENT_CLAIM_LEASE_MS } from './accountingPaymentMarker';
import { accountingProviderDisplayName, providerSupports } from './providerRegistry';
import { INVOICE_REMOTE_DELETED_MARKERS, type AccountingProviderId } from './types';

export type InvoiceWorkOp = 'push' | 'void';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Owed longer than this: Breeze stops and the invoice page says so. Long enough for a sign-in that waits for Monday. */
export const INVOICE_WORK_MAX_AGE_MS = 7 * 24 * HOUR;
/** How long a push may be on the wire before another one takes over. */
export const INVOICE_CLAIM_LEASE_MS = PAYMENT_CLAIM_LEASE_MS;
/**
 * How long after an unconfirmed create it can safely be sent again. QuickBooks
 * recognises the repeat for 24 hours; after that it could make a second invoice,
 * so an automatic push asks a person instead.
 */
export const INVOICE_REPEAT_MAX_AGE_MS = 20 * HOUR;
/**
 * When "the books do not show it" is the last word for a void. A create can be in
 * the books before a search shows it. No create starts after the void, but one
 * can still be at work for as long as its lease.
 */
export const INVOICE_NOT_FOUND_FINAL_MS = HOUR + INVOICE_CLAIM_LEASE_MS;
/** So one connection with a long list cannot use up its calls, or the pass, at once. */
const SWEEP_PER_CONNECTION = 25;
/** The job that was queued with the issue or the void gets this long before the sweep steps in. */
const FIRST_JOB_MS = 2 * MINUTE;

export interface InvoiceWorkRef { invoiceId: string; partnerId: string; connectionId: string }

const invoiceRow = (ref: InvoiceWorkRef) => and(
  eq(accountingEntityMappings.partnerId, ref.partnerId),
  eq(accountingEntityMappings.integrationId, ref.connectionId),
  eq(accountingEntityMappings.breezeEntityType, 'invoice'),
  eq(accountingEntityMappings.breezeEntityId, ref.invoiceId),
);
/**
 * Since when a create of this invoice may be in the books without Breeze knowing
 * it, or null: nothing was sent, or everything that was sent was refused.
 *
 * An API version without `create_unclear_since` can write this row too, during a
 * deployment or after a rollback. It moves `updated_at` only. When the two times
 * are not the same, the row was last written by it (or is older than the
 * column), and nobody knows what it sent.
 */
export function unclearCreateSince(row: Pick<
  typeof accountingEntityMappings.$inferSelect, 'remoteEntityId' | 'createUnclearSince' | 'createCheckedAt' | 'updatedAt'
>): Date | null {
  if (row.remoteEntityId) return null;
  if (row.createCheckedAt?.getTime() === row.updatedAt.getTime()) return row.createUnclearSince;
  return row.createUnclearSince ?? row.updatedAt;
}

/** The columns that every write of an invoice row WITHOUT a remote id sets, so that `unclearCreateSince` keeps its
 *  answer. With a remote id the answer is always null, so a writer that found the row by that id needs nothing. */
export function touchInvoiceRow(now: Date = new Date()) {
  const m = accountingEntityMappings;
  return {
    updatedAt: now, createCheckedAt: now,
    createUnclearSince: sql<Date | null>`CASE WHEN ${m.remoteEntityId} IS NOT NULL THEN NULL
      WHEN ${m.createCheckedAt} = ${m.updatedAt} THEN ${m.createUnclearSince} ELSE COALESCE(${m.createUnclearSince}, ${m.updatedAt}) END`,
  };
}
/** The same answer in SQL: nothing of this invoice can be in the books. */
const nothingSent = and(
  isNull(accountingEntityMappings.remoteEntityId), isNull(accountingEntityMappings.claimedAt),
  isNull(accountingEntityMappings.createUnclearSince), eq(accountingEntityMappings.createCheckedAt, accountingEntityMappings.updatedAt),
);

/** The accounting system said that it deleted this invoice (#4544). That marker is never overwritten. */
const notRemoteDeleted = or(
  isNull(accountingEntityMappings.lastError),
  notInArray(accountingEntityMappings.lastError, [...INVOICE_REMOTE_DELETED_MARKERS]),
);

// ---------------------------------------------------------------------------
// Written with the business change. `tx` is the issue or void transaction,
// under system scope: both tables are partner-axis.
// ---------------------------------------------------------------------------

/** Call in the transaction that issues the invoice. Owes nothing when the partner pushes by hand or has no connection. */
export async function oweInvoicePush(tx: DbExecutor, invoiceId: string, partnerId: string): Promise<void> {
  const [conn] = await tx.select({
    id: accountingConnections.id, provider: accountingConnections.provider, pushMode: accountingConnections.pushMode,
  }).from(accountingConnections).where(and(
    eq(accountingConnections.partnerId, partnerId),
    // A connection that needs a new sign-in still owes it: the push waits for that.
    inArray(accountingConnections.status, ['connected', 'reauth_required', 'error']),
  )).limit(1);
  if (!conn || conn.pushMode !== 'auto' || !providerSupports(conn.provider as AccountingProviderId, 'invoicePush')) return;
  const now = new Date();
  await tx.insert(accountingEntityMappings).values({
    integrationId: conn.id, partnerId, breezeEntityType: 'invoice', breezeEntityId: invoiceId, remoteEntityType: 'Invoice',
    linkStatus: 'create_new', syncStatus: 'pending', pendingOp: 'push', pendingSince: now,
    createdAt: now, updatedAt: now, createCheckedAt: now,
  }).onConflictDoNothing({
    target: [accountingEntityMappings.integrationId, accountingEntityMappings.breezeEntityType, accountingEntityMappings.breezeEntityId],
  });
}

/**
 * Call in the transaction that voids the invoice, which holds the invoice row.
 *
 * An owed push of which nothing can be in the books leaves no row. Every other
 * row owes a void, also when a push is at work or its result is unknown: the void
 * job sorts that out.
 */
export async function oweInvoiceVoid(tx: DbExecutor, invoiceId: string, partnerId: string): Promise<void> {
  const rows = and(
    eq(accountingEntityMappings.partnerId, partnerId),
    eq(accountingEntityMappings.breezeEntityType, 'invoice'), eq(accountingEntityMappings.breezeEntityId, invoiceId),
  );
  await tx.delete(accountingEntityMappings).where(and(rows, eq(accountingEntityMappings.pendingOp, 'push'), nothingSent));
  const now = new Date();
  await tx.update(accountingEntityMappings)
    .set({ ...touchInvoiceRow(now), pendingOp: 'void', pendingSince: now, terminalReason: null, pushQuestion: null })
    .where(and(rows, notRemoteDeleted));
}

// ---------------------------------------------------------------------------
// The job handler's side. Every call runs in its own short system context.
// ---------------------------------------------------------------------------

/**
 * Must this automatic push still run? No when the invoice is in the books
 * already: a repeated job, or a push that a person made first. Its content is
 * then left alone. No row at all means a job from an API version without the
 * outbox, or an invoice voided before anything was sent; the coordinator decides.
 */
export async function automaticPushStillOwed(ref: InvoiceWorkRef): Promise<boolean> {
  const [row] = await db.select({ remoteEntityId: accountingEntityMappings.remoteEntityId, pendingOp: accountingEntityMappings.pendingOp })
    .from(accountingEntityMappings).where(invoiceRow(ref)).limit(1);
  if (!row?.remoteEntityId) return true;
  if (row.pendingOp === 'push') await closeInvoiceWork(ref, 'push');
  return false;
}

/**
 * Is this void still owed? No when a repeated job comes after the void went
 * through, or when nothing of the invoice was ever sent (its row is gone).
 */
export async function voidStillOwed(ref: InvoiceWorkRef): Promise<boolean> {
  const [row] = await db.select({ pendingOp: accountingEntityMappings.pendingOp })
    .from(accountingEntityMappings).where(invoiceRow(ref)).limit(1);
  return row?.pendingOp === 'void';
}

/**
 * Done, or nothing left to do. A void that failed before and has now gone
 * through leaves no error behind; a void that found nothing in the books leaves
 * no row, so the page does not say "not pushed yet" about a voided invoice.
 */
export async function closeInvoiceWork(ref: InvoiceWorkRef, op: InvoiceWorkOp): Promise<void> {
  if (op === 'void') {
    await db.delete(accountingEntityMappings).where(and(
      invoiceRow(ref), eq(accountingEntityMappings.pendingOp, 'void'), isNull(accountingEntityMappings.remoteEntityId),
    ));
  }
  const errorIsOver = op === 'void'
    ? sql`${accountingEntityMappings.syncStatus} = 'error' AND ${accountingEntityMappings.remoteEntityId} IS NOT NULL AND ${notRemoteDeleted}`
    : sql`false`;
  await db.update(accountingEntityMappings).set({
    pendingOp: null, pendingSince: null, claimedAt: null,
    syncStatus: sql`CASE WHEN ${errorIsOver} THEN 'synced' ELSE ${accountingEntityMappings.syncStatus} END`,
    lastError: sql`CASE WHEN ${errorIsOver} THEN NULL ELSE ${accountingEntityMappings.lastError} END`,
    ...touchInvoiceRow(),
  }).where(and(invoiceRow(ref), eq(accountingEntityMappings.pendingOp, op)));
}

/** A refusal that no repeat can change. The invoice page shows the reason; a person acts. */
export async function failInvoiceWork(ref: InvoiceWorkRef, op: InvoiceWorkOp, message: string): Promise<void> {
  await db.update(accountingEntityMappings)
    .set({ pendingOp: null, pendingSince: null, claimedAt: null, syncStatus: 'error', lastError: message, ...touchInvoiceRow() })
    .where(and(invoiceRow(ref), eq(accountingEntityMappings.pendingOp, op), notRemoteDeleted));
}

/** Not now: still owed, and the sweep comes back to it. `reason` is shown when nothing better is known. */
export async function postponeInvoiceWork(ref: InvoiceWorkRef, op: InvoiceWorkOp, reason?: string): Promise<void> {
  await db.update(accountingEntityMappings)
    .set({ claimedAt: null, ...touchInvoiceRow(), ...(reason ? { syncStatus: 'error' as const, lastError: reason } : {}) })
    .where(and(invoiceRow(ref), eq(accountingEntityMappings.pendingOp, op), notRemoteDeleted));
}

/** The partner switched to pushing by hand before this push ran. Back to "not pushed", unless something was sent. */
export async function dropAutomaticPush(ref: InvoiceWorkRef): Promise<void> {
  await db.delete(accountingEntityMappings).where(and(invoiceRow(ref), eq(accountingEntityMappings.pendingOp, 'push'), nothingSent));
  await closeInvoiceWork(ref, 'push');
}

// ---------------------------------------------------------------------------
// The sweep's side
// ---------------------------------------------------------------------------

export interface OwedInvoiceWork { mappingId: string; invoiceId: string; partnerId: string; connectionId: string; op: InvoiceWorkOp }

/**
 * Owed rows whose turn it is, for connections that can take them now. A row
 * that never had a try is due two minutes after the issue; after a try the wait
 * is a quarter of the time it has been owed, from 15 minutes to 6 hours. The
 * oldest debts of each connection come first, and only so many of them.
 */
export async function listOwedInvoiceWork(now: Date): Promise<OwedInvoiceWork[]> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const since = sql`COALESCE(${accountingEntityMappings.pendingSince}, ${accountingEntityMappings.createdAt})`;
  const due: SQL = sql`${accountingEntityMappings.updatedAt} <= ${at} - CASE
    WHEN ${accountingEntityMappings.pendingOp} = 'push' AND ${accountingEntityMappings.updatedAt} = ${accountingEntityMappings.createdAt} THEN ${FIRST_JOB_MS} * interval '1 millisecond'
    ELSE LEAST(GREATEST((${at} - ${since}) / 4, interval '15 minutes'), interval '6 hours') END`;
  const ranked = db.select({
    mappingId: accountingEntityMappings.id, invoiceId: accountingEntityMappings.breezeEntityId, partnerId: accountingEntityMappings.partnerId,
    connectionId: accountingEntityMappings.integrationId, op: accountingEntityMappings.pendingOp, provider: accountingConnections.provider,
    pendingSince: accountingEntityMappings.pendingSince,
    place: sql<number>`row_number() OVER (PARTITION BY ${accountingEntityMappings.integrationId}
      ORDER BY ${accountingEntityMappings.pendingSince}, ${accountingEntityMappings.id})`.as('place'),
  }).from(accountingEntityMappings)
    .innerJoin(accountingConnections, and(
      eq(accountingConnections.id, accountingEntityMappings.integrationId), eq(accountingConnections.partnerId, accountingEntityMappings.partnerId),
    ))
    .where(and(
      eq(accountingEntityMappings.breezeEntityType, 'invoice'), inArray(accountingEntityMappings.pendingOp, ['push', 'void']),
      eq(accountingConnections.status, 'connected'),
      or(isNull(accountingEntityMappings.claimedAt), lt(accountingEntityMappings.claimedAt, new Date(now.getTime() - INVOICE_CLAIM_LEASE_MS))),
      due,
    )).as('ranked');
  const rows = await db.select().from(ranked).where(lte(ranked.place, SWEEP_PER_CONNECTION))
    .orderBy(ranked.pendingSince, ranked.mappingId).limit(500);
  return rows.filter((r) => providerSupports(r.provider as AccountingProviderId, 'invoicePush'))
    .map(({ mappingId, invoiceId, partnerId, connectionId, op }) => ({ mappingId, invoiceId, partnerId, connectionId, op: op as InvoiceWorkOp }));
}

/**
 * A provider failure of work that has been owed for more than an hour. The first
 * ones were reported; the repeats of the sweep go to the log only, and giving up
 * is reported again. Otherwise one wrong setting would report every invoice for a week.
 */
export function isRepeatedInvoiceFailure(row: { pendingOp: string | null; pendingSince: Date | null }): boolean {
  return !!row.pendingOp && !!row.pendingSince && Date.now() - row.pendingSince.getTime() > HOUR;
}

/** Rows owed for longer than INVOICE_WORK_MAX_AGE_MS: no more tries, and the invoice page says so. */
export async function giveUpOldInvoiceWork(now: Date): Promise<Array<{ mappingId: string; op: InvoiceWorkOp }>> {
  const cutoff = new Date(now.getTime() - INVOICE_WORK_MAX_AGE_MS);
  const old = await db.select({
    mappingId: accountingEntityMappings.id, op: accountingEntityMappings.pendingOp, lastError: accountingEntityMappings.lastError,
    provider: accountingConnections.provider,
  }).from(accountingEntityMappings)
    .innerJoin(accountingConnections, eq(accountingConnections.id, accountingEntityMappings.integrationId))
    .where(and(
      eq(accountingEntityMappings.breezeEntityType, 'invoice'), isNotNull(accountingEntityMappings.pendingOp), ne(accountingEntityMappings.pendingOp, 'delete'),
      lt(accountingEntityMappings.pendingSince, cutoff),
    )).limit(500);
  const closed: Array<{ mappingId: string; op: InvoiceWorkOp }> = [];
  for (const row of old) {
    const op = row.op as InvoiceWorkOp;
    const label = accountingProviderDisplayName(row.provider as AccountingProviderId);
    const reason = row.lastError ? ` Last answer: ${row.lastError}` : '';
    const message = op === 'push'
      ? `${invoicePushMessages.gaveUpPush(label)}${reason}`
      : `Breeze could not confirm within 7 days that this invoice is void in ${label}, and stopped trying. Check it in ${label} and void it there.${reason}`;
    const [done] = await db.update(accountingEntityMappings)
      .set({ pendingOp: null, pendingSince: null, claimedAt: null, syncStatus: 'error', lastError: message, ...touchInvoiceRow(now) })
      .where(and(eq(accountingEntityMappings.id, row.mappingId), eq(accountingEntityMappings.pendingOp, op),
        lt(accountingEntityMappings.pendingSince, cutoff), notRemoteDeleted))
      .returning({ id: accountingEntityMappings.id });
    if (done) closed.push({ mappingId: row.mappingId, op });
  }
  return closed;
}
