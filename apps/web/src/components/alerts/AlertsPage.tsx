import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { CheckCircle, EyeOff, Settings2, HardDriveDownload } from 'lucide-react';
import { isDeviceAlert } from './AlertSubjectChip';
import AlertList, { type Alert } from './AlertList';
import { AlertFilterBar } from './AlertFilterBar';
import { alertConditionsOf, alertFilterParams, alertFilterSupports, devicePartOf, namesDevice, normalizeAlertFilter, showsCounted, showsStaleCounted, showsStaleOnly, toggleCounted, toggleStaleCounted } from './alertFilterQuery';
import AlertDetails, { type LinkedAlertTicket } from './AlertDetails';
import { normalizeNotifications, type NotificationHistory } from './AlertNotificationHistory';
import CreateTicketFromAlertDialog from './CreateTicketFromAlertDialog';
import { offersPsaTicket, usePsaTicket } from './usePsaTicket';
import { rememberAlertsList } from '@/lib/alertsListAddress';
import BulkActionDialog from './BulkActionDialog';
import { TabIntro } from '../shared/TabIntro';
import AlertActionDialogs from './AlertActionDialogs';
import { useAlertActions } from './useAlertActions';
import { readUnchangedAlerts } from './readUnchangedAlerts';
import { useMatchingAlerts, withOtherPages } from './useMatchingAlerts';
import AlertsSummary from './AlertsSummary';
import AlertsTabStrip from './AlertsTabStrip';
import { CONFIRM_BULK_FROM, MAX_BULK_ALERTS, isOpenTicketStatus, severityOrder, type AlertSeverity } from './alertConfig';
import { ALERTS_LEGACY_KEYS, FIRST_PLACE, alertIdFromHash, foldSeverityParam, hashAcrossOrgSwitch, parseAlertsHash, parseAlertsPlace, withAlertId, withPlace, withoutAlertId, withoutSite, type AlertsPlace } from './alertsHash';
import { fetchAndApplyPreferences, fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useOrgIdParamSwitch } from '@/hooks/useOrgIdParamSwitch';
import { useOrgScope } from '@/hooks/useOrgScope';
import { fillDevicePlaceholders, type FilterConditionGroup } from '@breeze/shared';
import { UnreadableFilterState } from '../shared/filter/UnreadableFilterState';
import type { SetListFilter } from '../shared/filter/types';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import { EmptyState } from '../shared/EmptyState';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { namedLines, nameWithOrg, shortenNames, stillSelected } from '../shared/list/refusedRows';
import { runAction, ActionError } from '../../lib/runAction';
import { usePermissions } from '../../lib/permissions';
import { replaceUrl } from '@/lib/replaceUrl';
import { normalizeMetricAnomalyContext } from './alertMlContext';
import { useMlFeatureFlags } from '../../hooks/useMlFeatureFlags';
import { asList } from '@/lib/asList';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useHashState } from '@/lib/useHashState';
import { formatNumber } from '@/lib/i18n/format';
import { useStableT } from '@/lib/i18n/useStableT';
import { coverageVerdict, useMonitorCoverage } from '../monitoring/useMonitorCoverage';
import { useSiteFromHash, type SiteFromHashOptions, type SiteScope } from '@/hooks/useSiteFromHash';
import SiteScopeChip from '../shared/SiteScopeChip';

// Past-tense verbs for bulk-action success toasts. Without this, `${action}d`
// produces "suppressd".
const BULK_PAST_TENSE_KEY: Record<string, string> = {
  acknowledge: 'acknowledged',
  resolve: 'resolved',
  suppress: 'suppressed',
  dismiss: 'dismissed',
};

