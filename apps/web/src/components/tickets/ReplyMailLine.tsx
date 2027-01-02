import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useEmailConfigured } from '@/lib/useEmailConfigured';
import { useAuthStore } from '@/stores/auth';
import { fetchInboundConfig } from '../settings/inboundEmailConfig';

interface ReplyMail {
  /** The email carries the whole reply. Settable through the API only. */
  wholeText: boolean;
  mailboxes: number;
}

// One read for several tickets, also when the answer is no: a technician without the
// right to read the setting does not ask again at every ticket. Any other failure is
// asked again, and after five minutes everything is: a mailbox may be connected meanwhile.
const KEPT_MS = 5 * 60_000;
let cached: { account: string | undefined; at: number; answer: Promise<ReplyMail | undefined> } | null = null;

function loadReplyMail(): Promise<ReplyMail | undefined> {
  const account = useAuthStore.getState().user?.id;
  if (!cached || cached.account !== account || Date.now() - cached.at > KEPT_MS) {
    const answer: Promise<ReplyMail | undefined> = fetchInboundConfig().then(
      (inbound) => ({ wholeText: inbound.fullMessageReply === true, mailboxes: inbound.connectedMailboxCount ?? 0 }),
      (err: unknown) => {
        if ((err as { status?: number }).status !== 403 && cached?.answer === answer) cached = null;
        return undefined;
      },
    );
    cached = { account, at: Date.now(), answer };
  }
  return cached.answer;
}

/** Test helper: clears the module cache. */
export function resetReplyMailCache(): void {
  cached = null;
}

/**
 * How the customer learns of a public reply, in the words of what the server does
 * (ticketNotifyWorker, collectRequesterEmail): a notice without the text, unless
 * the partner sends whole replies; without a mail provider only a connected
 * Microsoft 365 mailbox can send. What is not known yet reads as the usual case.
 */
export default function ReplyMailLine({ name, hasPortalLogin = false }: { name: string; hasPortalLogin?: boolean }) {
  const { t } = useTranslation('tickets');
  const emailConfigured = useEmailConfigured();
  const [mail, setMail] = useState<ReplyMail | undefined>();
  useEffect(() => {
    let gone = false;
    void loadReplyMail().then((answer) => { if (!gone) setMail(answer); });
    return () => { gone = true; };
  }, []);

  const told = emailConfigured === false
    ? mail?.mailboxes === 0
      ? t('ticketComposer.replyMail.nothingSent')
      : t('ticketComposer.replyMail.mailboxOnly', { name })
    : mail?.wholeText
      // The count does not say the kind: a Microsoft 365 mailbox sends the notice, a Google one the text.
      ? mail.mailboxes === 0
        ? t('ticketComposer.replyMail.wholeText', { name })
        : t('ticketComposer.replyMail.someEmail', { name })
      : t('ticketComposer.replyMail.notice', { name });
  return <>{told}{hasPortalLogin && ` ${t('ticketComposer.replyMail.inPortal', { name })}`}</>;
}
