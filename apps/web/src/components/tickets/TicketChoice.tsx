import { useEffect, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';

export interface ChosenTicket {
  id: string;
  internalNumber: string | null;
  subject: string;
  orgName?: string | null;
}

const SEARCH_DEBOUNCE_MS = 300;
const RESULT_LIMIT = 10;

/** Find one ticket by number or subject, across the organizations the person can reach. */
export default function TicketChoice({ value, onChange, testId, labelId, describedBy }: {
  value: ChosenTicket | null;
  onChange: (ticket: ChosenTicket | null) => void;
  /** `<testId>-search`, `-result-<id>`, `-picked`, `-change`. */
  testId: string;
  labelId: string;
  /** Id of the message that says the choice is missing; set only while it shows. */
  describedBy?: string;
}) {
  const { t } = useTranslation('tickets');
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ChosenTicket[]>([]);
  const [state, setState] = useState<'idle' | 'searching' | 'done' | 'failed'>('idle');

  useEffect(() => {
    const q = query.trim();
    setHits([]);
    if (!q || value) { setState('idle'); return; }
    let cancelled = false;
    setState('searching');
    const timer = setTimeout(() => {
      void fetchWithAuth(`/tickets?${new URLSearchParams({ search: q, limit: String(RESULT_LIMIT) })}`, { skipOrgIdInjection: true })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
        .then((body: { data?: ChosenTicket[] } | null) => {
          if (cancelled) return;
          if (!Array.isArray(body?.data)) { setState('failed'); return; }
          setHits(body.data);
          setState('done');
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, value]);

  if (value) {
    return (
      <div className="flex items-center gap-2 rounded-md border bg-background px-2 py-1 text-xs" data-testid={`${testId}-picked`}>
        <span className="min-w-0 flex-1 truncate">
          <span className="font-mono">{value.internalNumber ?? '·'}</span> {value.subject}
          {value.orgName && <span className="text-muted-foreground"> · {value.orgName}</span>}
        </span>
        <button
          type="button"
          onClick={() => { setQuery(''); onChange(null); }}
          className="shrink-0 rounded px-1 py-0.5 hover:bg-muted"
          data-testid={`${testId}-change`}
        >
          {t('ticketLinks.changePick')}
        </button>
      </div>
    );
  }
  return (
    <div>
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t('ticketLinks.searchPlaceholder')}
        aria-labelledby={labelId}
        aria-invalid={describedBy ? true : undefined}
        aria-describedby={describedBy}
        className="w-full rounded-md border bg-background px-2 py-1 text-xs"
        data-testid={`${testId}-search`}
      />
      <div role="status" className="text-xs text-muted-foreground">
        {state === 'searching' && t('ticketLinks.searching')}
        {state === 'failed' && <span className="text-destructive-ink" data-testid={`${testId}-search-error`}>{t('ticketLinks.searchFailed')}</span>}
        {state === 'done' && hits.length === 0 && <span data-testid={`${testId}-no-results`}>{t('ticketLinks.noResults')}</span>}
      </div>
      {hits.length > 0 && (
        <ul className="mt-1 max-h-56 divide-y overflow-y-auto rounded-md border bg-background">
          {hits.map((hit) => (
            <li key={hit.id}>
              <button
                type="button"
                onClick={() => onChange(hit)}
                className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs hover:bg-muted"
                data-testid={`${testId}-result-${hit.id}`}
              >
                <span className="shrink-0 font-mono text-muted-foreground">{hit.internalNumber ?? '·'}</span>
                <span className="min-w-0 flex-1 truncate">{hit.subject}</span>
                {hit.orgName && <span className="max-w-[40%] shrink-0 truncate text-muted-foreground">{hit.orgName}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