// `#…&site=<id>` (the site record's "Open alerts" link, #14520) narrows the
// list and the summary strip to the alerts that site owns. The site resolves
// before anything is read; removing it keeps every other filter.
const SITE_FROM_HASH: SiteFromHashOptions = {
  parse: (hash) => parseAlertsHash(hash).site,
  withoutSite: (hash) => withoutSite(hash).replace(/^#/, ''),
  keepAcrossOrgSwitch: hashAcrossOrgSwitch,
  keepWithoutSite: true,
};

/** A refusal of a site-filtered request: shown in the site chip, never retried without the site. */
type SiteRefusal = Extract<SiteScope, { status: 'forbidden' | 'notFound' }>;
function siteRefusal(status: number, siteId: string | undefined): SiteRefusal | null {
  if (!siteId) return null;
  if (status === 403) return { status: 'forbidden', siteId };
  if (status === 404) return { status: 'notFound', siteId };
  return null;
}

/**
 * The same for a request that names more than the site: 403 and 404 can then be
 * about the rest, and only the text of the answer says what was refused.
 */
const SITE_REFUSED = ['Access to this site denied', 'Site not found'];
function siteRefusalAmongOthers(status: number, siteId: string | undefined, body: unknown): SiteRefusal | null {
  return SITE_REFUSED.includes((body as { error?: string } | null)?.error ?? '') ? siteRefusal(status, siteId) : null;
}

function normalizeAlertRows(rows: Record<string, unknown>[], unknownDevice: string): Alert[] {
  return rows.map((row) => {
    const nonDeviceOwner = row.ownerKind === 'backup_workload' || row.ownerKind === 'topology_site';
    const deviceName = nonDeviceOwner
      ? row.subjectName ?? row.ownerLabel ?? unknownDevice
      : row.deviceName ?? row.deviceHostname ?? row.hostname ?? unknownDevice;
    const deviceLabel = String(deviceName);
    const contextData = row.contextData ?? row.context;
    const anomalyContext = row.anomalyContext ?? normalizeMetricAnomalyContext(contextData);
    const title = typeof row.title === 'string' ? fillDevicePlaceholders(row.title, deviceLabel) : row.title;
    const message = typeof row.message === 'string' ? fillDevicePlaceholders(row.message, deviceLabel) : row.message;
    return {
      ...row,
      title,
      message,
      deviceName: deviceLabel,
      contextData,
      anomalyContext,
      correlationMemberCount: Number(row.correlationMemberCount ?? 0),
      correlationChildCount: Number(row.correlationChildCount ?? 0),
      noiseReductionPercent: row.noiseReductionPercent == null ? null : Number(row.noiseReductionPercent),
    } as Alert;
  });
}

// #12324 — the list is filtered and paged by GET /alerts. It used to fetch the
// newest 50 alerts once and filter them in the browser, so any alert outside
// that window (in the All-organizations view, a device's current alert behind
// newer alerts from other orgs) could never be shown.
/** The longest `search` GET /alerts takes. */
const MAX_SEARCH_LENGTH = 200;

function alertsListParams(filter: FilterConditionGroup | null, search: string, { page, pageSize }: { page: number; pageSize: number }, siteId: string | undefined): string {
  const { status, severity, orgId, deviceId, startDate, deviceFilter, hideAiNoise, stale } = alertFilterParams(filter, Date.now());
  const params = Object.entries({ page: String(page), limit: String(pageSize), status, severity, orgId, deviceId, startDate, search, deviceFilter, hideAiNoise, stale, siteId });
  return new URLSearchParams(params.filter((entry): entry is [string, string] => Boolean(entry[1]))).toString();
}

/** `pagination.total` of a GET /alerts body, else the row count. */
function readListTotal(body: unknown, rowCount: number, pageSize: number): number {
  const total = (body as { pagination?: { total?: unknown } } | null)?.pagination?.total;
  const n = Number(total);
  if (total !== undefined && total !== null && Number.isFinite(n) && n >= 0) return n;
  // A full page with no total may hide later pages; say so rather than guess.
  if (rowCount >= pageSize) console.warn('GET /alerts returned no pagination.total; paging may be incomplete');
  return rowCount;
}

/** GET /alerts/summary `openBySeverity` → the summary strip's counts, or null. */
function readOpenSeverityCounts(body: unknown): { severity: AlertSeverity; count: number }[] | null {
  const open = (body as { openBySeverity?: unknown } | null)?.openBySeverity;
  if (!open || typeof open !== 'object') return null;
  return severityOrder.map((severity) => {
    const n = Number((open as Record<string, unknown>)[severity] ?? 0);
    return { severity, count: Number.isFinite(n) ? n : 0 };
  });
}

/** GET /alerts/summary `stale` → the open alerts whose device is offline; undefined from a server that does not count them. */
function readStaleCount(body: unknown): number | undefined {
  const n = (body as { stale?: unknown } | null)?.stale;
  return typeof n === 'number' && n >= 0 ? n : undefined;
}

/** What the drawer takes from a GET /alerts/:id body: the fields an action changes, and the site. */
const DETAIL_FIELDS = [
  'status', 'suppressedUntil', 'acknowledgedAt', 'acknowledgedBy', 'acknowledgedByName',
  'resolvedAt', 'resolvedBy', 'resolvedByName', 'resolutionNote', 'resolutionReason',
  'stale', 'deviceOfflineSince',
  // The rows of the list do not name the site.
  'siteId', 'siteName',
] as const;
function pickDetails(data: Record<string, unknown>): Partial<Alert> {
  return Object.fromEntries(DETAIL_FIELDS.filter((f) => f in data).map((f) => [f, data[f]])) as Partial<Alert>;
}

export default function AlertsPage() {
  const { t } = useTranslation('alerts');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const mlFlags = useMlFeatureFlags();
  const [alerts, setAlerts] = useState<Alert[]>([]);
  // Tracked separately from `loading` (which only follows the alerts fetch):
  // fetchDevices runs in parallel, so the empty state must not make ANY health
  // claim until the device list resolves. 'success' with zero devices is the
  // only state that shows the enrollment prompt; while 'loading' we show a
  // neutral spinner (no false "healthy" flash), and 'error' falls through to
  // the neutral all-clear rather than fabricating a zero-device claim.
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError>();
  const [detailOpen, setDetailOpen] = useState(false);
  const [selectedAlert, setSelectedAlert] = useState<Alert | null>(null);
  const [selectedAlertNotifications, setSelectedAlertNotifications] = useState<NotificationHistory[]>([]);
  const [notificationsState, setNotificationsState] = useState<'loading' | 'ready' | 'failed'>('ready');
  const [selectedAlertTickets, setSelectedAlertTickets] = useState<LinkedAlertTicket[]>([]);
  const [selectedAlertTicketsFailed, setSelectedAlertTicketsFailed] = useState(false);
  const serviceManagementMode = useOrgStore((s) => s.serviceManagementMode);
  const [bulkSubmitting, setBulkSubmitting] = useState(false);
  const [bulkDone, setBulkDone] = useState<readonly string[]>([]);
  const [listTotal, setListTotal] = useState(0);
  // The filter in its scope that the total is of.
  const [totalOf, setTotalOf] = useState<string | null>(null);
  // The view (filter, search, page and scope) the rows are of, and the last one
  // whose read failed. Rows of another view stay on screen until the next
  // answer, and nothing acts on them.
  const [loadedView, setLoadedView] = useState<string | null>(null);
  const [failedView, setFailedView] = useState<string | null>(null);
  const [summaryFailed, setSummaryFailed] = useState(false);
  const [openSeverityCounts, setOpenSeverityCounts] = useState<{ severity: AlertSeverity; count: number }[] | null>(null);
  const [staleCount, setStaleCount] = useState<number | undefined>(undefined);
  // Every alert in scope, any status (summary `total`). The default list
  // hides dismissed alerts, so an empty list is not proof the scope has none:
  // when this is above zero the list (and its Dismissed filter) stays on
  // screen instead of the "All clear" state. null = unknown.
  const [scopeAlertTotal, setScopeAlertTotal] = useState<number | null>(null);

  // The open question of a bulk action, with the alerts as they were when asked.
  const [pendingBulk, setPendingBulk] = useState<{ action: string; alerts: Alert[] } | null>(null);
  // `/alerts?severity=<sev>` (the palette's recents, old bookmarks) moves into
  // the hash, before the hash is read below; other params stay.
  useLayoutEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const severity = params.get('severity');
    if (severity === null) return;
    params.delete('severity');
    const search = params.toString();
    replaceUrl(`${window.location.pathname}${search ? `?${search}` : ''}${foldSeverityParam(severity, window.location.hash)}`);
  }, []);

  const { permissions, can } = usePermissions();
  const permissionsKnown = permissions !== undefined;
  const canReadDevices = can('devices', 'read');
  const canAddDevice = can('organizations', 'write');
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  // One rule for what the bar offers and what the list is asked for.
  const supports = useMemo(
    () => alertFilterSupports(t, { canReadDevices: canReadDevices || !permissionsKnown, onlyOrgId: currentOrgId }),
    [t, canReadDevices, permissionsKnown, currentOrgId],
  );
  const filterHash = useListFilterHash({ legacyKeys: ALERTS_LEGACY_KEYS, supports });
  const { filter, held, clearFilters, setFilter: setHashFilter } = filterHash;
  const search = filterHash.search.trim();
  const setFilter = useCallback<SetListFilter>((next, opts) => setHashFilter(normalizeAlertFilter(next), opts), [setHashFilter]);
  // Whether a filter on devices may be applied is not known until the permissions are.
  const waitsForPermissions = !permissionsKnown && filter !== null && namesDevice(filter);
  const permissionsReadable = useRef(permissionsKnown);
  permissionsReadable.current = permissionsKnown;
  const [permissionsFailed, setPermissionsFailed] = useState(false);
  // The shell reads them once for a session; a list that waits for them asks itself.
  const readPermissions = useCallback(async () => {
    setPermissionsFailed(false);
    await fetchAndApplyPreferences();
    if (!permissionsReadable.current) setPermissionsFailed(true);
  }, []);
  useEffect(() => {
    if (waitsForPermissions) void readPermissions();
  }, [waitsForPermissions, readPermissions]);
  const searchTooLong = search.length > MAX_SEARCH_LENGTH;
  const deviceFiltered = devicePartOf(filter) !== null;
  // The organization of the alert, which one without a device has too.
  const filterOrgId = alertFilterParams(filter, 0).orgId;
  const filterDeviceId = alertConditionsOf(filter).find((c) => c.field === 'deviceId')?.value;
  // A site in the hash holds every read until it resolves under its own
  // organization; an unreadable site shows its state with no rows.
  const siteFromHash = useSiteFromHash(SITE_FROM_HASH);
  const siteId = siteFromHash.siteId;
  const readsAllowed = siteFromHash.canRead;
  // The API refused a site-filtered request (403 outside the allowlist, 404 not visible).
  const [siteRefused, setSiteRefused] = useState<SiteRefusal | null>(null);

  // `#<alertId>` opens that alert's drawer (the ticket workbench's linked alerts, #9625).
  const [hashAlertId, setHashAlertId] = useHashState<string | null>(null, alertIdFromHash);
  // Last hash id already opened, so closing the drawer doesn't re-open it.
  const openedHashAlertRef = useRef<string | null>(null);

  // Honor the global Current/All-orgs scope toggle: when it flips (or the
  // current org changes), re-run the fetches so the list reflects the new
  // scope. fetchWithAuth's chokepoint already drops orgId when currentOrgId is
  // null (global route); this just makes the page refetch instead of showing
  // the previous scope.
  const allOrgs = useOrgStore((s) => s.allOrgs);
  // Gates the mount fetch below (#4147, same fix as DevicesPage). Without this,
  // a fresh page load fires an unscoped /alerts fetch in the sub-second window
  // before the shell's OrgSwitcher resolves the org list, then fires it again
  // once currentOrgId lands — two identical GETs at nearly the same instant
  // (sweep A3).
  const orgScopeResolving = useOrgScope().status === 'loading';
  // `/alerts?orgId=<id>` (the org record's links) opens THAT org's alerts by
  // switching the working org to it (#9108); hold the fetch until that settles
  // so the previously-selected org's alerts never load for such a link.
  // A site key names its own organization and wins over a conflicting `?orgId=`
  // (useSiteFromHash drops the param once the site resolves).
  const orgIdParamPending = useOrgIdParamSwitch('/alerts', {
    skip: () => parseAlertsHash(window.location.hash).site !== null,
  });
  // Fleet (All-organizations) view — the list shows an Organization column so
  // cross-org rows stay legible (mirrors the Devices list).
  const isFleetView = !currentOrgId && allOrgs;
  const scopeKey = `${currentOrgId}:${allOrgs}:${siteId ?? ''}`;
  const scopeSettled = readsAllowed && !orgScopeResolving && !orgIdParamPending;
  // The page and size live in the hash. Another filter or scope starts at page 1,
  // in the same render, so no request goes out for the old page.
  const filterKey = JSON.stringify([filter, filterHash.unreadableFilter ?? null, search, scopeKey]);
  const [hashPlace, setHashPlace] = useHashState<AlertsPlace>(FIRST_PLACE, parseAlertsPlace);
  const [placed, setPlaced] = useState<{ of: string; settledScope: string | null }>({ of: filterKey, settledScope: null });
  const settledScope = scopeSettled ? scopeKey : placed.settledScope;
  let place = hashPlace;
  if (placed.of !== filterKey || placed.settledScope !== settledScope) {
    setPlaced({ of: filterKey, settledScope });
    if (placed.of !== filterKey) {
      // The scope that is only being found out on load is the one the page was in.
      const leftScope = placed.settledScope !== null && placed.settledScope !== scopeKey;
      // A filter that is changed here takes the page out of the hash; a link may name both.
      place = leftScope ? { ...hashPlace, page: 1 } : parseAlertsPlace(window.location.hash);
      setHashPlace(place);
    }
  }
  const { page, pageSize } = place;
  const setPlace = useCallback((next: AlertsPlace) => {
    setHashPlace(next);
    replaceUrl(window.location.pathname + window.location.search + withPlace(window.location.hash, next));
  }, [setHashPlace]);
  const hashReady = filterHash.ready;
  useEffect(() => {
    // The page that a change of scope left behind is not in the address either.
    if (!hashReady || JSON.stringify(parseAlertsPlace(window.location.hash)) === JSON.stringify({ page, pageSize })) return;
    replaceUrl(window.location.pathname + window.location.search + withPlace(window.location.hash, { page, pageSize }));
  }, [hashReady, page, pageSize, filterKey]);
  const view = `${page}:${pageSize}:${filterKey}`;
  const rowsCurrent = loadedView === view && !held;
  const listFailed = failedView === view;
  // A refusal was of the filter it was asked with; this one is asked for itself.
  const [refusedKey, setRefusedKey] = useState(filterKey);
  if (refusedKey !== filterKey) {
    setRefusedKey(filterKey);
    setSiteRefused(null);
  }
  // A question about rows of the view before is not about these.
  const [askedView, setAskedView] = useState(view);
  if (askedView !== view) {
    setAskedView(view);
    setPendingBulk(null);
  }
  const [listScopeKey, setListScopeKey] = useState(scopeKey);
  if (listScopeKey !== scopeKey) {
    setListScopeKey(scopeKey);
    // The old scope's rows and counts must not sit on screen while the new
    // ones load (a site resolving in place would otherwise show the unfiltered
    // rows for a frame under the site's chip).
    setAlerts([]);
    setListTotal(0);
    setLoading(true);
    setOpenSeverityCounts(null);
    setSummaryFailed(false);
    setScopeAlertTotal(null);
    // An open drawer holds an alert of the old scope.
    setDetailOpen(false);
    setSelectedAlert(null);
  }
  // The strip's counts are of the organization in the filter.
  const [countedOrgId, setCountedOrgId] = useState(filterOrgId);
  if (countedOrgId !== filterOrgId) {
    setCountedOrgId(filterOrgId);
    setOpenSeverityCounts(null);
    setSummaryFailed(false);
    setScopeAlertTotal(null);
  }
  // Nothing is read for a filter that is held, or before the scope is known.
  const listAllowed = filterHash.ready && !held && !waitsForPermissions && !searchTooLong && scopeSettled;
  const alertCorrelationDisabled = mlFlags.isDisabled('ml.alert_correlation.enabled');

  // Monotonic per-fetch request tokens. Each invocation claims a new id at the
  // start (synchronously, so there is no render/effect timing window), and only
  // commits its result if it is still the latest invocation of that fetch. This
  // drops any superseded response — an org switch, an A->B->A switch-back, or a
  // slower earlier same-scope refetch — so a stale response can never overwrite
  // newer state (which would leak a previous org's device names into this scope
  // and mis-drive the empty state).
  const alertsFetchId = useRef(0);
  // A read for a new scope, filter or page has not landed yet. A later read that
  // replaces it (one after an action) takes over that duty when it fails.
  const rowsOutdated = useRef(false);
  /** The rows of the newest answer, before they are rendered. */
  const rowsRead = useRef<Alert[]>([]);
  const latestLoadedView = useRef(loadedView);
  latestLoadedView.current = loadedView;

  // `background` refetches leave `loading` alone so the list and any open
  // drawer stay mounted (#9625); only first loads and scope changes show the
  // spinner. `newView` marks a refetch for a new filter or page: a failure
  // clears the old rows, which no longer match what the filter says.
  const fetchAlerts = useCallback(async (opts?: { background?: boolean; newView?: boolean }) => {
    if (!listAllowed) return;
    const fetchId = ++alertsFetchId.current;
    if (!opts?.background || opts.newView || latestLoadedView.current !== view) rowsOutdated.current = true;
    // It is read again: its last failure says nothing any more.
    setFailedView((failed) => (failed === view ? null : failed));
    try {
      if (!opts?.background) setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth(
        `/alerts?${alertsListParams(filter, search, { page, pageSize }, siteId)}`
      );
      if (fetchId !== alertsFetchId.current) return; // superseded by a newer fetch; drop
      const refused = response.ok ? null : await response.json().catch(() => null);
      if (fetchId !== alertsFetchId.current) return;
      const namesMore = filterOrgId || (filter !== null && namesDevice(filter));
      const refusal = response.ok ? null
        : namesMore ? siteRefusalAmongOthers(response.status, siteId, refused) : siteRefusal(response.status, siteId);
      if (refusal) {
        // Shown as the site's state with no rows; never retried without the site.
        setSiteRefused(refusal);
        setAlerts([]);
        setListTotal(0);
        setLoadedView(null);
        return;
      }
      if (!response.ok) {
        if (response.status === 401) {
          void navigateTo('/login', { replace: true });
          return;
        }
        throw loadErrorFromStatus(response.status, refused);
      }
      const data = await response.json();
      if (fetchId !== alertsFetchId.current) return;
      // Never "All clear" for an answer without a list.
      if (![data, data?.data, data?.alerts].some(Array.isArray)) throw new Error('alerts: malformed answer');
      const raw: Record<string, unknown>[] = asList(data, 'alerts');
      rowsRead.current = normalizeAlertRows(raw, stableT('alertsPage.unknownDevice'));
      setAlerts(rowsRead.current);
      setListTotal(readListTotal(data, raw.length, pageSize));
      setTotalOf(filterKey);
      setLoadedView(view);
      setFailedView(null);
    } catch (err) {
      if (fetchId !== alertsFetchId.current) return;
      const loadError = loadErrorFromThrown(err);
      if (!loadError) return; // the session ended: the login page takes over
      setError(loadError);
      // Rows a person may no longer read do not stay under a notice.
      if (rowsOutdated.current || loadError.kind === 'forbidden') {
        setAlerts([]);
        setListTotal(0);
        setLoadedView(null);
        setFailedView(view);
      }
    } finally {
      if (fetchId === alertsFetchId.current) {
        rowsOutdated.current = false;
        setLoading(false);
      }
    }
    // `view` carries the filter, the search, the page and the scope.
  }, [stableT, view, listAllowed]);

  // Summary strip: open (active + acknowledged) counts by severity for the
  // whole scope, from the server, since the loaded rows are one filtered page.
  const summaryFetchId = useRef(0);
  const fetchSummary = useCallback(async () => {
    if (!listAllowed) return;
    const fetchId = ++summaryFetchId.current;
    try {
      const response = await fetchWithAuth(
        // A number of the strip opens the list with the rest of the filter on.
        siteId || filterOrgId
          ? `/alerts/summary?${new URLSearchParams({ ...(filterOrgId && { orgId: filterOrgId }), ...(siteId && { siteId }) }).toString()}`
          : '/alerts/summary',
      );
      if (fetchId !== summaryFetchId.current) return;
      const refusal = response.ok ? null
        : filterOrgId ? siteRefusalAmongOthers(response.status, siteId, await response.json().catch(() => null)) : siteRefusal(response.status, siteId);
      if (fetchId !== summaryFetchId.current) return;
      if (refusal) {
        setSiteRefused(refusal);
        setOpenSeverityCounts(null);
        setScopeAlertTotal(null);
        return;
      }
      if (!response.ok) throw new Error(`alerts summary: ${response.status}`);
      const body = await response.json();
      if (fetchId !== summaryFetchId.current) return;
      const counts = readOpenSeverityCounts(body);
      if (!counts) throw new Error('alerts summary: no openBySeverity');
      setOpenSeverityCounts(counts);
      setSummaryFailed(false);
      setStaleCount(readStaleCount(body));
      const total = Number((body as { total?: unknown }).total);
      setScopeAlertTotal(Number.isFinite(total) && total >= 0 ? total : null);
    } catch (err) {
      if (fetchId !== summaryFetchId.current) return;
      // Say so rather than show zeros the server never reported.
      console.error('Failed to fetch alert summary:', err);
      setSummaryFailed(true);
      setOpenSeverityCounts(null);
      setScopeAlertTotal(null);
    }
    // scopeKey carries the organization, the fleet view and the site.
  }, [scopeKey, siteId, filterOrgId, listAllowed]);

  // Id of the alert the drawer is currently for. Detail/ticket responses for
  // any other alert (a superseded click, or a drawer already closed) are
  // dropped so they can't overwrite the live alert's duplicate-ticket state.
  const activeDetailIdRef = useRef<string | null>(null);

  const fetchLinkedTickets = useCallback(async (alertId: string) => {
    try {
      const res = await fetchWithAuth(`/alerts/${alertId}/tickets`);
      if (!res.ok) throw new Error(`linked tickets: ${res.status}`);
      const tickets = asList(await res.json(), 'data') as LinkedAlertTicket[];
      if (activeDetailIdRef.current !== alertId) return;
      setSelectedAlertTickets(tickets);
      setSelectedAlertTicketsFailed(false);
    } catch (err) {
      console.error('Failed to fetch linked tickets:', err);
      if (activeDetailIdRef.current !== alertId) return;
      setSelectedAlertTickets([]);
      setSelectedAlertTicketsFailed(true);
    }
  }, []);

  // Only the newest read may draw: one sent before an action answers with the
  // status from before it.
  const newestDetailRead = useRef(0);
  const fetchAlertDetails = useCallback(async (alertId: string) => {
    const read = ++newestDetailRead.current;
    const isCurrent = () => read === newestDetailRead.current && activeDetailIdRef.current === alertId;
    try {
      const response = await fetchWithAuth(`/alerts/${alertId}`);
      if (!response.ok) throw new Error(`alert details: ${response.status}`);
      const data = await response.json();
      if (isCurrent()) {
        // GET /alerts/:id returns delivery records under `notifications`
        // (#9623). There is no stored status-history source, so the drawer
        // has no Status History section.
        setSelectedAlertNotifications(normalizeNotifications(data.notifications));
        setNotificationsState('ready');
        setSelectedAlert(prev => (prev?.id === alertId ? { ...prev, ...pickDetails(data) } : prev));
      }
    } catch (err) {
      console.error('Failed to fetch alert details:', err);
      // A history that was read before stays; one that never came says so.
      if (isCurrent()) setNotificationsState(prev => (prev === 'ready' ? prev : 'failed'));
    }
    // Only native Service Management offers the ticket action, so only then
    // is the duplicate lookup worth a request.
    if (serviceManagementMode === 'native') {
      await fetchLinkedTickets(alertId);
    }
  }, [fetchLinkedTickets, serviceManagementMode]);

  // fetchAlerts changes identity with the view, so this re-runs for each one;
  // the monotonic token drops any superseded in-flight response. A new scope
  // (or the first load) shows the spinner; a filter or page change in the same
  // scope refetches in the background.
  const fetchedScopeRef = useRef<string | null>(null);
  useEffect(() => {
    if (!listAllowed) return;
    const sameScope = fetchedScopeRef.current === scopeKey;
    fetchedScopeRef.current = scopeKey;
    void fetchAlerts(sameScope ? { background: true, newView: true } : undefined);
  }, [fetchAlerts, listAllowed, scopeKey]);

  useEffect(() => {
    void fetchSummary();
  }, [fetchSummary]);

  // A new scope, or reads held (a filter that is held; a site pending, refused
  // or under another organization): drop every response still in flight, so none
  // can land rows, counts or a refusal for the wrong scope. A layout effect, so
  // no response can resolve between this commit and the invalidation; the fetch
  // effects above (passive, later) then start the new scope's requests.
  useLayoutEffect(() => {
    alertsFetchId.current += 1;
    summaryFetchId.current += 1;
  }, [listAllowed, scopeKey]);
  useLayoutEffect(() => {
    activeDetailIdRef.current = null;
  }, [readsAllowed, scopeKey]);

  const actionsBlocked = !rowsCurrent;
  // A site narrows the list, so the empty states' whole-fleet claims do not apply.
  const filtersActive = siteId !== undefined || filter !== null || search !== '' || page !== 1;
  // The empty states make a claim about the whole scope ("All clear", "no
  // devices"); only make it when no filter narrows the list and the scope
  // holds no alert in any status.
  const showEmptyState = rowsCurrent && !filtersActive && alerts.length === 0 && !(scopeAlertTotal !== null && scopeAlertTotal > 0);
  // Asked only when the page needs the answer: no alert shown has a device, so whether there are devices at
  // all is open (the empty list says so, and Groups go with them), or a chip names one. Kept up from then on.
  const wantsDevicesNow = (rowsCurrent && !alerts.some(isDeviceAlert)) || typeof filterDeviceId === 'string';
  const [devicesWanted, setDevicesWanted] = useState(wantsDevicesNow);
  if (wantsDevicesNow && !devicesWanted) setDevicesWanted(true);
  const fleetDeviceOptions = useDeviceOptions({
    orgId: currentOrgId ?? undefined,
    siteId,
    // Named on the filter's chip also when it is not among the first ones.
    includeIds: typeof filterDeviceId === 'string' ? [filterDeviceId] : undefined,
    enabled: readsAllowed && devicesWanted,
  });
  const deviceStatus = fleetDeviceOptions.state === 'error'
    ? 'error'
    // No page yet: not asked, or asked and not answered.
    : fleetDeviceOptions.state === 'loading' || fleetDeviceOptions.state === 'stale' || fleetDeviceOptions.page === null
      ? 'loading'
      : 'success';
  const handleSelect = (alert: Alert) => {
    activeDetailIdRef.current = alert.id;
    // The open alert is in the address beside the filter, so a reload or a copied address opens it.
    if (alertIdFromHash(window.location.hash) !== alert.id) {
      openedHashAlertRef.current = alert.id;
      setHashAlertId(alert.id);
      replaceUrl(window.location.pathname + window.location.search + withAlertId(window.location.hash, alert.id));
    }
    setNotificationsState('loading');
    setSelectedAlertNotifications([]);
    setSelectedAlertTickets([]);
    setSelectedAlertTicketsFailed(false);
    setSelectedAlert(alert);
    setDetailOpen(true);
    void fetchAlertDetails(alert.id);
  };

  const handleCloseDetail = () => {
    if (alertIdFromHash(window.location.hash)) {
      // Following the same link again opens the drawer again. The filter stays.
      openedHashAlertRef.current = null;
      replaceUrl(window.location.pathname + window.location.search + withoutAlertId(window.location.hash));
      setHashAlertId(null);
    }
    activeDetailIdRef.current = null;
    setDetailOpen(false);
    setSelectedAlert(null);
    setSelectedAlertNotifications([]);
    setSelectedAlertTickets([]);
    setSelectedAlertTicketsFailed(false);
  };

  // `/alerts#<alertId>` → open that alert's drawer once the list has loaded.
  // The list holds one filtered page, so an alert that is not on it (older,
  // or filtered out) is loaded by id. One the caller cannot read (other org,
  // already purged) just leaves the page on the plain list.
  useEffect(() => {
    // A list that is not read, because its filter is held or the permissions are not known, is not waited for.
    const listComes = !held && !searchTooLong && !(waitsForPermissions && permissionsFailed);
    if (!hashAlertId || !scopeSettled || (loading && listComes) || openedHashAlertRef.current === hashAlertId) return;
    openedHashAlertRef.current = hashAlertId;
    const target = alerts.find((a) => a.id === hashAlertId);
    if (target) {
      handleSelect(target);
      return;
    }
    const alertId = hashAlertId;
    void (async () => {
      try {
        const response = await fetchWithAuth(`/alerts/${alertId}`);
        if (!response.ok) {
          // 404 = another org or purged: the plain list is the answer. Any
          // other failure is logged and may be retried on the next list load.
          if (response.status !== 404 && response.status !== 401) {
            console.error('Failed to load linked alert:', response.status);
            if (openedHashAlertRef.current === alertId) openedHashAlertRef.current = null;
          }
          return;
        }
        const row = await response.json() as Record<string, unknown> & { device?: { hostname?: string } | null };
        if (openedHashAlertRef.current !== alertId) return;
        // Open only a well-formed alert row for this id; anything else leaves
        // the plain list, as an unknown id always has.
        if (!row || row.id !== alertId || typeof row.title !== 'string'
          || !(severityOrder as readonly unknown[]).includes(row.severity)) return;
        // The detail route answers for any org the caller can reach; with one
        // org selected, open only that org's alerts (the list never showed
        // another org's alert in that view either).
        if (currentOrgId && row.orgId !== currentOrgId) return;
        const [alert] = normalizeAlertRows(
          [{ ...row, deviceHostname: row.device?.hostname }],
          stableT('alertsPage.unknownDevice'),
        );
        if (alert) handleSelect(alert);
      } catch (err) {
        console.error('Failed to load linked alert:', err);
        if (openedHashAlertRef.current === alertId) openedHashAlertRef.current = null;
      }
    })();
    // handleSelect is recreated every render; the ref guard makes this one-shot per id.
  }, [hashAlertId, alerts, loading, held, searchTooLong, waitsForPermissions, permissionsFailed, scopeSettled]);

  const patchAlert = useCallback((id: string, patch: Record<string, unknown>) => {
    setAlerts(prev => prev.map(a => (a.id === id ? ({ ...a, ...patch } as Alert) : a)));
    setSelectedAlert(prev => (prev?.id === id ? ({ ...prev, ...patch } as Alert) : prev));
  }, []);

  const refreshInBackground = useCallback(async () => {
    await Promise.all([fetchAlerts({ background: true }), fetchSummary()]);
  }, [fetchAlerts, fetchSummary]);
  // For a request that outlives its render: the filter may have changed since.
  const refreshNow = useRef(refreshInBackground);
  refreshNow.current = refreshInBackground;

  const actions = useAlertActions<Alert>({
    refresh: refreshInBackground,
    patchAlert,
    onSettled: (action, alert) => {
      if (action === 'resolve') setBulkDone([alert.id]);
      // The drawer may show another alert by now; only that alert's own drawer reacts.
      if (activeDetailIdRef.current !== alert.id) return;
      if (action === 'acknowledge' || action === 'unsuppress') void fetchAlertDetails(alert.id);
      else handleCloseDetail();
    },
    // The drawer stays open and shows what the server has now.
    onConflict: (alert) => {
      if (activeDetailIdRef.current === alert.id) void fetchAlertDetails(alert.id);
    },
  });

  // An open question named an alert of the previous view.
  const { cancelQuestions } = actions;
  useLayoutEffect(() => cancelQuestions(), [cancelQuestions, view]);

  // A ticket from the row. The dialog opens with the answer, so it can say that
  // one is already open, or that this could not be checked.
  const [rowTicket, setRowTicket] = useState<{ alert: Alert; open: LinkedAlertTicket | null; checkFailed: boolean } | null>(null);
  const newestRowTicket = useRef(0);
  const requestRowTicket = async (alert: Alert) => {
    const request = ++newestRowTicket.current;
    let linked: LinkedAlertTicket[] = [];
    let checkFailed = false;
    try {
      const response = await fetchWithAuth(`/alerts/${alert.id}/tickets`);
      if (!response.ok) throw new Error(`linked tickets: ${response.status}`);
      linked = asList(await response.json(), 'data') as LinkedAlertTicket[];
    } catch (err) {
      console.error('Failed to fetch linked tickets:', err);
      checkFailed = true;
    }
    if (request !== newestRowTicket.current) return;
    setRowTicket({ alert, open: linked.find((ticket) => isOpenTicketStatus(ticket.status)) ?? null, checkFailed });
  };
  // With tickets in the PSA the row does what the alert's own page does.
  const psaTicket = usePsaTicket(serviceManagementMode);
  const submittingIds = useMemo(() => new Set([...actions.submittingIds, ...psaTicket.pendingIds]), [actions.submittingIds, psaTicket.pendingIds]);
  // A form that waits for its answer named an alert of the previous scope.
  useLayoutEffect(() => {
    newestRowTicket.current += 1;
    setRowTicket(null);
  }, [scopeKey]);

  useEffect(() => {
    if (hashReady && scopeSettled) rememberAlertsList(currentOrgId, withoutAlertId(window.location.hash));
  });

  /** One answer of GET /alerts with the filter of the list; null when the session ended. */
  const readAlerts = async (place: { page: number; pageSize: number }, between?: { startDate: string; endDate: string }): Promise<unknown> => {
    const params = new URLSearchParams(alertsListParams(filter, search, place, siteId));
    for (const [key, value] of Object.entries(between ?? {})) params.set(key, value);
    // The check before a bulk action is about the status. Whether a device is offline is checked at the write (`onlyIfStale`).
    if (between) params.delete('stale');
    const response = await fetchWithAuth(`/alerts?${params}`);
    if (response.status === 401) {
      void navigateTo('/login', { replace: true });
      return null;
    }
    if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
    const data = await response.json();
    if (![data, data?.data, data?.alerts].some(Array.isArray)) throw new Error('alerts: malformed answer');
    return data;
  };
  const matchingAlerts = useMatchingAlerts(
    rowsCurrent ? view : null,
    async () => {
      const data = await readAlerts({ page: 1, pageSize: MAX_BULK_ALERTS });
      return data === null ? null : normalizeAlertRows(asList(data, 'alerts'), t('alertsPage.unknownDevice'));
    },
    () => showToast({ type: 'error', message: t('alertList.selectMatchingFailed') }),
  );
  // What an action can be about: the rows, and the chosen alerts of other pages.
  const selectableAlerts = withOtherPages(alerts, matchingAlerts.matching);
  const viewNow = useRef(view);
  viewNow.current = view;

  // The rows are alerts of offline devices only. The bulk Resolve checks that again
  // at the write, and an alert whose device came back stays open. Resolve on a row or
  // in the panel does not: it is for one alert that somebody picked.
  const staleOnly = showsStaleOnly(filter);
  const bulkInFlight = useRef(false);
  const executeBulkAction = async (action: string, askedAlerts: Alert[], until?: Date | null) => {
    // The ref stops the second of two quick presses, which runs before a render.
    if (actionsBlocked || askedAlerts.length === 0 || bulkInFlight.current) return;
    bulkInFlight.current = true;
    // Answered. Until the request is, the Confirm of a next question waits.
    setPendingBulk(null);
    setBulkSubmitting(true);
    try {
      // Somebody else may have changed one meanwhile, above all on another page.
      let selectedAlerts: Alert[] | null;
      try {
        selectedAlerts = await readUnchangedAlerts(askedAlerts, ({ page: checkPage, pageSize: checkSize, ...between }) =>
          readAlerts({ page: checkPage, pageSize: checkSize }, between));
      } catch (err) {
        console.error('Failed to read the chosen alerts again:', err);
        showToast({ type: 'error', message: t('alertsPage.bulkCheckFailed') });
        return;
      }
      if (selectedAlerts === null) return;
      const sent = new Set(selectedAlerts.map(a => a.id));
      const changed = askedAlerts.filter(a => !sent.has(a.id));
      const asked = new Map(askedAlerts.map(a => [a.id, a]));
      const namesOf = (ids: readonly string[] = []) => ids.flatMap((id) => {
        const alert = asked.get(id);
        return alert ? [nameWithOrg(alert.title, isFleetView ? alert.orgName : null)] : [];
      });
      // The ones to try again stay selected: what failed, on whichever page, and of what
      // was not sent the ones this page shows, as they are now. Says how many.
      const keepSelected = async (failedAlerts: Alert[]): Promise<number> => {
        const again = new Set([...failedAlerts, ...changed].map(a => a.id));
        setBulkDone(askedAlerts.map(a => a.id).filter(id => !again.has(id)));
        await refreshNow.current();
        // Another page or filter: the selection went with the old one.
        if (viewNow.current !== view) return 0;
        const onPage = new Set(rowsRead.current.map(a => a.id));
        const kept = [...failedAlerts, ...changed.filter(a => onPage.has(a.id))];
        if (kept.some(a => !onPage.has(a.id))) matchingAlerts.keep(kept);
        else matchingAlerts.drop();
        return kept.length;
      };
      if (selectedAlerts.length === 0) {
        const kept = await keepSelected([]);
        showToast({
          type: 'warning',
          message: t('alertsPage.bulkNothingSent'),
          detail: [shortenNames(namesOf(changed.map(a => a.id))), stillSelected(kept, changed.length)].filter(Boolean).join(' · '),
        });
        return;
      }
      // The bulk endpoint returns HTTP 200 with per-alert counts even when
      // nothing changed (e.g. every selected alert was already resolved, so
      // suppress skips them all). Toast from the real counts — never a blanket
      // "N suppressed" off the selection size — so a no-op isn't shown as success.
      const result = await runAction<{
        updated?: number; skipped?: number; failed?: number; skippedIds?: string[]; failedIds?: string[]; notStaleIds?: string[];
      }>({
        request: () => fetchWithAuth('/alerts/bulk', {
          method: 'POST',
          body: JSON.stringify({
            action,
            alertIds: selectedAlerts.map(a => a.id),
            ...(until ? { until: until.toISOString() } : {}),
            ...(action === 'resolve' && staleOnly ? { onlyIfStale: true } : {}),
          })
        }),
        errorFallback: t('alertsPage.failedBulkAction', { action }),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      const failedIds = new Set(result?.failedIds ?? []);
      const kept = await keepSelected(selectedAlerts.filter(a => failedIds.has(a.id)));

      const past = BULK_PAST_TENSE_KEY[action] ? t(/* i18n-dynamic */ `alertsPage.bulkPast.${BULK_PAST_TENSE_KEY[action]}`) : action;
      const updated = result?.updated ?? 0;
      // Among the skipped ones: left open because the device came back.
      const notStaleIds = result?.notStaleIds ?? [];
      const notStale = notStaleIds.length;
      const skipped = (result?.skipped ?? 0) - notStale;
      const failed = result?.failed ?? 0;
      const detail = [
        ...namedLines([
          { total: changed.length, line: t('alertsPage.changedCount', { count: changed.length }), names: namesOf(changed.map(a => a.id)) },
          { total: notStale, line: t('alertStale.notStaleCount', { count: notStale }), names: namesOf(notStaleIds) },
          { total: skipped, line: t('alertsPage.skippedCount', { count: skipped }), names: namesOf(result?.skippedIds?.filter(id => !notStaleIds.includes(id))) },
          { total: failed, line: t('alertsPage.failedCount', { count: failed }), names: namesOf(result?.failedIds) },
        ].filter(({ total }) => total > 0)),
        stillSelected(kept, changed.length + notStale + skipped + failed),
      ].filter(Boolean).join(' · ');
      if (updated === 0) {
        showToast({
          message: t('alertsPage.noAlertsBulkActioned', { action: past, extras: '' }),
          ...(detail ? { detail } : {}),
          type: failed > 0 ? 'error' : 'warning',
        });
      } else {
        showToast({
          message: t('alertsPage.alertsBulkActioned', { count: updated, action: past, extras: '' }),
          ...(detail ? { detail } : {}),
          type: failed > 0 ? 'warning' : 'success',
        });
      }
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ message: t('alertsPage.failedBulkAction', { action }), type: 'error' });
      }
    } finally {
      bulkInFlight.current = false;
      setBulkSubmitting(false);
    }
  };

  const handleBulkAction = async (action: string, selectedAlerts: Alert[]) => {
    if (actionsBlocked || selectedAlerts.length === 0 || selectedAlerts.some(a => !selectableAlerts.some(row => row.id === a.id))) return;
    // One alert: the question of its row, which also takes a note. One that is already
    // finished goes the way of several, whose answer says that it was skipped, and so
    // does one of an offline device: only that request checks the device again.
    if (action === 'resolve' && !staleOnly && selectedAlerts.length === 1 && !['resolved', 'dismissed'].includes(selectedAlerts[0]!.status)) {
      actions.requestResolve(selectedAlerts[0]!);
    } else if (action !== 'acknowledge' || selectedAlerts.length >= CONFIRM_BULK_FROM) {
      // Suppress always asks for how long.
      // Dismiss is permanent (there is no un-dismiss), so it ALWAYS confirms —
      // even for a single alert. A resolved alert stays resolved, so Resolve
      // asks as well; acknowledging only confirms for larger batches.
      setPendingBulk({ action, alerts: selectedAlerts });
    } else {
      await executeBulkAction(action, selectedAlerts);
    }
  };

  const handleFilterBySeverity = (severity: AlertSeverity) => setFilter(toggleCounted(filter, severity));

  const pageHeading = (
    <>
      <AlertsTabStrip currentPath="/alerts" />
      <TabIntro testId="alerts-subtitle">
        <Trans
          i18nKey="alertsPage.subtitle"
          t={t}
          components={{
            monitors: <a href="/alerts/monitors" className="text-primary hover:underline" />,
            policies: <a href="/configuration-policies" className="text-primary hover:underline" />,
          }}
        />
      </TabIntro>
    </>
  );
  const siteChip = (
    <SiteScopeChip scope={siteRefused ?? siteFromHash.scope} onRemove={siteFromHash.remove} onRetry={siteFromHash.retry} />
  );

  // A site that is resolving, unreadable, refused or under another organization:
  // its state, and no rows and no counts. The filter bar stays: it is the way out.
  const siteHeld = !readsAllowed || siteRefused !== null;
  const noDevicesKnown = deviceStatus === 'success' && fleetDeviceOptions.page?.total === 0;
  const noDevices = showEmptyState && noDevicesKnown;
  // An empty list is "all clear" only where a monitor looks. Asked only when the list is empty.
  const coverage = useMonitorCoverage({ enabled: showEmptyState && deviceStatus === 'success' && !noDevicesKnown });
  const verdict = coverageVerdict(coverage);
  const organizationsWithout = coverage.rows.filter((row) => row.watched === 'no').length;
  const maySetUpMonitors = can('alerts', 'write');
  const setUpMonitors = (primary: boolean) => (
    <a
      href="/alerts/monitors"
      className={`inline-flex items-center gap-1.5 rounded-md px-4 py-2 text-sm font-medium transition ${primary ? 'bg-primary text-primary-foreground hover:opacity-90' : 'border text-muted-foreground hover:bg-muted hover:text-foreground'}`}
    >
      <Settings2 className="h-4 w-4" aria-hidden="true" />
      {t('alertsPage.setUpMonitors')}
    </a>
  );
  // Nothing to show yet for this filter: not an empty list, and not the failure of the read before.
  const waitsForRows = loading || waitsForPermissions || (alerts.length === 0 && !rowsCurrent && !listFailed);
  const retryList = () => {
    void fetchAlerts({ background: true, newView: true });
    // One notice for both: a failed list leaves out that the numbers failed too.
    if (summaryFailed) void fetchSummary();
  };

  return (
    <div className="space-y-6">
      {pageHeading}
      {siteChip}

      <StateRegion label={t('alertsPage.alerts')} className="empty:!mt-0">
        {!siteHeld && !held && error && !listFailed && (
          <ReadFailed
            variant="warning"
            message={t('alertsPage.failedToFetchAlerts')}
            onRetry={() => fetchAlerts({ background: true })}
            testId="alerts-refresh-failed"
            retryTestId="alerts-refresh-retry"
          />
        )}
      </StateRegion>

      <StateRegion label={t('alertsSummary.activeAndAcknowledged')} className="empty:!mt-0">
        {!siteHeld && !held && summaryFailed && !listFailed && (
          <ReadFailed
            variant="warning"
            message={t('alertsPage.failedToFetchSummary')}
            onRetry={fetchSummary}
            testId="alerts-summary-failed"
            retryTestId="alerts-summary-retry"
          />
        )}
      </StateRegion>

      {!siteHeld && !held && openSeverityCounts && !(listFailed && error?.kind === 'forbidden') && <AlertsSummary alerts={openSeverityCounts} onFilterBySeverity={handleFilterBySeverity} activeSeverity={severityOrder.find((s) => showsCounted(filter, s))} staleCount={staleCount} staleActive={showsStaleCounted(filter)} onFilterStale={() => setFilter(toggleStaleCounted(filter))} />}

      {/* Mounted through loading and errors, so what is being typed or edited is not lost. */}
      {!noDevices && (
        <AlertFilterBar
          state={{ ...filterHash, setFilter, listKey: scopeKey }}
          supports={supports}
          canReadDevices={canReadDevices && scopeSettled}
          offersDevices={!noDevicesKnown || alerts.some(isDeviceAlert) || (filter !== null && namesDevice(filter))}
          rowsCurrent={rowsCurrent}
          devices={fleetDeviceOptions.options}
          orgId={currentOrgId ?? undefined}
          site={siteFromHash.scope.status === 'resolved' ? siteFromHash.scope.site : undefined}
        />
      )}

      {!siteHeld && <StateRegion label={t('alertsPage.alerts')}>
        {held ? (
          <UnreadableFilterState onClear={clearFilters} testId="alerts-filter-unreadable" />
        ) : searchTooLong ? (
          <p role="alert" data-testid="alert-search-too-long" className="text-sm">
            {t('alertFilters.searchTooLong', { max: MAX_SEARCH_LENGTH })}
          </p>
        ) : waitsForPermissions && permissionsFailed ? (
          <div role="alert" data-testid="alerts-permissions-error" className="flex items-center gap-3 text-sm">
            <span>{t('alertsPage.failedToFetchAlerts')}</span>
            <button type="button" onClick={() => void readPermissions()} className="rounded-md border px-3 py-1.5 font-medium hover:bg-muted">
              {t('alertsPage.tryAgain')}
            </button>
          </div>
        ) : waitsForRows ? (
          <div role="status" data-state-loading="" className="flex items-center justify-center py-12">
            <div className="text-center">
              <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
              <p className="mt-4 text-sm text-muted-foreground">{t('alertsPage.loadingAlerts')}</p>
            </div>
          </div>
        ) : listFailed && error ? (
          <LoadErrorState
            error={error}
            title={deviceFiltered && error.kind !== 'timeout' ? t('devices:deviceList.advancedFilterFailed') : t('alertsPage.failedToFetchAlerts')}
            onRetry={retryList}
            testId={deviceFiltered ? 'alert-device-filter-error' : 'alert-list-fetch-error'}
          />
        ) : noDevices ? (
          // No devices are enrolled yet, so "all clear" would be a false health
          // signal. Point the user at enrolling their first device instead.
          <EmptyState
            icon={<HardDriveDownload className="h-7 w-7" />}
            title={canAddDevice || !permissionsKnown ? t('alertsPage.noDevicesTitle') : t('alertsPage.noDevicesAskAdministrator')}
            headingLevel={2}
            // The Add device dialog opens only with this permission. Until it is known, neither the button nor "ask an administrator".
            description={canAddDevice ? t('alertsPage.noDevicesInstallAgentToSeeAlerts') : undefined}
            testId="alerts-empty-no-devices"
            action={canAddDevice && (
              <a
                href="/devices#add-device"
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 transition"
              >
                <HardDriveDownload className="h-4 w-4" />
                {t('alertsPage.installYourFirstDevice')}
              </a>
            )}
          />
        ) : showEmptyState && (deviceStatus === 'loading' || (deviceStatus === 'success' && verdict === null)) ? (
          // Device status or monitors not yet known — show a neutral spinner rather than
          // flashing "no devices", "nothing is watched" or "your fleet is healthy".
          <div className="flex items-center justify-center py-16" role="status" aria-label={t('alertsPage.loadingAlerts')} data-state-loading="" data-testid="alerts-device-status-loading">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          </div>
        ) : showEmptyState && deviceStatus === 'error' ? (
          // The devices request failed, so we cannot prove the fleet is empty OR
          // healthy. State the one fact we have (no active alerts) and flag the
          // unknown device status instead of asserting all-clear.
          <EmptyState
            icon={<HardDriveDownload className="h-7 w-7" />}
            title={t('alertsPage.noActiveAlerts')}
            headingLevel={2}
            description={t('alertsPage.deviceStatusUnavailable')}
            testId="alerts-empty-device-status-unknown"
          />
        ) : showEmptyState && verdict === 'all' ? (
          <EmptyState
            icon={<CheckCircle className="h-7 w-7 text-success" />}
            title={t('alertsPage.allClear')}
            headingLevel={2}
            description={t('alertsPage.noActiveAlertsYourFleetIsHealthy')}
            testId="alerts-empty-all-clear"
            action={setUpMonitors(false)}
          />
        ) : showEmptyState && (verdict === 'none' || verdict === 'some') ? (
          <EmptyState
            icon={<EyeOff className="h-7 w-7" />}
            title={verdict === 'none' ? t('monitorCoverage.noneTitle') : t('monitorCoverage.someTitle', {
              count: organizationsWithout,
              without: formatNumber(organizationsWithout),
              total: formatNumber(coverage.rows.length),
            })}
            headingLevel={2}
            description={verdict === 'some' ? t('monitorCoverage.someDescription')
              : maySetUpMonitors ? t('monitorCoverage.noneDescription') : t('monitorCoverage.noneAskAdministrator')}
            testId={verdict === 'none' ? 'alerts-empty-nothing-watched' : 'alerts-empty-partly-watched'}
            action={maySetUpMonitors && setUpMonitors(true)}
          />
        ) : showEmptyState ? (
          // Not known: neither "all clear" nor "nothing is watched".
          <EmptyState
            title={t('alertsPage.noActiveAlerts')}
            headingLevel={2}
            description={coverage.state === 'failed' ? undefined : t('monitorCoverage.unknown')}
            intro={coverage.state === 'failed' && <ReadFailed message={t('monitorCoverage.unknown')} onRetry={coverage.retry} />}
            testId="alerts-empty-coverage-unknown"
          />
        ) : (
          <AlertList
            alerts={alerts}
            onSelect={handleSelect}
            onAcknowledge={alert => void actions.acknowledge(alert)}
            onResolve={actions.requestResolve}
            onSuppress={actions.requestSuppress}
            onUnsuppress={alert => void actions.unsuppress(alert)}
            onDismiss={actions.requestDismiss}
            onCreateTicket={serviceManagementMode === 'native' && can('tickets', 'write')
              ? alert => void requestRowTicket(alert)
              : undefined}
            psaTicket={psaTicket.mayCreate ? {
              offered: alert => offersPsaTicket(serviceManagementMode, alert.status),
              onCreate: alert => void psaTicket.create(alert.id),
            } : undefined}
            onBulkAction={handleBulkAction}
            matching={matchingAlerts.matching}
            selectingMatching={matchingAlerts.reading}
            onSelectMatching={() => void matchingAlerts.select()}
            onDropMatching={matchingAlerts.drop}
            bulkSubmitting={bulkSubmitting}
            bulkDone={bulkDone}
            actionsBlocked={actionsBlocked}
            submittingIds={submittingIds}
            alertCorrelationDisabled={alertCorrelationDisabled}
            showOrgColumn={isFleetView}
            total={totalOf === filterKey ? listTotal : null}
            page={page}
            onPageChange={(next) => setPlace({ page: next, pageSize })}
            pageSize={pageSize}
            onPageSizeChange={(size) => setPlace({ page: 1, pageSize: size })}
            rowsCurrent={rowsCurrent}
            onClearFilters={filter !== null || search !== '' ? clearFilters : undefined}
          />
        )}
      </StateRegion>}

      {!siteHeld && detailOpen && selectedAlert && (
        <AlertDetails
          alert={selectedAlert}
          notificationHistory={selectedAlertNotifications}
          notificationHistoryState={notificationsState}
          onRetryNotificationHistory={() => {
            setNotificationsState('loading');
            void fetchAlertDetails(selectedAlert.id);
          }}
          showOrg={isFleetView}
          serviceManagementMode={serviceManagementMode}
          linkedTickets={selectedAlertTickets}
          linkedTicketsFailed={selectedAlertTicketsFailed}
          onTicketCreated={() => void fetchLinkedTickets(selectedAlert.id)}
          isOpen={true}
          onClose={handleCloseDetail}
          onAcknowledge={alert => void actions.acknowledge(alert)}
          onResolve={actions.requestResolve}
          onSuppress={actions.requestSuppress}
          onUnsuppress={alert => void actions.unsuppress(alert)}
          onDismiss={actions.requestDismiss}
          submitting={bulkSubmitting || actions.submittingIds.has(selectedAlert.id)}
        />
      )}

      {!siteHeld && <AlertActionDialogs actions={actions} />}

      {!siteHeld && rowTicket && (
        <CreateTicketFromAlertDialog
          alertId={rowTicket.alert.id}
          alertTitle={rowTicket.alert.title}
          alertSeverity={rowTicket.alert.severity}
          hasOpenTicket={rowTicket.open !== null}
          openTicketNumber={rowTicket.open?.internalNumber ?? null}
          duplicateCheckFailed={rowTicket.checkFailed}
          onClose={() => setRowTicket(null)}
          onCreated={() => setRowTicket(null)}
        />
      )}

      {!siteHeld && pendingBulk && (
        <BulkActionDialog
          action={pendingBulk.action}
          asked={pendingBulk.alerts}
          listed={selectableAlerts}
          onPage={alerts}
          disabled={bulkSubmitting || actionsBlocked}
          onlyIfStale={staleOnly}
          onCancel={() => setPendingBulk(null)}
          onConfirm={(unchanged, until) => void executeBulkAction(pendingBulk.action, unchanged, until)}
        />
      )}
    </div>
  );
}
