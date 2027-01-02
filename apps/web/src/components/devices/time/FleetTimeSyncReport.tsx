import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useTranslation } from 'react-i18next';
import {
  TIME_SYNC_HEALTH,
  TIME_SYNC_FINDING_CODES,
  TIME_SYNC_DOMAIN_ROLES,
} from '@breeze/shared';
import '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { useOpensRecords } from '../../../hooks/useOpensRecords';
import { EntityLink } from '../../shared/EntityLink';
import { OrgChoice } from '../../shared/OrgChoice';
import { useHashState } from '../../../lib/useHashState';
import { replaceUrl } from '../../../lib/replaceUrl';
import { fetchAllSites } from '../../../lib/fetchAllSites';
import { downloadBlob } from '../../../lib/downloadBlob';
import {
  fleetHash,
  fleetQuery,
  nextFleetSort,
  SEARCH_MAX_LENGTH,
  INITIAL_FLEET_STATE,
  parseFleetSort,
  readFleetHash,
  type FleetState,
} from './fleetState';
import type { FleetTimeDomainsResult, FleetTimeResult, FleetTimeRow } from './fleetTypes';
import { usePermissions } from '@/lib/permissions';
import { PageHeader } from '../../shared/PageHeader';
import { showToast } from '../../shared/Toast';
import { FilterToggle } from '../../shared/FilterToggle';
import { SearchBox } from '../../shared/filter/SearchBox';
import { deviceDisplayLabel } from '../../../lib/deviceDisplayLabel';
import { useListSelection } from '../../shared/list/useListSelection';
import DomainGroupView from './DomainGroupView';
import TimeDeviceList, { isOutdated } from './TimeDeviceList';
import TimeSyncActions, { type TimeSyncTarget } from './TimeSyncActions';
import { nextDeviceRead } from '../deviceRecordRead';
import { formatNumber } from '../../../lib/i18n/format';
import { localDateInputValue } from '../../../lib/localDate';
/** What a read gave, with the view it answers. */
type Loaded = { filters: string } & (
  | { view: 'list'; result: FleetTimeResult }
  | { view: 'domain'; result: FleetTimeDomainsResult }
);
// `aria-disabled`, never `disabled`: the pressed button keeps the focus while its page is read.
const pagerButton = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';
const rowId = (row: FleetTimeRow) => row.deviceId;
/** What the newest answer says of a device; `asked`: the number of its request; `reported`: it has data about its clock. */
type Known = { asked: number; orgId: string; status: string; reported?: boolean };
/** How many devices one request can name. */
const IDS_AT_ONCE = 100;
/** How many requests go out at a time where each names one device. */
const CHECKS_AT_ONCE = 5;
export default function FleetTimeSyncReport() {
  usePageHistory();
  const { t } = useTranslation('devices');
  const currentOrgId = useOrgStore((s) => s.currentOrgId),
    allOrgs = useOrgStore((s) => s.allOrgs),
    organizations = useOrgStore((s) => s.organizations);
  const [state, setState] = useHashState(INITIAL_FLEET_STATE, readFleetHash);
  const [loaded, setLoaded] = useState<Loaded | null>(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(false);
  const [sites, setSites] = useState<Array<{ id: string; name: string; orgId?: string | null }> | null>(null),
    [siteError, setSiteError] = useState(false),
    // Counts the reads after one that failed.
    [siteReads, setSiteReads] = useState(0);
  // Counts the reads of the same list again, which keep its rows and ticks meanwhile.
  const [reread, setReread] = useState(0),
    [exporting, setExporting] = useState(false),
    [exportError, setExportError] = useState(false);
  const [from, setFrom] = useState(''),
    [to, setTo] = useState('');
  const query = useMemo(
    () => fleetQuery(state, currentOrgId).toString(),
    [state, currentOrgId],
  );
  // All but the search, the order and the page. While only those change, the rows stay until the
  // answer is here, so that the column or the button that was used keeps the focus.
  const filters = useMemo(
    () => `${state.view}|${fleetQuery({ ...state, q: '', sort: '', page: 1 }, currentOrgId).toString()}`,
    [state, currentOrgId],
  );
  const org = currentOrgId || state.orgId;
  const opens = useOpensRecords();
  const orgName = (id: string) => organizations.find((o) => o.id === id)?.name;
  const { view } = state;
  // The commands go through `POST /devices/:id/commands`.
  const canRunCommands = usePermissions().can('devices', 'execute');
  // The list, a menu and a move in it all tell where a device is; the newest of them holds.
  const [known, setKnown] = useState<ReadonlyMap<string, Known>>(() => new Map());
  const knownNow = useRef(known);
  const learn = (devices: ReadonlyArray<{ id: string } & Known>) => {
    const next = new Map(knownNow.current);
    for (const { id, ...now } of devices) if (now.asked >= (next.get(id)?.asked ?? 0)) next.set(id, now);
    knownNow.current = next;
    setKnown(next);
  };
  const learnRows = (rows: FleetTimeRow[], asked: number) =>
    learn(rows.map((row) => ({ id: row.deviceId, asked, orgId: row.orgId, status: row.status, reported: row.view.state === 'reported' })));
  const isSelectable = useCallback(
    (row: FleetTimeRow): true | { reason: string } => {
      const now = known.get(row.deviceId) ?? row;
      if (now.orgId !== row.orgId) return { reason: t('timeSync.actions.otherOrganization') };
      if (now.status === 'decommissioned') return { reason: t('timeFleet.removedNoCommands') };
      return row.view.state === 'reported' ? true : { reason: t('timeFleet.noData') };
    },
    [t, known],
  );
  // Ticks survive paging, sorting and Refresh; other filters or another organization show other devices.
  const resetKey = useMemo(
    () => fleetQuery({ ...state, sort: '', page: 1 }, currentOrgId).toString(),
    [state, currentOrgId],
  );
  const selection = useListSelection<FleetTimeRow>({ getRowId: rowId, isSelectable, resetKey });
  // For answers that come later than the render that asked.
  const now = useRef({ selection, resetKey, org });
  now.current = { selection, resetKey, org };
  /** A command goes only to a device that is still in the organization it was ticked in, and in that of the report. */
  const mayReceive = ({ deviceId, orgId }: TimeSyncTarget) => {
    const own = knownNow.current.get(deviceId)?.orgId ?? orgId;
    return own === orgId && (!now.current.org || own === now.current.org);
  };
  const targets = [...selection.tickedRows().values()]
    .map(({ row }): TimeSyncTarget => ({ deviceId: row.deviceId, name: deviceDisplayLabel(row.displayName, row.hostname), orgId: row.orgId }))
    .filter(mayReceive);
  /** Unticks the devices that are now known to be removed, in another organization or without data about their clock. */
  const untickChanged = () => {
    const { tickedRows, untickRows } = now.current.selection;
    untickRows([...tickedRows().values()].flatMap(({ row }) => {
      const device = knownNow.current.get(row.deviceId);
      return device && (device.orgId !== row.orgId || device.status === 'decommissioned' || device.reported === false) ? [row] : [];
    }));
  };
  // Refresh and Retry look for every ticked device, until an answer came: one on another page can have left the list too.
  const checkTicked = useRef(false);
  const refreshList = () => {
    checkTicked.current = true;
    setReread((n) => n + 1);
    if (siteError) setSiteReads((n) => n + 1);
  };
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);
  const [checks, setChecks] = useState(0);
  // The server refused to be asked about several devices: not tried again while the page is open.
  const oneByOne = useRef(false);
  /**
   * Ticked devices that are not on their page any more: on another page they keep the tick. Asks with
   * the filters of the list. One of which that cannot be learned is unticked: it can be anywhere.
   */
  const checkGone = async (rows: FleetTimeRow[], listQuery: string) => {
    const key = now.current.resetKey;
    const current = () => here.current && now.current.resetKey === key;
    let failed = false;
    /** False: an older server, which takes one device only. */
    const check = async (group: FleetTimeRow[]): Promise<boolean> => {
      const params = new URLSearchParams(listQuery);
      for (const name of ['page', 'sort', 'sortDir']) params.delete(name);
      params.set('limit', String(group.length > 1 ? IDS_AT_ONCE : 1));
      params.set(group.length > 1 ? 'deviceIds' : 'deviceId', group.map(rowId).join(','));
      const asked = nextDeviceRead();
      let found: FleetTimeRow[] = [];
      let answered = true;
      try {
        const response = await fetchWithAuth(`/time-status?${params}`);
        if (group.length > 1 && response.status === 400) return false;
        if (!response.ok) throw new Error('check failed');
        const ids = new Set(group.map(rowId));
        found = ((await response.json()) as FleetTimeResult).data.filter((row) => ids.has(rowId(row)));
      } catch {
        answered = false;
      }
      if (!current()) return true;
      if (found.length > 0) {
        learnRows(found, asked);
        untickChanged();
      }
      const inList = new Set(found.map(rowId));
      // One that a newer answer told about keeps its tick: that this one misses it is out of date.
      const unknown = group.filter((row) => !inList.has(rowId(row)) && (knownNow.current.get(rowId(row))?.asked ?? 0) <= asked);
      if (!answered && unknown.length > 0) failed = true;
      now.current.selection.untickRows(unknown);
      return true;
    };
    setChecks((n) => n + 1);
    try {
      // Each once: the server refuses a request that names a device twice.
      let rest = [...new Map(rows.map((row) => [rowId(row), row])).values()];
      while (rest.length > 0 && !oneByOne.current && current()) {
        if (await check(rest.slice(0, IDS_AT_ONCE))) rest = rest.slice(IDS_AT_ONCE);
        else oneByOne.current = true;
      }
      for (let start = 0; start < rest.length && current(); start += CHECKS_AT_ONCE)
        await Promise.all(rest.slice(start, start + CHECKS_AT_ONCE).map((row) => check([row])));
    } finally {
      setChecks((n) => n - 1);
    }
    if (failed && current()) showToast({ type: 'error', message: t('timeFleet.loadError') });
  };
  // The organization of the header; undefined until the store knows it.
  const previousOrg = useRef<string | null | undefined>(undefined);
  // Counts the switches: the search box starts anew at each, also without its unsent text.
  const [switches, setSwitches] = useState(0);
  const change = (patch: Partial<FleetState>, { inPlace = false } = {}) => {
    // The address, not `state`: a search sends itself a moment after the last key, from an older render.
    const address = readFleetHash(window.location.hash.replace(/^#/, ''));
    // It names its organization, so that its filters are not taken for those of another.
    const next = { ...address, orgId: previousOrg.current || address.orgId, ...patch };
    setState(next);
    if (inPlace) replaceUrl(`${window.location.pathname}${window.location.search}#${fleetHash(next)}`);
    else window.location.hash = fleetHash(next);
  };
  useEffect(() => {
    // Until the store is filled, "no organization" says nothing.
    if (previousOrg.current === undefined && !currentOrgId && !allOrgs) return;
    // The first organization that is known is no switch.
    const switched = previousOrg.current !== undefined && previousOrg.current !== currentOrgId;
    previousOrg.current = currentOrgId;
    // The address, not `state`: at the first run, `state` does not hold it yet.
    const address = readFleetHash(window.location.hash.replace(/^#/, ''));
    const foreign = !!currentOrgId && !!address.orgId && address.orgId !== currentOrgId;
    if (!switched && !foreign) return;
    const next = { ...address, orgId: currentOrgId ?? '', siteId: '', domain: '', noDomain: '', q: '', page: 1 } as const;
    setState(next);
    setSwitches((n) => n + 1);
    // In place of the entry, or Back would bring the filters of the other organization back.
    window.history.replaceState(window.history.state, '', `#${fleetHash(next)}`);
    // `state.orgId`: Back and Forward can bring an address of another organization.
  }, [currentOrgId, allOrgs, state.orgId, setState]);
  useEffect(() => {
    const end = new Date();
    setTo(localDateInputValue(end));
    setFrom(localDateInputValue(new Date(+end - 6 * 86_400_000)));
  }, []);
  // The view on screen with the query it answers, for a read of the same one again.
  const shown = useRef<{ query: string; loaded: Loaded } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const before = shown.current?.loaded.filters === filters && shown.current.query === query ? shown.current.loaded : null;
    setLoading(true);
    setError(false);
    setLoaded((last) => (last?.filters === filters ? last : null));
    const asked = nextDeviceRead();
    void (async () => {
      try {
        const response = await fetchWithAuth(`/time-status${view === 'domain' ? '/domains' : ''}?${query}`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('load failed');
        const result = await response.json();
        if (!active) return;
        const next = { filters, view, result } as Loaded;
        if (next.view === 'list') {
          learnRows(next.result.data, asked);
          untickChanged();
          const { selection: ticks } = now.current;
          const looked = checkTicked.current ? [...ticks.tickedRows().values()].map(({ row }) => row)
            : before?.view === 'list' ? before.result.data : [];
          checkTicked.current = false;
          if (looked.length > 0) {
            const still = new Set(next.result.data.map(rowId));
            const gone = looked.filter((row) => !still.has(rowId(row)) && ticks.isSelected(rowId(row)));
            if (gone.length > 0) void checkGone(gone, query);
          }
        }
        const lastPage = Math.ceil(next.result.total / next.result.limit);
        const { page } = readFleetHash(window.location.hash.replace(/^#/, ''));
        if (next.result.data.length === 0 && lastPage >= 1 && page > lastPage) {
          // The last device of this page left the list.
          change({ page: lastPage }, { inPlace: true });
          return;
        }
        shown.current = { query, loaded: next };
        setLoaded(next);
      } catch {
        if (!active) return;
        if (before) {
          // The rows of the last answer stay, with what was ticked on them.
          showToast({ type: 'error', message: t('timeFleet.loadError') });
          return;
        }
        shown.current = null;
        setLoaded(null);
        setError(true);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [query, view, filters, reread]);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setSites(null);
    setSiteError(false);
    void fetchAllSites<{ id: string; name: string; orgId?: string | null }>(
      org
        ? `/orgs/sites?organizationId=${encodeURIComponent(org)}`
        : '/orgs/sites',
      { signal: controller.signal },
    )
      .then((value) => {
        if (active) setSites(value);
      })
      .catch(() => {
        if (!active) return;
        setSites([]);
        setSiteError(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [org, siteReads]);
  const rangeDays =
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86_400_000 +
    1;
  const validRange = Boolean(
    from &&
    to &&
    Number.isInteger(rangeDays) &&
    rangeDays >= 1 &&
    rangeDays <= 400,
  );
  async function download(history: boolean) {
    const askedFor = previousOrg.current;
    setExporting(true);
    setExportError(false);
    try {
      // The files hold devices, in the order of the list, also from the view of the domains.
      const params = fleetQuery({ ...state, view: 'list' }, currentOrgId);
      params.delete('page');
      params.delete('limit');
      if (history) {
        params.set('from', from);
        params.set('to', to);
      }
      const response = await fetchWithAuth(
        `/time-status/${history ? 'history/export' : 'export'}?${params}`,
      );
      if (!response.ok) throw new Error('export failed');
      const blob = await response.blob();
      // The organization was switched meanwhile: the file would hold the devices of the former one.
      if (previousOrg.current !== askedFor) return;
      downloadBlob(
        blob,
        history ? 'time-status-history.csv' : 'time-status.csv',
      );
    } catch {
      if (previousOrg.current === askedFor) setExportError(true);
    } finally {
      setExporting(false);
    }
  }
  const current = loaded?.filters === filters;
  // The menu can have read a newer status than the list; a removal waits for the list.
  const withStatus = (row: FleetTimeRow): FleetTimeRow => {
    const status = known.get(row.deviceId)?.status;
    return !status || status === 'decommissioned' || row.status === 'decommissioned' ? row : { ...row, status };
  };
  const atStart = state.page <= 1;
  const atEnd = !loaded || loaded.result.page * loaded.result.limit >= loaded.result.total;
  const count = loaded && (
    <p className="text-sm text-muted-foreground" data-testid="time-count">
      {loaded.view === 'list'
        ? t('timeFleet.count', { count: loaded.result.total })
        : t('timeFleet.domainCount', { shown: formatNumber(loaded.result.total) })}
    </p>
  );
  return (
    <div className="space-y-4" data-testid="fleet-time-sync">
      <PageHeader title={t('timeFleet.title')} description={t('timeFleet.subtitle')} />
      <div className="flex flex-wrap items-end gap-3">
        <SearchBox
          key={switches}
          value={state.q}
          // In place: each pause while typing would add a Back step.
          onChange={(q) => change({ q, page: 1 }, { inPlace: true })}
          scope={t('timeFleet.searchPlaceholder')}
          maxLength={SEARCH_MAX_LENGTH}
          testId="time-search"
          framed
        />
        <label className="text-sm">
          {t('timeFleet.view')}
          <select
            className="ml-2 rounded border border-border bg-background p-2"
            value={state.view}
            data-testid="time-view"
            onChange={(e) =>
              change({
                view: e.target.value === 'domain' ? 'domain' : 'list',
                page: 1,
              })
            }
          >
            <option value="list">{t('timeFleet.list')}</option>
            <option value="domain">{t('timeFleet.byDomain')}</option>
          </select>
        </label>
        {(['health', 'finding', 'role'] as const).map((key) => (
          <label key={key} className="text-sm">
            {t(/* i18n-dynamic */ `timeFleet.${key}`)}
            <select
              className="ml-2 max-w-72 rounded border border-border bg-background p-2"
              value={state[key]}
              data-testid={`time-filter-${key}`}
              onChange={(e) => change({ [key]: e.target.value, page: 1 })}
            >
              <option value="">{t('timeFleet.all')}</option>
              {(key === 'health'
                ? TIME_SYNC_HEALTH
                : key === 'role'
                  ? TIME_SYNC_DOMAIN_ROLES
                  : TIME_SYNC_FINDING_CODES
              ).map((value) => (
                <option key={value} value={value}>
                  {key === 'finding'
                    ? t(/* i18n-dynamic */ `timeSync.findings.${value}.label`)
                    : t(
                        /* i18n-dynamic */ `timeFleet.${key === 'health' ? 'healthLabels' : 'roles'}.${value}`,
                      )}
                </option>
              ))}
            </select>
          </label>
        ))}
        <div className="flex max-w-full items-center gap-2">
          <OrgChoice
            testId="time-filter-site"
            label={t('timeFleet.site')}
            labelClassName="shrink-0 text-sm"
            options={(sites ?? []).map(({ id, name, orgId }) => ({
              id,
              name,
              // With one organization in view, or named in the address, its name would only be noise.
              detail: org || !orgId ? undefined : orgName(orgId),
            }))}
            first={{ id: '', name: t('timeFleet.all') }}
            value={state.siteId}
            chosenName={sites === null ? t('common:states.loading') : t('common:filters.value.unknownSite')}
            onChange={(siteId) => change({ siteId, page: 1 })}
            className="h-auto w-64 min-w-0 rounded border border-border bg-background p-2 text-base"
            oneLine
            searchPlaceholder={org ? t('common:longTail.logs.LogSearch.scope.searchSites') : t('timeFleet.siteSearch')}
            noResultsText={t('timeFleet.siteNoMatch')}
          />
        </div>
        <FilterToggle
          label={t('devicesPage.listOptions.showRemoved')}
          checked={state.removed === '1'}
          onChange={(on) => change({ removed: on ? '1' : '', page: 1 })}
          className="h-10"
          data-testid="time-filter-removed"
        />
        {/* The header chooses the organization; this is one that the address names. */}
        {!currentOrgId && state.orgId && (
          <p className="text-sm" data-testid="time-filter-org">
            {t('timeFleet.organization')}:{' '}
            <EntityLink
              kind="org"
              id={opens.org && orgName(state.orgId) ? state.orgId : ''}
              name={orgName(state.orgId) ?? state.orgId}
              className="font-medium"
            />
            <button
              type="button"
              className="ml-2 rounded border border-border px-3 py-2"
              data-testid="time-clear-org"
              onClick={() => change({ orgId: '', siteId: '', domain: '', noDomain: '', q: '', page: 1 })}
            >
              {t('timeFleet.clearOrganization')}
            </button>
          </p>
        )}
        {(state.domain || state.noDomain) && (
          <p className="text-sm" data-testid="time-filter-domain">
            {t('timeFleet.domain')}: <span className="font-medium">{state.domain || t('timeFleet.noDomain')}</span>
            <button
              type="button"
              className="ml-2 rounded border border-border px-3 py-2"
              data-testid="time-clear-domain"
              onClick={() => change({ domain: '', noDomain: '', page: 1 })}
            >
              {t('timeFleet.clearDomain')}
            </button>
          </p>
        )}
        <button
          type="button"
          className="rounded border border-border px-3 py-2 text-sm"
          data-testid="time-refresh"
          onClick={refreshList}
        >
          {t('timeFleet.refresh')}
        </button>
      </div>
      {siteError && (
        <p role="alert" className="text-sm text-destructive">
          {t('timeFleet.siteError')}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3 rounded-md border border-border p-3">
        <button
          type="button"
          className="rounded border border-border px-3 py-2 text-sm disabled:opacity-50"
          data-testid="time-export-current"
          disabled={exporting}
          onClick={() => void download(false)}
        >
          {t('timeFleet.exportCurrent')}
        </button>
        <label className="text-sm">
          {t('timeFleet.from')}
          <input
            type="date"
            value={from}
            data-testid="time-from"
            className="ml-2 rounded border border-border bg-background p-2"
            onChange={(e) => setFrom(e.target.value)}
          />
        </label>
        <label className="text-sm">
          {t('timeFleet.to')}
          <input
            type="date"
            value={to}
            data-testid="time-to"
            className="ml-2 rounded border border-border bg-background p-2"
            onChange={(e) => setTo(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="rounded border border-border px-3 py-2 text-sm disabled:opacity-50"
          data-testid="time-export-history"
          disabled={exporting || !validRange}
          onClick={() => void download(true)}
        >
          {t('timeFleet.exportHistory')}
        </button>
        <p className="basis-full text-xs text-muted-foreground">
          {t('timeFleet.evidence')}
        </p>
        {!validRange && (
          <p className="text-xs text-destructive">
            {t('timeFleet.rangeError')}
          </p>
        )}
        {exportError && (
          <p
            role="alert"
            data-testid="time-export-error"
            className="text-sm text-destructive"
          >
            {t('timeFleet.exportError')}
          </p>
        )}
      </div>
      {/* Outside the read's states: what became of the commands stays when the list is read again. */}
      {canRunCommands && (
        <div className="space-y-2" hidden={view !== 'list'}>
          <span className="sr-only" aria-live="polite">{selection.announcement}</span>
          {selection.selectedCount > 0 && (
            <p className="flex flex-wrap items-center gap-3 text-sm" data-testid="time-selected-count">
              {t('common:list.selection.announceSelected', {
                count: selection.selectedCount,
                formatted: formatNumber(selection.selectedCount),
              })}
              <button
                type="button"
                className="rounded border border-border px-3 py-1"
                data-testid="time-selection-clear"
                onClick={selection.clear}
              >
                {t('common:list.selection.clear')}
              </button>
            </p>
          )}
          <TimeSyncActions bulk targets={targets} checking={checks > 0} mayReceive={mayReceive} />
        </div>
      )}
      {loading && (
        <p role="status" className={current ? 'sr-only' : undefined} data-testid="time-loading">
          {t('timeFleet.loading')}
        </p>
      )}
      {error && (
        <div role="alert" data-testid="time-load-error">
          <p>{t('timeFleet.loadError')}</p>
          <button
            type="button"
            data-testid="time-retry"
            onClick={refreshList}
          >
            {t('timeFleet.retry')}
          </button>
        </div>
      )}
      {!error && loaded && current && (
        <div className="space-y-4" data-testid="time-results" aria-busy={loading}>
          {!(loaded.view === 'list' && loaded.result.data.length > 0) && count}
          {loaded.result.data.length === 0 ? (
            <p data-testid="time-empty">{t('timeFleet.empty')}</p>
          ) : loaded.view === 'list' ? (
            <TimeDeviceList
              rows={loaded.result.data.map(withStatus)}
              total={loaded.result.total}
              page={loaded.result.page}
              summary={count}
              selection={canRunCommands ? selection : undefined}
              busy={loading}
              sort={parseFleetSort(state.sort)}
              onSort={(key) => change({ sort: nextFleetSort(state.sort, key), page: 1 })}
              onSortChange={(sort) => change({ sort: sort ? `${sort.key}.${sort.dir}` : '', page: 1 })}
              nameOrganization={!org}
              onRead={(row, device, asked) => {
                if (device) {
                  learn([{ id: row.deviceId, asked, orgId: device.orgId, status: device.status }]);
                  untickChanged();
                } else selection.untickRows([row]);
                if (!device || isOutdated(row, device)) setReread((n) => n + 1);
              }}
              onChanged={(row, { orgId, removed }) => {
                learn([{
                  id: row.deviceId,
                  asked: nextDeviceRead(),
                  orgId: orgId ?? row.orgId,
                  status: removed ? 'decommissioned' : row.status,
                }]);
                untickChanged();
                setReread((n) => n + 1);
              }}
            />
          ) : (
            <DomainGroupView
              domains={loaded.result.data}
              busy={loading}
              // The other filters stay: they are in view above the list.
              devicesHref={({ orgId, domainDns }, health) =>
                `#${fleetHash({
                  ...state,
                  view: 'list',
                  orgId,
                  domain: domainDns ?? '',
                  noDomain: domainDns === null ? '1' : '',
                  health: health ?? state.health,
                  page: 1,
                })}`
              }
            />
          )}
          <div className="flex items-center gap-3">
            <button
              type="button"
              data-testid="time-previous"
              className={pagerButton}
              aria-disabled={loading || atStart}
              onClick={() => { if (!loading && !atStart) change({ page: state.page - 1 }); }}
            >
              {t('timeFleet.previous')}
            </button>
            <span>{t('timeFleet.page', { page: loaded.result.page })}</span>
            <button
              type="button"
              data-testid="time-next"
              className={pagerButton}
              aria-disabled={loading || atEnd}
              onClick={() => { if (!loading && !atEnd) change({ page: state.page + 1 }); }}
            >
              {t('timeFleet.next')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
