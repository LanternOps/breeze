/**
 * "Link this invoice": a person read what Breeze found in the books and says that
 * it is this invoice (#15344).
 *
 * Nothing is written to the books. The invoice is read again at that moment, and
 * linked only when it is still what the question named: there, not void, with our
 * customer, our currency, the same number and amount, and not linked to another
 * Breeze invoice. A difference in tax or total is recorded, as after a push.
 */
import { and, eq, sql } from 'drizzle-orm';
import type { AccountingFoundInvoice } from '@breeze/shared';
import { db, runOutsideDbContext } from '../../db';
import { accountingEntityMappings, invoices } from '../../db/schema';
import { captureException } from '../sentry';
import { isPgUniqueViolation } from '../../utils/pgErrors';
import { touchInvoiceRow } from './accountingInvoiceOutbox';
import { bookToPushResult, describeFound, type BookInvoice } from './accountingInvoiceMatch';
import {
  afterInvoiceIsInTheBooks, AccountingInvoicePushError, loadMappingRowsForType, loadOwnedInvoice, openQuestion, persistInvoiceRemoteRef, PUSHABLE_STATUSES,
  pushOnTheWire, remoteIdsOfOtherInvoices, translateMappingError, type InvoicePushOutcome,
} from './accountingInvoicePush';
import { questionError } from './accountingInvoicePushErrors';
import { invoicePushMessages } from './accountingInvoicePushMessages';
import { computeRemoteVariance } from './accountingInvoiceTotals';
import { resolveConnection, resolveLiveConnection, type ConnectionTarget } from './accountingMappingService';
import {
  providerFaultSuffix, providerRateLimitedMessage, providerTelemetryTags, rateLimitRetryAfterMs, rateLimitSourceOf,
} from './accountingProviderError';
import { assertNoAmbientDbContext, type DbContextRunner } from './dbContextGuard';
import { accountingProviderDisplayName, getAccountingProvider } from './providerRegistry';

type Changed = Parameters<typeof invoicePushMessages.linkRefused>[1];

