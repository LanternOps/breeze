import { useCallback, useMemo, useState, type ComponentProps } from 'react';
import type { TFunction } from 'i18next';
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { formatDate } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { secureExternalTicketUrl } from '../../lib/secureExternalTicketUrl';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { CHIP_TONE } from '../shared/chipTones';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter';
import { ObjectList, type ListColumn, type ListQueryState, type Page } from '../shared/list';
import { lastPage } from '../shared/list/ListPager';
import { parsePagedAnswer, type PagedAnswer } from '../shared/list/usePagedRead';
import { EmptyState, MissingValue, NoMatchState, readBody } from '../shared/states';
import { providerLabel, type PsaConnection } from './PsaConnectionList';

/**
 * A row of GET /psa/tickets (mapTicketRow in apps/api/src/routes/psa.ts): the
 * alert-ticket ledger. It has no synced PSA status (`status` is null until a
 * worker writes one, #9655) and no provider, alert title or device name, so
 * none of those are read here. Fields are loose because the API's states are
 * open-ended strings; an unrecognized value renders as itself.
 */
export type PsaTicket = {
  id: string;
  title?: string | null;
  connectionId?: string | null;
  alertId?: string | null;
  createState?: string | null;
  /** A person chose "Create anyway": an earlier request may have made a ticket. */
  createAnywayUsed?: boolean;
  externalTicketNumber?: string | null;
  externalTicketUrl?: string | null;
  syncedAt?: string | null;
  raw?: { externalTicketId?: string | null } | null;
};

/** The states the route takes as a filter (PSA_MAPPING_CREATE_STATES); it refuses any other word. */
const CREATE_STATES = [
  'never_attempted', 'create_in_flight', 'created', 'create_outcome_unknown', 'rejected', 'failed', 'needs_attention',
  'handled', 'skipped_no_company', 'skipped_ambiguous_company', 'skipped_resolved_before_create',
] as const;
const STATE_VALUES = { createState: CREATE_STATES };

const createStateTone = (state: string | null | undefined): string => {
  switch (state) {
    case 'created':
      return CHIP_TONE.success;
    case 'failed':
    case 'rejected':
      return CHIP_TONE.danger;
    case 'needs_attention':
    case 'create_outcome_unknown':
      return CHIP_TONE.warning;
    default:
      return CHIP_TONE.neutral;
  }
};

const createStateLabel = (t: TFunction, state: string): string =>
  t(/* i18n-dynamic */ `longTail.psa.PsaAlertTicketingActivity.states.${state}`, { defaultValue: state });

/**
 * The words for a row with no ticket in the PSA. The API's `title` is then only
 * our own row id. States whose outcome is open do not claim "not created".
 */
const missingTicketKey = ({ createState, createAnywayUsed }: PsaTicket): string => {
  // A request before "Create anyway" may have made a ticket, whatever happened since.
  if (createAnywayUsed) return 'noTicketNumber';
  switch (createState) {
    case 'failed':
    case 'rejected':
    case 'skipped_no_company':
    case 'skipped_ambiguous_company':
    case 'skipped_resolved_before_create':
      return 'notCreated';
    case 'never_attempted':
      return 'notCreatedYet';
    default:
      return 'noTicketNumber';
  }
};

/** The ticket's own number in the outside system, or null: then it was never made there, or nobody knows. */
const externalNumber = (ticket: PsaTicket) => ticket.externalTicketNumber || ticket.raw?.externalTicketId || null;

/** The name of a row: its number, or what is known instead of one. */
const ticketName = (t: TFunction, ticket: PsaTicket): string =>
  externalNumber(ticket) ?? t(/* i18n-dynamic */ `longTail.psa.PsaTicketList.${missingTicketKey(ticket)}`);

/** `counts` holds every state that has tickets, whatever the status filter says. */
type TicketsAnswer = PagedAnswer<PsaTicket> & { counts?: Record<string, number> };
type TicketsPage = Page<PsaTicket> & { total: number; counts?: Record<string, number> };
type TicketQuery = { page: number; pageSize: number; createState: string | null };

/** GET /psa/tickets answers this many rows at most; the list also offers 200 a page. */
const MAX_LIMIT = 100;

async function readTickets({ page, pageSize, createState }: TicketQuery, signal: AbortSignal): Promise<TicketsPage> {
  const parts = Math.ceil(pageSize / MAX_LIMIT);
  const limit = pageSize / parts;
  const read = async (serverPage: number) => {
    const query = new URLSearchParams({ page: String(serverPage), limit: String(limit), includeCounts: 'true' });
    if (createState !== null) query.set('createState', createState);
    const answer = parsePagedAnswer<TicketsAnswer>(await readBody<unknown>(await fetchWithAuth(`/psa/tickets?${query}`, { signal })));
    if (answer === null) throw new Error('psa tickets: the answer has no list or no total');
    return answer;
  };
  const first = await read((page - 1) * parts + 1);
  const rows = new Map(first.data.map((ticket) => [ticket.id, ticket]));
  for (let part = 2; part <= parts && first.data.length === limit; part += 1) {
    signal.throwIfAborted();
    // By id: a ticket that was updated between the two requests can be in both.
    for (const ticket of (await read((page - 1) * parts + part)).data) rows.set(ticket.id, ticket);
  }
  return { rows: [...rows.values()], total: first.pagination.total, counts: first.counts };
}

