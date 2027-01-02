import { i18n } from '../../../lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { getQuote } from '../../../lib/api/quotes';
import { showToast } from '../../shared/Toast';
import { serverAhead } from '../shared/serverAhead';
import type { Quote } from './quoteTypes';

interface Said { type: 'success' | 'warning'; message: string }

const readQuote = async (id: string): Promise<{ quote: Quote; ahead: number } | null> => {
  try {
    const res = await getQuote(id);
    const ahead = serverAhead(res) ?? 0;
    const quote = res.ok ? ((await res.json()) as { data?: { quote?: Quote } } | null)?.data?.quote : undefined;
    return quote ? { quote, ahead } : null;
  } catch {
    return null;
  }
};

/** What became of a send that the server had nothing to cancel of. */
async function readFate(id: string, by: 'undo' | 'now'): Promise<Said | null> {
  const now = await readQuote(id);
  if (!now) return null;
  const { quote, ahead } = now;
  if (quote.status === 'draft' && !quote.sendScheduledAt) {
    return quote.sendEmailReason === 'schedule_failed'
      ? { type: 'warning', message: i18n.t('billing:quotes.detail.scheduledSendFailed') }
      : { type: 'success', message: i18n.t('billing:quotes.actions.undoSuccess') };
  }
  if (quote.status === 'draft' && Date.parse(quote.sendScheduledAt!) - ahead > Date.now()) {
    return { type: 'warning', message: by === 'undo' ? i18n.t('billing:quotes.actions.undoError') : i18n.t('billing:quotes.actions.sendNowCancelError') };
  }
  return by === 'undo'
    ? { type: 'warning', message: i18n.t('billing:quotes.actions.undoTooLate') }
    : { type: 'success', message: i18n.t('billing:quotes.actions.sendNowAlready') };
}

/**
 * The page of the quote was left before it could say what became of a
 * cancellation: a message, which outlives the page, says it with a link.
 */
export async function sayFateAway(id: string, by: 'undo' | 'now', lost: boolean): Promise<void> {
  const said = (lost ? null : await readFate(id, by))
    ?? { type: 'warning' as const, message: i18n.t('billing:quotes.actions.cancelNotKnownAway') };
  showToast({ ...said, action: { label: i18n.t('billing:quotes.actions.openQuote'), onClick: () => void navigateTo(`/billing/quotes/${id}`) } });
}