export async function linkInvoiceToRemote(
  invoiceId: string, partnerId: string, runInDbContext: DbContextRunner, target: ConnectionTarget | undefined,
  answer: { questionId: string; remoteId: string },
): Promise<InvoicePushOutcome> {
  assertNoAmbientDbContext('linkInvoiceToRemote');

  const prep = await runInDbContext(async () => {
    const conn = await resolveConnection(partnerId, target).catch(translateMappingError);
    const label = accountingProviderDisplayName(conn.provider);
    const inv = await loadOwnedInvoice(invoiceId, partnerId);
    if (inv.invoiceNumber === null || !PUSHABLE_STATUSES.has(inv.status)) {
      throw new AccountingInvoicePushError('invoice_not_pushable', 409, invoicePushMessages.notPushable(label));
    }
    const row = (await loadMappingRowsForType(partnerId, conn.id, 'invoice')).find((m) => m.breezeEntityId === invoiceId) ?? null;
    const question = openQuestion(row, answer.questionId, label);
    const chosen = question.found.find((f) => f.remoteId === answer.remoteId && f.canLink);
    if (!chosen) throw questionError(label, question);
    const customerId = (await loadMappingRowsForType(partnerId, conn.id, 'org')).find((m) => m.breezeEntityId === inv.orgId)?.remoteEntityId ?? null;
    return { conn, label, inv, mappingId: row!.id, question, chosen, customerId };
  });
  const { conn, label, inv, mappingId, question, chosen } = prep;

  // Nothing below uses the answer up before the invoice was read: after a
  // throttle or an outage the same answer can be given again.
  let book: BookInvoice | null;
  try {
    const liveConn = await resolveLiveConnection(conn);
    const provider = getAccountingProvider(conn.provider);
    book = await runOutsideDbContext(() => provider.getRemoteInvoice!(liveConn, chosen.remoteId));
  } catch (err) {
    const retryAfterMs = rateLimitRetryAfterMs(err);
    if (retryAfterMs !== null) {
      const throttleSource = rateLimitSourceOf(err) ?? 'provider';
      throw new AccountingInvoicePushError('rate_limited', 429, providerRateLimitedMessage(label, throttleSource), { retryAfterMs, throttleSource, cause: err });
    }
    if ((err as { name?: unknown })?.name === 'AccountingMappingError') translateMappingError(err);
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
      ...providerTelemetryTags(err), service: 'accountingInvoicePush', accounting_mapping_id: mappingId, invoice_id: inv.id,
    });
    throw new AccountingInvoicePushError('provider_error', 502, invoicePushMessages.linkUnread(label, providerFaultSuffix(err)), { cause: err });
  }

  const want = { number: inv.invoiceNumber as string, customerId: prep.customerId, currencyCode: inv.currencyCode, subtotal: inv.subtotal };
  const changed = changedSince(book, chosen, book && describeFound(book, want));
  if (changed || !book) return await refuse(changed ?? 'gone');
  const seen = book;

  const result = bookToPushResult(seen);
  const variance = computeRemoteVariance(result, inv);
  let persisted: Awaited<ReturnType<typeof persistInvoiceRemoteRef>> | 'other_invoice';
  try {
    persisted = await runInDbContext(async () => {
      // The locks of a push, in its order: a void of this invoice comes before or after.
      const [current] = await db.select({ status: invoices.status }).from(invoices)
        .where(and(eq(invoices.id, inv.id), eq(invoices.partnerId, partnerId))).for('share');
      if (!current || !PUSHABLE_STATUSES.has(current.status)) {
        throw new AccountingInvoicePushError('invoice_not_pushable', 409, invoicePushMessages.notPushable(label));
      }
      const [row] = await db.select().from(accountingEntityMappings)
        .where(and(eq(accountingEntityMappings.id, mappingId), eq(accountingEntityMappings.partnerId, partnerId))).for('update');
      openQuestion(row ?? null, question.id, label);
      if (pushOnTheWire(row!)) throw new AccountingInvoicePushError('provider_error', 502, invoicePushMessages.concurrentSync(label));
      if ((await remoteIdsOfOtherInvoices([seen.id], inv.id, partnerId, conn.id)).size > 0) return 'other_invoice' as const;
      return await persistInvoiceRemoteRef({
        mappingId, partnerId, remoteEntityId: seen.id, remoteSyncToken: seen.version,
        remoteDocNumber: seen.number && seen.number !== inv.invoiceNumber ? seen.number : null, syncStatus: variance.syncStatus, label,
      });
    });
  } catch (err) {
    // Two people linked it to two invoices at the same moment.
    if (!isPgUniqueViolation(err, 'accounting_entity_mappings_remote_uniq')) throw err;
    persisted = 'other_invoice';
  }
  if (persisted === 'other_invoice') return await refuse('other_invoice');

  await afterInvoiceIsInTheBooks(inv.id, partnerId, conn.id, runInDbContext);
  return {
    mappingId, remoteEntityId: seen.id, docNumber: persisted.remoteDocNumber ?? inv.invoiceNumber, syncStatus: variance.syncStatus,
    taxVarianceCents: variance.taxVarianceCents, totalVarianceCents: variance.totalVarianceCents,
  };

  /**
   * What the question named is not there any more. It stays open, so that nothing
   * is created without an answer; the next look replaces it with what is there now.
   */
  async function refuse(why: Changed): Promise<never> {
    const message = invoicePushMessages.linkRefused(label, why);
    await runInDbContext(() => db.update(accountingEntityMappings).set({ ...touchInvoiceRow(), syncStatus: 'error', lastError: message })
      .where(and(
        eq(accountingEntityMappings.id, mappingId), eq(accountingEntityMappings.partnerId, partnerId),
        sql`${accountingEntityMappings.pushQuestion}->>'id' = ${question.id}`,
      )).returning({ id: accountingEntityMappings.id }));
    throw new AccountingInvoicePushError('question_stale', 409, message, { question });
  }
}

function changedSince(book: BookInvoice | null, chosen: AccountingFoundInvoice, now: AccountingFoundInvoice | null): Changed | null {
  if (!book || !now || book.gone) return 'gone';
  if (now.role !== 'candidate') return 'other_customer';
  return now.number !== chosen.number || now.total !== chosen.total || now.currency !== chosen.currency || !now.canLink ? 'changed' : null;
}
