/**
 * Operator-visible text of the invoice push/void coordinator
 * (`accountingInvoicePush.ts`), labelled by the provider's display name
 * (`accountingProviderDisplayName`) — Xero W04, W01d deferral R3. With the
 * label 'QuickBooks' every string is byte-identical to the literal it
 * replaced; accountingInvoicePushMessages.test.ts pins each one.
 */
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
  // --- #15344: an earlier try was never confirmed, and Breeze cannot tell for certain what it did ---
  numberInUse: (label: string, number: string) =>
    `${label} already uses the number ${number} for another invoice, and Breeze could not confirm whether an earlier try reached ${label}. Look for this invoice in ${label}; if it is not there, push it again.`,
  pushUnclear: (label: string, number: string) =>
    `${label} has an invoice that may be this one, but its number or its amount is not the same, so Breeze did not link it. Compare it with invoice ${number}. If it is this invoice, correct it in ${label} and push again. If it is another one, push again to create this invoice.`,
  notFound: (label: string, number: string) =>
    `Breeze could not find this invoice in ${label}, and could not confirm whether an earlier try created it. Look for invoice ${number} in ${label}; if it is not there, push it again.`,
  gaveUpPush: (label: string) =>
    `Breeze could not confirm within 7 days that this invoice is in ${label}, and stopped trying. Look for it in ${label}; if it is not there, push it again.`,
  voidUnclear: (label: string, number: string) =>
    `Breeze could not tell for certain whether this invoice is in ${label}, so it did not void anything there. Look for invoice ${number} in ${label} and void it there if you find it.`,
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

/**
 * Did Breeze already ask a person to look for this invoice in the books? The next
 * push of that one invoice by hand is then the answer.
 */
export function askedAPerson(lastError: string | null | undefined, label: string, number: string): boolean {
  if (!lastError) return false;
  const m = invoicePushMessages;
  return [m.numberInUse(label, number), m.pushUnclear(label, number), m.notFound(label, number)].includes(lastError)
    || lastError.startsWith(m.gaveUpPush(label));
}
