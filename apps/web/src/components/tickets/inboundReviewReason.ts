import type { TFunction } from 'i18next';

const ATTACHMENTS_LEFT = ' Its attachments are still in the mailbox.';

/**
 * Why an inbound email is held, in the reader's words. The server stores fixed
 * English texts (apps/api services/inboundEmail/inboundEmailService.ts and
 * intakeRun.ts, ticketMailbox/normalizeGraphMessage.ts), but also the message of
 * any exception: what is not known here is never shown.
 */
export function inboundReviewReason(
  t: TFunction<'tickets'>,
  { parseStatus, error }: { parseStatus: 'quarantined' | 'failed'; error: string | null },
): string {
  if (parseStatus === 'quarantined') {
    // No text is stored when no rule gave a customer. That does not say that the sender
    // is unknown: a contact does not count where the check did not prove the address.
    if (error === null) return t('tickets:inboundReviewQueue.reason.unknownSender');
    if (error.startsWith('unverified sender (SPF/DKIM/DMARC)')) {
      if (error.includes('dmarc=fail')) return t('tickets:inboundReviewQueue.reason.checkFailed');
      if (error.includes('verdict is not for the From domain')) return t('tickets:inboundReviewQueue.reason.otherDomain');
      if (error.includes('queued before the From-domain check')) return t('tickets:inboundReviewQueue.reason.beforeCheck');
      return t('tickets:inboundReviewQueue.reason.notVerified');
    }
    return t('tickets:inboundReviewQueue.reason.notProcessed');
  }

  const hours = error?.match(/^Not processed within (\d+) hours\./)?.[1];
  const known = hours
    ? t('tickets:inboundReviewQueue.reason.tooOld', { hours })
    : error?.startsWith('Processing did not finish after several attempts.')
      ? t('tickets:inboundReviewQueue.reason.tooManyAttempts')
      : error?.startsWith('Its mailbox was disconnected or connected again before this email was processed.')
        ? t('tickets:inboundReviewQueue.reason.mailboxChanged')
        : null;
  if (!known) return t('tickets:inboundReviewQueue.reason.notProcessed');
  return error?.endsWith(ATTACHMENTS_LEFT) ? `${known} ${t('tickets:inboundReviewQueue.reason.attachmentsLeft')}` : known;
}
