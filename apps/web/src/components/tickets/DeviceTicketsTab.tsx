import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Loader2, Ticket } from 'lucide-react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatLastSeen } from '@/lib/formatTime';
import { navigateTo } from '@/lib/navigation';
import { fetchForOrg } from '@/lib/orgFetch';
import type { RecordFetch } from '@/hooks/useRecordOrg';
import { useAuthStore } from '../../stores/auth';
import { usePermissions } from '../../lib/permissions';
import { fetchTicketConfig, type TicketConfig } from '../../lib/ticketConfigApi';
import { MAX_TAB_ROWS, TAB_ROWS_STEP, tabRowsWanted, useTabFilters } from '../devices/useTabFilters';
import EarlierChats from '../endpointMessages/EarlierChats';
import { ActionMenu, type ActionMenuItem } from '../shared/ActionMenu';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EmptyState } from '../shared/EmptyState';
import { EntityLink, entityHref } from '../shared/EntityLink';
import { FilterSelect } from '../shared/FilterSelect';
import { ListSkeleton } from '../shared/states/LoadingState';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { NoMatchState } from '../shared/states/NoMatchState';
import { StateRegion } from '../shared/states/StateRegion';
import SlaChip from './SlaChip';
import { STATUS_ORDER } from './ticketFilterQuery';
import { ticketDisplayNumber, type TicketSummary } from './ticketConfig';
import { TicketMarks, TicketOwner, TicketPriorityChip, TicketStatusChip } from './ticketRowCells';
import { assignTicketToMe, deleteTicket } from './ticketRowRequests';
import { deviceTicketStatus, useDeviceTickets } from './useDeviceTickets';

type DeviceTicketsProps = { deviceId: string; orgId?: string };

export default function DeviceTicketsTab(props: DeviceTicketsProps) {
  return (
    <>
      {/* A list of its own for each device: nothing of the one before stays, nor its late answer. */}
      <TicketList key={`${props.deviceId}:${props.orgId ?? ''}`} {...props} />
      <EarlierChats {...props} />
    </>
  );
}

/** `listTicketsQuerySchema` refuses a longer search. */
const SEARCH_MAX = 200;
/** The list waits this long after the last key of a search. */
const SEARCH_WAIT_MS = 300;

const rowLinkId = (ticketId: string): string => `device-ticket-${ticketId}`;

// As on the Alerts list: below `sm` a row is a card, and the actions stay at the
// right edge while a wide table scrolls.
/** A narrow tab draws the rows as cards. It goes by the width of the tab, because the sidebar takes a part of the window. */
const CARD_ROW = '@max-4xl:flex @max-4xl:flex-wrap @max-4xl:items-center @max-4xl:gap-x-3 @max-4xl:gap-y-2 @max-4xl:p-4';
const CELL = 'px-3 py-2.5 @max-4xl:max-w-full @max-4xl:p-0';
const STICKY_END = '@4xl:sticky @4xl:right-0 @4xl:z-[1] @4xl:bg-card';

