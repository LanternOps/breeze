import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatDateTime, formatTime } from '../../lib/dateTimeFormat';
import { useTicketSessionStore } from '../../stores/ticketSessionStore';
import { localDayOf } from '../time/timeEntryDay';
import { ticketStatusName } from './ticketStatusName';
import type { TicketStatus } from './ticketConfig';

/**
 * Above the reply box: another person answered, the customer wrote, or the
 * status was changed, since this person began to write (#14905). Mounted before it has words, so that
 * they are read out, once and without moving the focus.
 */
const timeOf = (iso: string) => {
  const at = new Date(iso);
  return localDayOf(at) === localDayOf(new Date()) ? formatTime(at, { timeStyle: 'short' }) : formatDateTime(at, { dateStyle: 'medium', timeStyle: 'short' });
};

export default function TicketOthersLine({ ticketId, shown }: { ticketId: string; shown: boolean }) {
  const { t } = useTranslation('tickets');
  const news = useTicketSessionStore((s) => s.othersNews[ticketId]);
  return (
    <div role="status" className="text-xs font-medium text-warning-ink [&:not(:empty)]:mb-2" data-testid="ticket-composer-others">
      {shown && news && (
        <p className="break-words">
          {news.answer && (news.answer.name
            ? t('ticketComposer.others.answered', { name: news.answer.name, time: timeOf(news.answer.at) })
            : t('ticketComposer.others.answeredUnnamed', { time: timeOf(news.answer.at) }))}
          {news.answer && news.customer && ' '}
          {news.customer && t('ticketComposer.others.customerWrote', { time: timeOf(news.customer.at) })}
          {(news.answer || news.customer) && news.status && ' '}
          {news.status && t('ticketComposer.others.status', { status: ticketStatusName(t, news.status.status as TicketStatus, news.status.name) })}
        </p>
      )}
    </div>
  );
}
