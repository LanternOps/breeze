import { and, eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext, withDbTransaction } from '../db';
import { quotes } from '../db/schema/quotes';
import { invoices } from '../db/schema/invoices';
import { contracts } from '../db/schema/contracts';
import { organizations, partners } from '../db/schema/orgs';
import { getEmailService, buildQuoteOutcomeTemplate } from './email';
import { resolveCreatorNotifyEmail } from './documentCreatorRecipient';
import { PERMISSIONS } from './permissions';
import { emitQuoteEvent } from './quoteEvents';
import { captureException } from './sentry';

/**
 * Close the loop on a quote outcome (2026-08-21 decline-completion spec §A):
 * email the MSP tech who created the quote — before this, both outcomes were
 * silent (the decline handler wrote the row and returned, and `decline_reason`
 * was write-only). Also calls the quote.accepted / quote.declined event
 * (`quoteEvents.ts`; nothing reads it yet).
 *
 * `source` keeps the attribution honest: 'customer' renders "<Org> has
 * declined…"; 'msp' (a tech marking their own quote declined — the AI tool or
 * an internal route) must NOT be misattributed to the customer, so it emits
 * the bus event but sends no email (the actor already knows — they did it).
 *
 * Recipient: the quote creator's email while they could still open the quote
 * (resolveCreatorNotifyEmail); otherwise the partner billing email.
 * Callers dispatch this UNAWAITED (post-commit, fire-and-forget) — failures
 * are logged + captured, never surfaced to the customer whose accept/decline
 * already committed. The DB reads run in a short system context; the SMTP
 * send happens AFTER that context closes, so no pooled connection is pinned
 * across the network call (#1105 class).
 */
export async function notifyQuoteOutcome(input: {
  quoteId: string;
  outcome: 'accepted' | 'declined';
  source: 'customer' | 'msp';
  signerName?: string | null;
  /** Rides onto the bus event so an integration can distinguish an
   *  MSP-recorded acceptance (spec 2026-09-21 §5). */
  origin?: 'customer' | 'on_behalf';
  actorUserId?: string | null;
}): Promise<void> {
  try {
    // Phase 1 — everything that touches the database, in one short context.
    const prepared = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      const [q] = await db.select({
        quoteNumber: quotes.quoteNumber, orgId: quotes.orgId, partnerId: quotes.partnerId,
        siteId: quotes.siteId, createdBy: quotes.createdBy, declineReason: quotes.declineReason,
        convertedInvoiceId: quotes.convertedInvoiceId,
      }).from(quotes).where(eq(quotes.id, input.quoteId)).limit(1);
      if (!q) return null;

      await emitQuoteEvent({
        type: input.outcome === 'accepted' ? 'quote.accepted' : 'quote.declined',
        quoteId: input.quoteId, orgId: q.orgId, partnerId: q.partnerId,
        ...(input.origin ? { origin: input.origin } : {}),
        ...(input.actorUserId !== undefined ? { actorUserId: input.actorUserId } : {}),
      });
      if (input.source !== 'customer') return null; // event only — no email for a self-inflicted outcome

      // Creator first, but only while they could still open this quote (active,
      // still on this partner with access to its org); otherwise, or when the
      // quote was system-created, the partner billing inbox.
      let recipient = await resolveCreatorNotifyEmail({
        userId: q.createdBy, partnerId: q.partnerId, orgId: q.orgId, siteId: q.siteId,
        permission: PERMISSIONS.QUOTES_READ, scopes: ['partner'],
      });
      const [partner] = await db.select({ billingEmail: partners.billingEmail }).from(partners).where(eq(partners.id, q.partnerId)).limit(1);
      recipient = recipient || partner?.billingEmail?.trim() || null;
      if (!recipient) {
        console.warn('[quoteOutcomeNotify] no recipient for quote outcome', { quoteId: input.quoteId, outcome: input.outcome });
        return null;
      }

      const [org] = await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, q.orgId)).limit(1);
      let invoiceNumber: string | null = null;
      if (input.outcome === 'accepted' && q.convertedInvoiceId) {
        const [inv] = await db.select({ invoiceNumber: invoices.invoiceNumber }).from(invoices).where(eq(invoices.id, q.convertedInvoiceId)).limit(1);
        invoiceNumber = inv?.invoiceNumber ?? null;
      }
      // #10361: the draft contracts this accept created. System context, so the
      // org predicate is explicit; the composite FK already pins them to q.orgId.
      // An extra line, not the point of the email: a failed count is reported
      // and the line omitted, never the accept notification itself.
      let draftContractCount = 0;
      if (input.outcome === 'accepted') {
        try {
          const drafts = await withDbTransaction(() => db.select({ id: contracts.id }).from(contracts).where(and(
            eq(contracts.sourceQuoteId, input.quoteId),
            eq(contracts.orgId, q.orgId),
            eq(contracts.status, 'draft'),
          )));
          draftContractCount = drafts.length;
        } catch (err) {
          console.error('[quoteOutcomeNotify] draft-contract count failed', { quoteId: input.quoteId }, err instanceof Error ? err.message : err);
          captureException(err instanceof Error ? err : new Error(String(err)));
        }
      }
      return { recipient, quoteNumber: q.quoteNumber ?? 'Quote', orgName: org?.name ?? 'A customer', declineReason: q.declineReason, invoiceNumber, draftContractCount };
    }));
    if (!prepared) return;

    // Phase 2 — the SMTP round trip, with no DB context (and no pooled
    // connection) held open underneath it.
    const emailService = getEmailService();
    if (!emailService) return;

    // Deep link into the web app; omitted when no app base is configured.
    const webBase = (process.env.PUBLIC_APP_URL || process.env.DASHBOARD_URL || '').replace(/\/+$/, '');
    const quoteUrl = webBase ? `${webBase}/billing/quotes/${input.quoteId}` : null;

    const template = buildQuoteOutcomeTemplate({
      outcome: input.outcome,
      quoteNumber: prepared.quoteNumber,
      orgName: prepared.orgName,
      signerName: input.signerName ?? null,
      declineReason: input.outcome === 'declined' ? prepared.declineReason : null,
      invoiceNumber: prepared.invoiceNumber,
      draftContractCount: prepared.draftContractCount,
      quoteUrl,
    });
    // The INTERNAL notification to the MSP tech who sent the quote, not the
    // customer-facing quote itself (spec §8.2) — platform sender.
    await emailService.sendEmail({
      to: prepared.recipient,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'staff.quote_outcome',
    });
  } catch (err) {
    console.error('[quoteOutcomeNotify] failed', { quoteId: input.quoteId, outcome: input.outcome }, err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}
