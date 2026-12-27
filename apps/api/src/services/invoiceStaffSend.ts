import { eq } from 'drizzle-orm';
import { db } from '../db';
import { invoices } from '../db/schema';
import { returnMailToPass, takeMailFromPass } from './contractAutoIssue';
import { EmailNotDeliveredError } from './emailSendOutcome';
import { requireOrgAccess } from './invoiceService';
import { InvoiceServiceError, type InvoiceActor } from './invoiceTypes';
import { captureException } from './sentry';

/**
 * One email for one press: before staff email an invoice that Breeze still owes
 * the client itself (an auto-issue contract, services/contractAutoIssue.ts), the
 * pass hands it over. What staff see when their email does not go out:
 *   refused      nothing was sent, and whether Breeze goes on trying
 *   unconfirmed  the client may have it; Breeze does not send another one
 */
export async function sendInsteadOfPass<T extends { refused?: boolean }>(
  invoiceId: string, actor: InvoiceActor, send: () => Promise<T>,
): Promise<T> {
  // The hand-over writes in system scope, so the caller's own access comes first.
  const [invoice] = await db.select({ orgId: invoices.orgId }).from(invoices).where(eq(invoices.id, invoiceId)).limit(1);
  if (!invoice) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
  requireOrgAccess(actor, invoice.orgId);

  const taken = await takeMailFromPass(invoiceId);
  if (taken === 'leaving') {
    throw new InvoiceServiceError('Breeze is emailing this invoice right now. Nothing was sent again. Look again in a minute.', 409, 'EMAIL_IN_PROGRESS');
  }
  let result: T;
  try {
    result = await send();
  } catch (err) {
    const mail = err instanceof EmailNotDeliveredError ? err : null;
    // Everything but an email that may have arrived: the invoice must not end without one.
    if (taken && (!mail || mail.refused)) await returnMailToPass(taken.periodId);
    if (!mail) throw err;
    captureException(mail);
    if (mail.refused) {
      throw taken
        ? new InvoiceServiceError('The mail server refused the email. Nothing was sent. Breeze goes on trying to email it to the billing contact.', 409, 'EMAIL_REFUSED_RETRYING')
        : new InvoiceServiceError('The mail server refused the email. Nothing was sent.', 409, 'EMAIL_REFUSED');
    }
    throw new InvoiceServiceError('The mail server did not confirm the email. The client may have received it, so check before you send it again.', 500, 'EMAIL_UNCONFIRMED');
  }
  if (taken && result.refused) await returnMailToPass(taken.periodId);
  return result;
}