/** One page of tickets. When the list became shorter than the page asked for: its last page, which the pager moves to. */
async function loadTickets(query: TicketQuery, signal: AbortSignal): Promise<TicketsPage> {
  const answer = await readTickets(query, signal);
  if (answer.rows.length > 0 || answer.total === 0 || query.page === 1) return answer;
  signal.throwIfAborted();
  return readTickets({ ...query, page: Math.min(query.page - 1, lastPage(answer.total, query.pageSize)) }, signal);
}

const toServerQuery = ({ page, pageSize, filter }: ListQueryState): TicketQuery => ({ page, pageSize, createState: valueOfField(filter, 'createState') });
const getRowId = (ticket: PsaTicket) => ticket.id;
const DEFAULT_COLUMNS = ['ticket', 'provider', 'status', 'alert', 'updated'];

function columnsOf(t: TFunction, providerOf: (ticket: PsaTicket) => string | undefined): ListColumn<PsaTicket>[] {
  const columns: ListColumn<PsaTicket>[] = [
    {
      id: 'ticket', label: t('longTail.psa.PsaTicketList.headers.ticket'), locked: true, card: 'title',
      cell: (ticket) => {
        const number = externalNumber(ticket);
        const href = secureExternalTicketUrl(ticket.externalTicketUrl);
        return (
          <span className="flex min-w-0 flex-col font-medium">
            {number && href ? (
              <a href={href} target="_blank" rel="noopener noreferrer" className={`${ENTITY_LINK_CLASS} inline-flex w-fit items-center gap-1`}>
                <span className="break-all">{number}</span>
                <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
              </a>
            ) : (
              <span className="break-all">{ticketName(t, ticket)}</span>
            )}
            {/* Without a ticket in the PSA the title is only our own row id. */}
            {number && ticket.title && <span className="break-words text-xs font-normal text-muted-foreground">{ticket.title}</span>}
          </span>
        );
      },
    },
    {
      id: 'provider', label: t('longTail.psa.PsaConnectionList.headers.provider'),
      cell: (ticket) => providerOf(ticket) ?? <MissingValue reason="unknown" />,
    },
    {
      id: 'status', label: t('common:labels.status'),
      cell: (ticket) => (
        <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${createStateTone(ticket.createState)}`}>
          {ticket.createState ? createStateLabel(t, ticket.createState) : t('common:states.unknown')}
        </span>
      ),
    },
    {
      id: 'alert', label: t('longTail.psa.PsaTicketList.headers.linkedAlert'),
      cell: (ticket) => (ticket.alertId ? (
        <a href={`/alerts/${ticket.alertId}`} className={ENTITY_LINK_CLASS}>{t('longTail.psa.PsaAlertTicketingActivity.viewAlert')}</a>
      ) : (
        <span className="text-muted-foreground">{t('longTail.psa.PsaTicketList.unlinked')}</span>
      )),
    },
    {
      id: 'updated', label: t('longTail.psa.PsaTicketList.headers.updated'),
      cell: (ticket) => (ticket.syncedAt ? formatDate(ticket.syncedAt) : <MissingValue reason="notReported" />),
    },
  ];
  // The server sends one page, the newest change first, and takes no other order.
  const sortDisabledReason = t('longTail.psa.PsaTicketList.sortNotHere');
  return columns.map((column) => ({ ...column, sortDisabledReason }));
}

/** The status, with the given states to choose from. */
export function psaTicketFilterFields(t: TFunction, states: readonly string[] = CREATE_STATES): FilterFieldDefinition[] {
  return [{
    key: 'createState', label: t('common:labels.status'), category: 'psaTicket', categoryLabel: t('longTail.psa.PsaTicketList.title'),
    type: 'enum', operators: ['equals'],
    enumValues: [...states], enumLabels: Object.fromEntries(states.map((state) => [state, createStateLabel(t, state)])),
  }];
}

/** The filter bar: of the states it offers the ones that have tickets. */
function TicketFilterBar({ counts, ...bar }: Pick<ComponentProps<typeof FilterBar>, 'state' | 'supports' | 'search' | 'testId'> & {
  counts: TicketsPage['counts'];
}) {
  const { t } = useTranslation('common');
  const chosen = valueOfField(bar.state.filter, 'createState');
  // The chosen one stays, also when its last ticket is gone.
  const states = useMemo(() => CREATE_STATES.filter((state) => !counts || state in counts || state === chosen), [counts, chosen]);
  const fields = useMemo(() => psaTicketFilterFields(t, states), [t, states]);
  return <FilterBar {...bar} fields={fields} advanced={false} />;
}

/**
 * The alert tickets, read page by page; the status filter is the server's. The
 * server takes no search, so the search looks at the page on screen and says so.
 */
export default function PsaTicketList({ connections = [], refresh = 0 }: {
  /** Resolves each ticket's `connectionId` to its provider. */
  connections?: Pick<PsaConnection, 'id' | 'provider'>[];
  /** A new number reads the tickets again. */
  refresh?: number;
}) {
  const { t } = useTranslation('common');
  const scope = useOrgStore((s) => s.currentOrgId) ?? 'all';
  // What the page on screen is part of, and the search over it. Both belong to the organization they were read in.
  const [read, setRead] = useState<{ scope: string; page: TicketsPage } | null>(null);
  const [typed, setTyped] = useState({ scope, text: '' });
  const page = read?.scope === scope ? read.page : null;
  const text = typed.scope === scope ? typed.text : '';
  const needle = text.trim().toLowerCase();
  const isCut = page !== null && page.total > page.rows.length;

  const providerOf = useMemo(() => {
    const labels = new Map(connections.map((connection) => [connection.id, providerLabel(connection.provider)]));
    return (ticket: PsaTicket) => (ticket.connectionId ? labels.get(ticket.connectionId) : undefined);
  }, [connections]);
  const columns = useMemo(() => columnsOf(t, providerOf), [t, providerOf]);

  const load = useCallback(async (query: TicketQuery, signal: AbortSignal) => {
    const answer = await loadTickets(query, signal);
    if (!signal.aborted) setRead({ scope, page: answer });
    return answer;
  }, [scope]);

  const matches = useCallback((ticket: PsaTicket) => {
    const number = externalNumber(ticket);
    return [ticket.externalTicketNumber, ticket.raw?.externalTicketId, number ? ticket.title : ticketName(t, ticket), providerOf(ticket)]
      .some((value) => value?.toLowerCase().includes(needle));
  }, [needle, providerOf, t]);
  const arrangeRows = useMemo(
    () => (needle === '' ? undefined : (rows: PsaTicket[]) => rows.filter(matches).map((row) => ({ row }))),
    [needle, matches],
  );
  const found = needle === '' || page === null ? null : page.rows.filter(matches).length;

  const supports = useMemo(() => oneValuePerField(STATE_VALUES, t('longTail.psa.PsaTicketList.filterNotHere')), [t]);
  const clearSearch = () => setTyped({ scope, text: '' });
  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="psa-tickets-card">
      <h2 className="mb-4 text-lg font-semibold">{t('longTail.psa.PsaTicketList.title')}</h2>
      <ObjectList<PsaTicket, TicketQuery>
        listId="psa-tickets"
        hashPrefix="tickets"
        label={t('longTail.psa.PsaTicketList.title')}
        object={t('stateParts.objects.tickets')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={{ kind: 'server', toServerQuery, load, supports }}
        sourceKey={scope}
        refreshToken={refresh}
        getRowId={getRowId}
        getRowLabel={(ticket) => ticketName(t, ticket)}
        rowSelection={false}
        arrangeRows={arrangeRows}
        renderBody={found === 0 ? () => (isCut ? (
          <EmptyState size="sm" title={t('longTail.psa.PsaTicketList.empty.noMatchesOnPage')} testId="psa-tickets-none-on-page" />
        ) : (
          <NoMatchState size="sm" object={t('stateParts.objects.tickets')} onClearFilters={clearSearch} testId="psa-tickets-no-match" />
        )) : undefined}
        toolbar={(list) => (
          <>
            <TicketFilterBar
              // The search is not the list's own: the server would have to take it.
              state={{
                ...list,
                search: text,
                setSearch: (next) => setTyped({ scope, text: next }),
                clearFilters: () => { clearSearch(); list.clearFilters(); },
              }}
              counts={page?.counts}
              supports={supports}
              search={{
                scope: isCut ? t('longTail.psa.PsaTicketList.searchPagePlaceholder') : t('longTail.psa.PsaTicketList.searchPlaceholder'),
                wait: false,
              }}
              testId="psa-tickets-filter"
            />
            {found !== null && page !== null && list.rowsSettled && (
              <p className="w-full text-sm text-muted-foreground" role="status" data-testid="psa-tickets-found">
                {isCut
                  ? t('longTail.psa.PsaTicketList.ticketCountOnPage', { filtered: formatNumber(found), shown: formatNumber(page.rows.length) })
                  : t('longTail.psa.PsaTicketList.ticketCount', { filtered: formatNumber(found), total: formatNumber(page.total) })}
              </p>
            )}
          </>
        )}
        states={{
          empty: (
            <EmptyState
              title={t('longTail.psa.PsaTicketList.empty.title')}
              description={t('longTail.psa.PsaTicketList.empty.noTickets')}
              testId="psa-tickets-empty"
            />
          ),
        }}
        testId="psa-tickets"
      />
    </div>
  );
}
