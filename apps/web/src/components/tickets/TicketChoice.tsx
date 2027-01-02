import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import type { TicketStatus } from './ticketConfig';
import { ticketStatusName } from './ticketStatusName';

export interface ChosenTicket {
  id: string;
  internalNumber: string | null;
  subject: string;
  orgName?: string | null;
  status?: TicketStatus;
  statusName?: string | null;
}

const SEARCH_DEBOUNCE_MS = 300;
const RESULT_LIMIT = 10;

/** Says so when a ticket is resolved or closed; nothing for one still open. */
function ClosedMark({ ticket }: { ticket: ChosenTicket }) {
  const { t } = useTranslation('tickets');
  if (ticket.status !== 'closed' && ticket.status !== 'resolved') return null;
  return <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-muted-foreground">{ticketStatusName(t, ticket.status, ticket.statusName)}</span>;
}

/** Find one ticket by number or subject: in one organization, or across those the person can reach. */
export default function TicketChoice({ value, onChange, testId, labelId, describedBy, orgId = null }: {
  value: ChosenTicket | null;
  onChange: (ticket: ChosenTicket | null) => void;
  /** `<testId>-search`, `-result-<id>`, `-picked`, `-change`. */
  testId: string;
  labelId: string;
  /** Id of the message that says the choice is missing; set only while it shows. */
  describedBy?: string;
  /** Only this organization's tickets can be chosen. */
  orgId?: string | null;
}) {
  const { t } = useTranslation('tickets');
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ChosenTicket[]>([]);
  const [more, setMore] = useState(false);
  const [state, setState] = useState<'idle' | 'searching' | 'done' | 'failed'>('idle');

  // The pressed button goes with its press: the focus goes to what took its place. Not for a
  // value from outside, and not after a press that the form did not take.
  const changeRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const pressed = useRef<{ id: string | null } | null>(null);
  const choose = (ticket: ChosenTicket | null) => {
    pressed.current = { id: ticket?.id ?? null };
    onChange(ticket);
  };
  const valueId = value?.id ?? null;
  useLayoutEffect(() => {
    const press = pressed.current;
    pressed.current = null;
    if (press?.id !== valueId || document.activeElement !== document.body) return;
    (changeRef.current ?? searchRef.current)?.focus();
  }, [valueId]);

  useEffect(() => {
    const q = query.trim();
    setHits([]);
    if (!q || value) { setState('idle'); return; }
    let cancelled = false;
    setState('searching');
    const timer = setTimeout(() => {
      void fetchWithAuth(`/tickets?${new URLSearchParams({ search: q, limit: String(RESULT_LIMIT), ...(orgId ? { orgId } : {}) })}`, { skipOrgIdInjection: true })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
        .then((body: { data?: ChosenTicket[]; pagination?: { total?: number } } | null) => {
          if (cancelled) return;
          if (!Array.isArray(body?.data)) { setState('failed'); return; }
          setHits(body.data);
          setMore((body.pagination?.total ?? 0) > body.data.length);
          setState('done');
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, value, orgId]);

  if (value) {
    return (
      <div className="flex items-center gap-2 rounded-md border bg-background px-2 py-1 text-xs" data-testid={`${testId}-picked`}>
        <span className="min-w-0 flex-1 truncate">
          <span className="font-mono">{value.internalNumber ?? '·'}</span> {value.subject}
          {value.orgName && <span className="text-muted-foreground"> · {value.orgName}</span>}
        </span>
        <ClosedMark ticket={value} />
        <button
          type="button"
          ref={changeRef}
          onClick={() => { setQuery(''); choose(null); }}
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
        ref={searchRef}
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
        {state === 'done' && more && <span data-testid={`${testId}-first-matches`}>{t('ticketLinks.firstMatches', { shown: hits.length })}</span>}
      </div>
      {hits.length > 0 && (
        <ul className="mt-1 max-h-56 divide-y overflow-y-auto rounded-md border bg-background">
          {hits.map((hit) => (
            <li key={hit.id}>
              <button
                type="button"
                onClick={() => choose(hit)}
                className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs hover:bg-muted"
                data-testid={`${testId}-result-${hit.id}`}
              >
                <span className="shrink-0 font-mono text-muted-foreground">{hit.internalNumber ?? '·'}</span>
                <span className="min-w-0 flex-1 truncate">{hit.subject}</span>
                <ClosedMark ticket={hit} />
                {hit.orgName && <span className="max-w-[40%] shrink-0 truncate text-muted-foreground">{hit.orgName}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
