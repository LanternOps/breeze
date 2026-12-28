/**
 * Invoice lifecycle events. **Nothing reads them, so nothing is stored.**
 *
 * They used to go to the Redis queue `invoice-events`. It never had a worker,
 * so every job stayed in Redis for good; `jobs/retiredQueues.ts` empties it. The
 * same is true of `quoteEvents.ts`, `catalogEvents.ts`, `agreementEvents.ts` and
 * `timeEntryEvents.ts`.
 *
 * The calls stay where the change is final, which is where a first reader (a
 * webhook, a notification) connects. It should write a row in the caller's
 * transaction and deliver from that, not from a queue job.
 */
export type InvoiceEvent =
  | {
      type: 'invoice.issued' | 'invoice.sent' | 'invoice.viewed' | 'invoice.overdue' | 'invoice.paid' | 'invoice.voided';
      invoiceId: string;
      orgId: string;
      partnerId: string;
      /** Null for system/background actors (e.g. contract worker). */
      actorUserId?: string | null;
    }
  | {
      type: 'payment.recorded' | 'payment.voided';
      invoiceId: string;
      orgId: string;
      partnerId: string;
      paymentId: string;
      /** Null for system/background actors (e.g. contract worker). */
      actorUserId?: string | null;
    }
  | {
      // payment.failed can fire BEFORE any invoice_payments row exists (a Stripe
      // charge that we terminally reject pre-write), so paymentId is optional —
      // the event still carries the real invoice/org/partner context.
      type: 'payment.failed';
      invoiceId: string;
      orgId: string;
      partnerId: string;
      paymentId?: string;
      actorUserId?: string | null;
    };

export async function emitInvoiceEvent(_event: InvoiceEvent): Promise<void> {}
