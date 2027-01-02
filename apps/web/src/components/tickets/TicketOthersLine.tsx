import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatDateTime, formatTime } from '../../lib/dateTimeFormat';
import { useTicketSessionStore } from '../../stores/ticketSessionStore';
import { localDayOf } from '../time/timeEntryDay';

/**
 * Above the reply box: another person answered, or changed the status, since
 * this person began to write (#14905). Mounted before it has words, so that
 * they are read out, once and without moving the focus.
 */
export default function TicketOthersLine({ ticketId, shown }: { ticketId: string; shown: boolean }) {
  const { t } = useTranslation('tickets');
  const news = useTicketSessionStore((s) => s.othersNews[ticketId]);
  const at = news?.answer && new Date(news.answer.at);
  const time = at && (localDayOf(at) === localDayOf(new Date()) ? formatTime(at, { timeStyle: 'short' }) : formatDateTime(at, { dateStyle: 'medium', timeStyle: 'short' }));
  return (
    <div role="status" className="text-xs font-medium text-warning-ink [&:not(:empty)]:mb-2" data-testid="ticket-composer-others">
      {shown && news && (
        <p className="break-words">
          {news.answer && (news.answer.name
            ? t('ticketComposer.others.answered', { name: news.answer.name, time })
            : t('ticketComposer.others.answeredUnnamed', { time }))}
          {news.answer && news.status && ' '}
          {news.status && t('ticketComposer.others.status', { status: news.status.name || t(/* i18n-dynamic */ `ticketWorkbench.status.${news.status.status}`) })}
        </p>
      )}
    </div>
  );
}
