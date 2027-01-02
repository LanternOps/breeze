import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { formatDate } from '../../lib/dateTimeFormat';
import { formatNumber } from '../../lib/i18n/format';
import { usePermissions } from '../../lib/permissions';
import { formatMinutes } from '../../lib/timeFormat';
import { onTimerChanged } from '../../lib/timerActions';
import { pageFromHash, pageToHash, useHashParam } from '../../lib/useHashParam';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { EmptyState } from '../shared/EmptyState';
import { EntityLink } from '../shared/EntityLink';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import HashLink from '../shared/HashLink';
import ReadFailed from '../shared/ReadFailed';
import { BulkBar } from '../shared/list/BulkBar';
import { lastPage, ListPager } from '../shared/list/ListPager';
import { listRowSelection } from '../shared/list/rowSelection';
import { SelectPageBox, SelectRowBox } from '../shared/list/SelectBoxes';
import type { ObjectAction } from '../shared/list/types';
import { useListSelection } from '../shared/list/useListSelection';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { readBody, useRead } from '../shared/states/useRead';
import BillingOutcome from './BillingOutcome';
import { timesheetDayOf, timesheetWeekOf } from './timeEntryDay';
import { BillingByHandMark, billedVsWorked, entryName, isSameEntry, useApproveEntries, useTechnicians, type TsEntry } from './timesheetShared';

const PAGE_SIZE = 50;
const NO_ENTRIES: TsEntry[] = [];
const entryId = (entry: TsEntry) => entry.id;

interface EntriesAnswer { data: TsEntry[]; total: number }
function parseAnswer(body: unknown): EntriesAnswer | null {
  const { data, total } = (body ?? {}) as { data?: unknown; total?: unknown };
  return Array.isArray(data) && typeof total === 'number' ? { data: data as TsEntry[], total } : null;
}

// The timesheet lists an entry under the UTC day of its start; so does this list.
const dayOf = (entry: TsEntry) =>
  formatDate(entry.startedAt, { timeZone: 'UTC', weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });

/** The entry on its technician's sheet, where it can be edited. */
const weekHash = (entry: TsEntry): string =>
  [`week=${timesheetWeekOf(timesheetDayOf(entry.startedAt))}`, ...(entry.userId ? [`tech=${entry.userId}`] : []), `entry=${entry.id}`].join('&');

/**
 * Finished entries that are not approved yet, newest first, whatever their
 * week. Whoever may approve sees every technician's; the API gives anybody
 * else their own.
 */
