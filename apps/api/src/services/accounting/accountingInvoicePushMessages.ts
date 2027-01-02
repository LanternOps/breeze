import type { AccountingFoundInvoice, AccountingPushQuestionFacts } from '@breeze/shared';

/**
 * Operator-visible text of the invoice push/void coordinator
 * (`accountingInvoicePush.ts`), labelled by the provider's display name
 * (`accountingProviderDisplayName`) — Xero W04, W01d deferral R3. With the
 * label 'QuickBooks' every string is byte-identical to the literal it
 * replaced; accountingInvoicePushMessages.test.ts pins each one.
 */
const one = (f: AccountingFoundInvoice) =>
  `${f.number ?? 'no number'}, ${[f.total ?? '?', f.currency].filter(Boolean).join(' ')}${f.date ? `, ${f.date}` : ''}`;
const foundList = (q: AccountingPushQuestionFacts) => q.found.filter((f) => f.role === 'candidate').map(one).join('; ');
const numberTaken = (label: string, q: AccountingPushQuestionFacts) => (q.found.some((f) => f.role === 'other_customer')
  ? `Invoice ${q.number} in ${label} belongs to another customer.` : `Invoice ${q.number} in ${label} is another invoice.`);
const mayBeThere = (q: AccountingPushQuestionFacts) => (q.found.some((f) => f.role === 'candidate')
  ? `This invoice may be there under another number (${foundList(q)}).` : 'This invoice may be there under another number.');

/** Xero: the invoice carries this invoice's own reference, but another contact. */
const onAnotherCustomer = (q: AccountingPushQuestionFacts) => q.kind === 'differs' && !q.found.some((f) => f.role === 'candidate');
const ownInvoiceElsewhere = (label: string, q: AccountingPushQuestionFacts) =>
  `${label} has this invoice (${q.found.map(one).join('; ')}), but it belongs to another customer there.`;

export const invoicePushMessages = {
  notPushable: (label: string) =>
    `Invoice must be issued and not void before it can be pushed to ${label}`,
  remoteDeleted: (label: string) =>
    `${label} reports this invoice as deleted — pushing again would create a duplicate. Resolve it in ${label}, or unlink and re-map the invoice, before pushing again.`,
  customerNotMapped: (label: string) =>
    `This organization is not mapped to a ${label} customer yet — confirm or create a mapping first`,
  customerCurrencyMismatch: (label: string, remoteCurrency: string, invoiceCurrency: string) =>
    `The ${label} customer for this organization is stamped in ${remoteCurrency}, which does not match this invoice's ${invoiceCurrency} currency`,
  customerSyncNoRemoteId: (label: string) =>
    `${label} customer sync did not return a remote id`,
  concurrentSync: (label: string) =>
    `A concurrent ${label} sync for this invoice is already in progress; retry shortly`,
  persistNoRow: (label: string, mappingId: string) =>
    `persistInvoiceRemoteRef matched no accounting_entity_mappings row (id=${mappingId}); refusing to lose the ${label} sync result`,
  recordFailed: (label: string, remoteId: string) =>
    `${label} accepted the invoice sync (remote id ${remoteId}) but Breeze failed to record it — do not retry; contact support to reconcile`,
  voidPushInFlight: (label: string) =>
    `A ${label} push for this invoice is still in flight; the void will be retried once it completes`,
  // --- #15344: Breeze cannot tell for certain whether the invoice is there already ---
  /** Kept on the row next to the question itself; the invoice page words the question from its facts. */
  question: (label: string, q: AccountingPushQuestionFacts) => {
    const end = `Nothing was sent. Open the invoice in Breeze to choose what to do.`;
    switch (q.kind) {
      case 'differs': if (onAnotherCustomer(q)) return `${ownInvoiceElsewhere(label, q)} Correct the customer there, or link this organization to that customer in Breeze, then look for the invoice again.`;
        return `${label} has an invoice ${q.number} for this customer, but its amount or its currency is not the same (${foundList(q)}). ${end}`;
      case 'several': return `${label} has more than one invoice ${q.number} for this customer (${foundList(q)}). ${end}`;
      case 'taken': return `${numberTaken(label, q)} ${mayBeThere(q)} ${end}`;
      case 'other_number': return `${mayBeThere(q)} ${end}`;
      case 'absent': return `Breeze could not find this invoice in ${label}, and could not confirm whether an earlier try created it. ${end}`;
    }
  },
  questionStale: (label: string) =>
    `This question was answered already, or the invoice in ${label} changed since. Nothing was sent. If it is not synced yet, look for it again.`,
  linkRefused: (label: string, why: 'gone' | 'other_customer' | 'other_invoice' | 'changed') =>
    `Breeze did not link the invoice: in ${label} it ${({
      gone: 'was voided or deleted', other_customer: 'belongs to another customer now', other_invoice: 'is linked to another Breeze invoice',
      changed: 'has another number, amount or currency now',
    } as const)[why]}. Look for the invoice again.`,
  linkUnread: (label: string, fault: string) =>
    `Breeze could not read the invoice in ${label}${fault}, so it did not link it. Try again.`,
  notVisible: (label: string) =>
    `${label} says that the number of this invoice is in use, but does not show that invoice yet. It may be this one, from an earlier try. Try again in a few minutes.`,
  gaveUpPush: (label: string) =>
    `Breeze could not confirm within 7 days that this invoice is in ${label}, and stopped trying. Look for it in ${label}; if it is not there, push it again.`,
  voidUnclear: (label: string, q: AccountingPushQuestionFacts) => {
    const check = `If it is this invoice, void it there.`;
    if (q.kind === 'taken') return `Breeze did not void anything in ${label}. ${numberTaken(label, q)} ${mayBeThere(q)} ${check}`;
    if (q.kind === 'other_number') return `Breeze did not void anything in ${label}. ${mayBeThere(q)} ${check}`;
    if (q.kind === 'several') return `Breeze did not void anything in ${label}. It has more than one invoice ${q.number} for this customer (${foundList(q)}). If one of them is this invoice, void it there.`;
    return `Breeze did not void anything in ${label}. It has an invoice ${q.number} for this customer, but not with the same money (${foundList(q)}). ${check}`;
  },
  voidNoCustomer: (label: string) =>
    `Breeze did not void anything in ${label}, because this organization is not linked to a ${label} customer any more. If an earlier try created this invoice there, void it there.`,
  voidNotVisible: (label: string) =>
    `${label} does not show this invoice yet, and an earlier try may still have created it; the void waits`,
  // --- Xero W04 refusals (terminal; see accountingInvoicePush.ts `invoicePushRefusal`) ---
  remoteMissing: (label: string) =>
    `The ${label} invoice for this invoice no longer exists or was voided there — pushing again cannot restore it. Check the invoice in ${label}; to send it again, void and re-issue it in Breeze.`,
  remoteAmbiguous: (label: string) =>
    `${label} holds more than one invoice for this Breeze invoice — void or delete the extra one in ${label}, then push again`,
  remoteLocked: (label: string) =>
    `${label} will not update this invoice because a payment or credit is applied to it there, and its amounts differ from Breeze — remove or unapply it in ${label}, then push again`,
} as const;