function TicketList({ deviceId, orgId }: DeviceTicketsProps) {
  const { t } = useTranslation('tickets');
  const { can } = usePermissions();
  const mayWrite = can('tickets', 'write');
  const mayManage = can('tickets', 'manage');
  const myId = useAuthStore((s) => s.user?.id);
  // Pinned to the device's own org: the ambient switcher org would AND to zero
  // rows for a device in another org (#11644).
  const send = useCallback<RecordFetch>((path, init) => fetchForOrg(orgId, path, init), [orgId]);

  const [filters, setFilters] = useTabFilters('tickets', { ticketStatus: '', ticketSearch: '', ticketRows: '' });
  const status = deviceTicketStatus(filters.ticketStatus);
  const search = filters.ticketSearch.slice(0, SEARCH_MAX).trim();
  const size = tabRowsWanted(filters.ticketRows);
  const { tickets, total, growing, error, reload, patch } = useDeviceTickets(send, { deviceId, status, search, size });

  // What is typed goes into the address, and to the server, once the typing stops.
  const [typed, setTyped] = useState('');
  const written = useRef('');
  useEffect(() => {
    // Only an address that somebody else wrote (Back, a link) replaces what is typed.
    if (search === written.current) return;
    written.current = search;
    setTyped(search);
  }, [search]);
  const writeSearch = useCallback(() => {
    const wanted = typed.trim();
    if (wanted === written.current) return;
    written.current = wanted;
    setFilters({ ticketSearch: wanted, ticketRows: '' });
  }, [typed, setFilters]);
  useEffect(() => {
    const timer = setTimeout(writeSearch, SEARCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [writeSearch]);

  // The names a partner gave its statuses and priorities; they are the partner's, whatever organization asks.
  const [config, setConfig] = useState<TicketConfig | null>(null);
  useEffect(() => {
    let left = false;
    void fetchTicketConfig(send).then((read) => { if (!left) setConfig(read); });
    return () => { left = true; };
  }, [send]);

  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [asked, setAsked] = useState<TicketSummary | null>(null);
  const whileBusy = async <T,>(id: string, act: () => Promise<T>): Promise<T> => {
    setBusyIds((ids) => new Set(ids).add(id));
    try {
      return await act();
    } finally {
      setBusyIds((ids) => new Set([...ids].filter((other) => other !== id)));
    }
  };
  const assignMe = async (ticket: TicketSummary) => {
    const owner = await whileBusy(ticket.id, () => assignTicketToMe(ticket, t, { send }));
    if (!owner) return;
    patch(ticket.id, owner);
    reload();
  };
  const shown = useRef(tickets);
  shown.current = tickets;
  const heading = useRef<HTMLHeadingElement>(null);
  const remove = async (ticket: TicketSummary) => {
    const result = await whileBusy(ticket.id, () => deleteTicket(ticket, t, send));
    if (result === 'signedOut') return;
    if (result === 'deleted') {
      const rows = shown.current ?? [];
      const place = rows.findIndex((row) => row.id === ticket.id);
      const next = rows[place + 1] ?? rows[place - 1];
      const row = document.getElementById(rowLinkId(ticket.id))?.closest('tr');
      const hadFocus = document.activeElement === document.body || (row?.contains(document.activeElement) ?? false);
      flushSync(() => patch(ticket.id, null));
      // The row that had the keyboard focus is gone: the next one takes it.
      if (place >= 0 && hadFocus) (document.getElementById(next ? rowLinkId(next.id) : '')?.querySelector('a') ?? heading.current)?.focus({ preventScroll: true });
    }
    reload();
  };

  const rowActions = (ticket: TicketSummary): ActionMenuItem[] => {
    // A merged ticket is read-only.
    const merged = Boolean(ticket.mergedIntoTicketId);
    return [
      { id: 'open', label: t('ticketQueueList.menu.open'), href: entityHref('ticket', ticket.id) },
      ...(mayWrite && !merged && ticket.assignedTo !== myId
        ? [{ id: 'assign', label: t('ticketQueueList.menu.assignToMe'), onSelect: () => void assignMe(ticket) }] : []),
      ...(mayManage && !merged
        ? [{ id: 'delete', label: t('ticketQueueList.menu.delete'), tone: 'destructive' as const, separatorBefore: true, onSelect: () => setAsked(ticket) }] : []),
    ];
  };

  const statusName = (core: (typeof STATUS_ORDER)[number]) =>
    config?.statuses.find((s) => s.coreStatus === core && s.isSystem)?.name ?? t(/* i18n-dynamic */ `ticketQueueList.status.${core}`);
  const clearFilters = () => {
    written.current = '';
    setTyped('');
    setFilters({ ticketStatus: '', ticketSearch: '', ticketRows: '' });
  };
  const filtered = status !== '' || search !== '';
  const more = tickets !== null && total > tickets.length;

  return (
    <section className="rounded-lg border bg-card shadow-xs">
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
        <h2 ref={heading} tabIndex={-1} className="flex items-center gap-2 text-lg font-semibold focus:outline-hidden">
          <Ticket className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {t('ticketsPage.title')}
        </h2>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 sm:justify-end">
          <input
            type="search"
            value={typed}
            maxLength={SEARCH_MAX}
            onChange={(e) => setTyped(e.target.value)}
            // A click on a ticket or on another tab leaves the box first: Back then finds the search.
            onBlur={writeSearch}
            onKeyDown={(e) => { if (e.key === 'Enter') writeSearch(); }}
            aria-label={t('deviceTicketsTab.searchLabel')}
            placeholder={t('deviceTicketsTab.searchLabel')}
            data-testid="device-tickets-search"
            className="h-9 min-w-0 flex-1 basis-56 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:max-w-xs"
          />
          <FilterSelect
            label={t('common:labels.status')}
            value={status}
            onChange={(e) => setFilters({ ticketStatus: e.target.value, ticketRows: '' })}
            data-testid="device-tickets-status"
            className="h-9 max-w-full px-2 py-1"
          >
            <option value="">{t('deviceTicketsTab.statusFilter.any')}</option>
            <option value="group-open">{t('deviceTicketsTab.statusFilter.allOpen')}</option>
            <option value="group-closed">{t('deviceTicketsTab.statusFilter.allClosed')}</option>
            {STATUS_ORDER.map((core) => <option key={core} value={core}>{statusName(core)}</option>)}
          </FilterSelect>
        </div>
      </div>

      <StateRegion label={t('ticketsPage.title')}>
        {tickets === null ? (
          error ? (
            <div className="p-4">
              <LoadErrorState error={error} onRetry={reload} title={t('deviceTicketsTab.loadFailed')} size="sm" testId="device-tickets-error" />
            </div>
          ) : (
            <ListSkeleton columnCount={6} label={t('deviceTicketsTab.loading')} testId="device-tickets-loading" />
          )
        ) : tickets.length === 0 ? (
          filtered ? (
            <NoMatchState object={t('common:stateParts.objects.tickets')} variant="plain" size="sm" onClearFilters={clearFilters} testId="device-tickets-no-match" />
          ) : (
            <EmptyState variant="plain" size="sm" title={t('deviceTicketsTab.empty')} testId="device-tickets-empty" />
          )
        ) : (
          <div className="@container overflow-x-auto">
            <table className="min-w-full divide-y text-sm @max-4xl:block" data-testid="device-tickets-list">
              <thead className="bg-muted/40 @max-4xl:sr-only">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-3 py-3">{t('deviceTicketsTab.ticketColumn')}</th>
                  <th className="px-3 py-3">{t('common:labels.status')}</th>
                  <th className="px-3 py-3">{t('createTicketPage.priority')}</th>
                  <th className="px-3 py-3">{t('ticketFilters.assignee')}</th>
                  <th className="px-3 py-3">{t('slaTimers.title')}</th>
                  <th className="px-3 py-3">{t('common:labels.updatedAt')}</th>
                  <th className={cn('px-3 py-3 text-right', STICKY_END, '@4xl:bg-muted')}>{t('common:labels.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y @max-4xl:block">
                {tickets.map((ticket) => (
                  // The link in it is for the keyboard, the middle button and "copy link"; a click beside it opens the ticket too.
                  <tr
                    key={ticket.id}
                    onClick={() => void navigateTo(entityHref('ticket', ticket.id))}
                    className={cn('cursor-pointer transition hover:bg-muted/40', CARD_ROW)}
                    data-testid={`device-ticket-row-${ticket.id}`}
                  >
                    <td className={cn(CELL, '@4xl:w-full @4xl:min-w-52 @4xl:max-w-0 @max-4xl:w-[calc(100%-3.5rem)]')}>
                      <div id={rowLinkId(ticket.id)} className="flex min-w-0 items-center gap-2 font-medium">
                        <span className="shrink-0 font-mono text-xs font-normal text-muted-foreground">{ticketDisplayNumber(ticket)}</span>
                        <EntityLink kind="ticket" id={ticket.id} name={ticket.subject} />
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                        {ticket.submitterName && <span className="min-w-0 truncate">{ticket.submitterName}</span>}
                        <TicketMarks ticket={ticket} />
                      </div>
                    </td>
                    <td className={cn(CELL, '@max-4xl:order-1')}><TicketStatusChip ticket={ticket} config={config} /></td>
                    <td className={cn(CELL, '@max-4xl:order-1')}><TicketPriorityChip ticket={ticket} config={config} /></td>
                    <td className={cn(CELL, '@max-4xl:order-1')}><TicketOwner ticket={ticket} alwaysNamed /></td>
                    <td className={cn(CELL, '@max-4xl:order-1 @max-4xl:empty:hidden')}><SlaChip ticket={ticket} /></td>
                    <td
                      className={cn(CELL, 'whitespace-nowrap tabular-nums text-muted-foreground @max-4xl:order-1')}
                      title={t('ticketQueueList.ageTitle', { created: formatDateTime(ticket.createdAt), updated: formatDateTime(ticket.updatedAt) })}
                    >
                      {formatLastSeen(ticket.updatedAt)}
                    </td>
                    <td className={cn(CELL, STICKY_END, 'text-right')} onClick={(e) => e.stopPropagation()}>
                      {busyIds.has(ticket.id) ? (
                        <Loader2 className="ml-auto h-4 w-4 animate-spin text-muted-foreground" />
                      ) : (
                        <ActionMenu
                          label={t('common:list.row.menuLabel', { name: ticketDisplayNumber(ticket) })}
                          items={rowActions(ticket)}
                          testId={`device-ticket-menu-${ticket.id}`}
                          triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground @max-4xl:h-11 @max-4xl:w-11"
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {more && (
          <div className="flex flex-wrap items-center gap-3 border-t px-4 py-3 text-sm text-muted-foreground">
            <span>
              {filtered
                ? t('deviceTicketsTab.newestMatching', { shown: tickets.length, count: total })
                : t('deviceTicketsTab.newestShown', { shown: tickets.length, count: total })}
            </span>
            {error && <span role="alert" className="text-destructive">{t('deviceTicketsTab.olderFailed')}</span>}
            {error ? (
              <button type="button" onClick={reload} className="rounded-md border px-3 py-1.5 font-medium text-foreground hover:bg-muted">
                {t('common:actions.retry')}
              </button>
            ) : size < MAX_TAB_ROWS && (
              <button
                type="button"
                // Not `disabled`, which would drop the focus.
                aria-disabled={growing || undefined}
                onClick={() => { if (!growing) setFilters({ ticketRows: String(size + TAB_ROWS_STEP) }); }}
                className="rounded-md border px-3 py-1.5 font-medium text-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {t('deviceTicketsTab.showMore')}
              </button>
            )}
          </div>
        )}
      </StateRegion>

      <ConfirmDialog
        open={asked !== null}
        onClose={() => setAsked(null)}
        onConfirm={() => { if (asked) void remove(asked); setAsked(null); }}
        title={t('ticketsPage.rowDeleteDialog.title', { number: asked ? ticketDisplayNumber(asked) : '' })}
        message={t('ticketsPage.rowDeleteDialog.message', { subject: asked?.subject ?? '' })}
        confirmLabel={t('ticketWorkbench.deleteDialog.confirm')}
        confirmTestId="device-ticket-delete-confirm"
      />
    </section>
  );
}