export default function UnapprovedEntries() {
  const { t } = useTranslation('common');
  const { can } = usePermissions();
  const opens = useOpensRecords();
  const isPlatformAdmin = useAuthStore((s) => s.user?.isPlatformAdmin === true);
  const canApprove = can('*', '*') || isPlatformAdmin;
  // Its own key: `tech` is the technician of the week, which stays behind this view.
  const [techParam, setTechParam] = useHashParam('unapproved.tech');
  const [pageParam, setPageParam] = useHashParam('page');
  const page = pageFromHash(pageParam);
  const tech = canApprove ? techParam : '';
  const { users, usersFailed, loadUsers } = useTechnicians();

  const params = new URLSearchParams({ approved: 'false', running: 'false', limit: String(PAGE_SIZE), offset: String((page - 1) * PAGE_SIZE) });
  if (tech) params.set('userId', tech);
  // Time belongs to a person, not to a customer: like the week, this covers
  // every organization, and the entries without one.
  const { data, error, loading, reload } = useRead(`/time-entries?${params}`, async (url, signal) => {
    const parsed = parseAnswer(await readBody<unknown>(await fetchWithAuth(url, { signal, skipOrgIdInjection: true })));
    if (parsed === null) throw new Error('An answer without entries or their number');
    return parsed;
  });
  const entries = data?.data ?? NO_ENTRIES;
  // The number and the pager stay while another page is read, so its button
  // keeps the focus. The rows do not: they are not those that were asked for.
  const known = useRef<{ tech: string; total: number } | null>(null);
  if (data) known.current = { tech, total: data.total };
  const total = known.current?.tech === tech ? known.current.total : null;
  useEffect(() => onTimerChanged(reload), [reload]);

  // Approving, or somebody else, emptied the page shown.
  const last = lastPage(total ?? 0, PAGE_SIZE);
  const pastTheEnd = !loading && data !== null && entries.length === 0 && data.total > 0 && page > last;
  useEffect(() => { if (pastTheEnd) setPageParam(pageToHash(last)); }, [pastTheEnd, last, setPageParam]);

  // Only what is on screen can be approved, as it was when it was ticked. A
  // tick ends with its page and technician: going back brings none of them back.
  const listedIds = useMemo(() => data && new Set(data.data.map(entryId)), [data]);
  const selection = useListSelection<TsEntry>({ getRowId: entryId, resetKey: `${tech}|${page}`, presentIds: listedIds ?? undefined });
  const ticked = selection.tickedRows();
  const asTicked = (entry: TsEntry) => {
    const then = ticked.get(entry.id)?.row;
    return then !== undefined && isSameEntry(then, entry);
  };
  const chosen = entries.filter(asTicked);
  // For requests that settle later.
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  // A new read shows another content for an entry: it is not the one that was ticked.
  useEffect(() => {
    const now = selectionRef.current.tickedRows();
    selectionRef.current.untickRows((data?.data ?? []).filter((e) => {
      const then = now.get(e.id)?.row;
      return then !== undefined && !isSameEntry(then, e);
    }));
  }, [data]);
  const ticks = listRowSelection(selection, { rows: entries, getRowId: entryId, rowLabel: (e) => entryName(t, e) });

  const approveEntries = useApproveEntries();
  const approve: ObjectAction<TsEntry, never> = {
    id: 'approve',
    label: t('longTail.time.TimesheetPage.approveSelected'),
    appliesTo: () => true,
    surfaces: ['bulk'],
    run: async () => {
      const outcome = await approveEntries(chosen, true);
      if (outcome === 'done') selectionRef.current.settle({ rowIds: chosen.map(entryId) });
      if (outcome === 'done' || outcome === 'notKnown') reload();
    },
  };

  return (
    <div className="flex flex-col gap-3" data-testid="unapproved-entries">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="text-sm text-muted-foreground" data-testid="unapproved-note">
          {canApprove ? t('longTail.time.TimesheetPage.unapproved.intro') : t('longTail.time.TimesheetPage.unapproved.introOwn')}
        </p>
        {canApprove && usersFailed && (
          <ReadFailed message={t('longTail.time.TimesheetPage.techniciansFailed')} onRetry={loadUsers} testId="unapproved-technicians-failed" retryTestId="unapproved-technicians-retry" />
        )}
        {canApprove && (users.length > 0 || tech) && (
          <select
            value={tech}
            onChange={(e) => { setPageParam(''); setTechParam(e.target.value); }}
            aria-label={t('longTail.time.TimesheetPage.selectTechnician')}
            data-testid="unapproved-technician"
            className="h-8 max-w-full rounded-md border bg-background py-0 pl-2 pr-8 text-sm sm:ml-auto"
          >
            <option value="">{t('longTail.time.TimesheetPage.unapproved.allTechnicians')}</option>
            {tech && !users.some((u) => u.id === tech) && <option value={tech}>{entries[0]?.userName ?? t('longTail.time.TimesheetPage.unapproved.oneTechnician')}</option>}
            {users.map((u) => <option key={u.id} value={u.id}>{u.name || u.email}</option>)}
          </select>
        )}
      </div>

      <span role="status" className="sr-only">{selection.announcement}</span>
      {chosen.length > 0 && (
        <BulkBar
          selectedLabel={t('longTail.time.TimesheetPage.selectedCount', { count: chosen.length })}
          actions={[approve]}
          gateFor={() => ({ eligible: chosen.length, selected: chosen.length, reason: null })}
          onRun={(action) => action.run(undefined as never)}
          onClear={selection.clear}
          testId="unapproved-bulk"
        />
      )}

      <StateRegion label={t('longTail.time.TimesheetPage.views.unapproved')}>
        {error ? (
          <LoadErrorState error={error} title={t('longTail.time.TimesheetPage.unapproved.loadFailed')} onRetry={reload} testId="unapproved-error" />
        ) : total === null || pastTheEnd ? (
          <LoadingState layout="rows" testId="unapproved-loading" />
        ) : total === 0 ? (
          <EmptyState title={t('longTail.time.TimesheetPage.unapproved.empty')} testId="unapproved-empty" />
        ) : (
          <div className="rounded-lg border">
            <div className="flex items-center gap-3 border-b bg-muted/30 px-4 py-2 text-sm font-medium">
              {canApprove && data && <SelectPageBox selection={ticks} hideLabel label={t('longTail.time.TimesheetPage.unapproved.selectPage')} testId="unapproved-select-all" />}
              <span data-testid="unapproved-count">{t('longTail.time.TimesheetPage.unapproved.count', { count: total, shown: formatNumber(total) })}</span>
            </div>
            {!data ? <LoadingState layout="rows" testId="unapproved-loading" /> : <ul className="divide-y">
              {entries.map((entry) => (
                <li key={entry.id} className="flex items-start gap-3 px-4 py-3 text-sm" data-testid={`unapproved-entry-${entry.id}`}>
                  {canApprove && <SelectRowBox row={entry} id={entry.id} selection={ticks} testId={`unapproved-select-${entry.id}`} />}
                  <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-4 gap-y-1">
                    <div className="w-40 shrink-0">
                      <div className="break-words font-medium">{entry.userName}</div>
                      <div className="text-muted-foreground">{dayOf(entry)}</div>
                    </div>
                    <div className="min-w-0 flex-1 basis-56">
                      <div className="flex flex-wrap items-center gap-x-2">
                        {entry.ticketId && <EntityLink kind="ticket" id={entry.ticketId} name={[entry.ticketNumber, entry.ticketSubject].filter(Boolean).join(' ')} className="font-medium" />}
                        {entry.orgId && entry.orgName && <EntityLink kind="org" id={opens.org ? entry.orgId : ''} name={entry.orgName} tone="muted" className="text-xs" />}
                      </div>
                      <p className={entry.description ? 'break-words' : 'text-muted-foreground'}>{entry.description || t('longTail.time.TimesheetPage.noDescription')}</p>
                    </div>
                    <div className="tabular-nums">
                      <div>{formatMinutes(entry.durationMinutes)}</div>
                      {billedVsWorked(t, entry.durationMinutes, entry.billableMinutes) && (
                        <div className="text-xs text-muted-foreground">{billedVsWorked(t, entry.durationMinutes, entry.billableMinutes)}</div>
                      )}
                      <BillingOutcome stamp={entry} testId={`unapproved-outcome-${entry.id}`} />
                      <BillingByHandMark entry={entry} />
                    </div>
                    <HashLink
                      hash={weekHash(entry)}
                      aria-label={t('longTail.time.TimesheetPage.unapproved.openEntry', { entry: entryName(t, entry) })}
                      data-testid={`unapproved-open-${entry.id}`}
                      className="rounded-md border px-2 py-1 text-xs hover:bg-muted"
                    >
                      {t('longTail.time.TimesheetPage.unapproved.open')}
                    </HashLink>
                  </div>
                </li>
              ))}
            </ul>}
            {total > PAGE_SIZE && (
              <div className="border-t px-4 py-2">
                <ListPager
                  page={page}
                  pageSize={PAGE_SIZE}
                  pageSizes={[PAGE_SIZE]}
                  total={total}
                  pageRowCount={entries.length}
                  onPageChange={(next) => setPageParam(pageToHash(next))}
                  onPageSizeChange={() => {}}
                  busy={loading}
                  testId="unapproved-pager"
                />
              </div>
            )}
          </div>
        )}
      </StateRegion>
    </div>
  );
}
