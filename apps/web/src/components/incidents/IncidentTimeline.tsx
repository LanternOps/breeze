import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { entryAuthor, entrySummary, hasContent, type TimelineEntry } from './incidentRecord';

/** What happened, in the order it happened: the steps, and the notes people wrote. */
export function IncidentTimeline({ entries }: { entries: readonly TimelineEntry[] }) {
  const { t } = useTranslation('common');
  const shown = entries.filter(hasContent);
  if (shown.length === 0) {
    return <p className="py-4 text-sm text-muted-foreground">{t('longTail.incidents.IncidentDetailPage.timeline.empty')}</p>;
  }

  return (
    <div className="relative pl-6">
      <div className="absolute bottom-1 left-2.5 top-1 w-px bg-border" />
      <ol className="space-y-6">
        {shown.map((entry, i) => {
          const author = entryAuthor(t, entry);
          return (
            <li key={i} className="relative" data-testid="incident-timeline-entry">
              <div className="absolute -left-6 top-1.5 h-2 w-2 rounded-full bg-primary ring-2 ring-background" />
              {entry.type === 'note' && (
                <p className="text-xs font-semibold text-muted-foreground">{t('longTail.incidents.IncidentDetailPage.note.kind')}</p>
              )}
              <p className="whitespace-pre-wrap break-words text-sm text-foreground">{entrySummary(t, entry)}</p>
              <p className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                <span>{formatDateTime(entry.at)}</span>
                {author && (
                  <>
                    <span aria-hidden="true">&middot;</span>
                    <span>{author}</span>
                  </>
                )}
              </p>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
