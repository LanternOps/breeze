import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { OEM_DISPLAY_STATES, type DeviceListQuery, type OemDisplayState, type OemLane } from '@breeze/shared';
import { navigateTo } from '@/lib/navigation';
import { replaceUrl } from '@/lib/replaceUrl';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import type { DeviceRow } from '../../lib/deviceList/types';
import { HostedDeviceList } from '../devices/DevicesPage';
import { DeviceListScopeGate } from '../devices/list/DeviceListScopeGate';
import type { DeviceAction } from '../devices/list/deviceActions';
import type { ActionTargets } from '../shared/list/types';
import { VENDOR_UPDATES_LIST_HASH_PREFIX } from './patchesHash';
import {
  VENDOR_UPDATES_DEFAULT_COLUMNS,
  VENDOR_UPDATES_DEFAULT_SORT,
  VENDOR_UPDATES_INCLUDE,
  VENDOR_UPDATES_LIST_ID,
  adoptVendorUpdatesLink,
  type FleetCountsView,
  fleetCountsView,
  oemUpdateProjection,
  vendorUpdatesColumns,
  vendorUpdatesFilterFields,
  vendorUpdatesQuickFilters,
} from './vendorUpdatesList';

const LIST_TEST_ID = 'vendor-updates-list';
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** What the refresh trigger answered: the state counts of the scope, for one organization view and lane (null: every lane). */
interface FleetCounts {
  orgId: string | null;
  lane: OemLane | null;
  counts: Record<OemDisplayState, number>;
}


/** The counts of `GET /oem-updates/fleet`, or null when the answer has none. */
function parseCounts(body: unknown): Record<OemDisplayState, number> | null {
  const raw = (body as { counts?: unknown } | null)?.counts;
  if (!raw || typeof raw !== 'object') return null;
  const counts = {} as Record<OemDisplayState, number>;
  for (const state of OEM_DISPLAY_STATES) {
    const value = (raw as Record<string, unknown>)[state];
    if (typeof value !== 'number') return null;
    counts[state] = value;
  }
  return counts;
}

/**
 * The Vendor updates tab (#11074) on the shared device list (#13868): one row
 * per device with the `oemUpdate` projection, the states as quick filters.
 *
 * The list never computes a device's pending policy side (it reads as not
 * managed with `pendingRefresh`). `GET /oem-updates/fleet` does, for up to 500
 * devices of the scope, before it answers, and hands the rest to the worker; the
 * tab asks it for one row when it opens, when the organization changes and on
 * Refresh, takes its state counts for the quick filters, and re-reads the list
 * once when the answer has computed devices the list showed as pending. Filtered
 * to exactly one vendor, the list asks it for that lane (`lane=`), again when the
 * vendor changes, so the chips count that vendor's devices (#13852).
 */
export default function VendorUpdatesView() {
  const { t } = useTranslation('patches');
  // Nothing is read, listed or ticked until the switcher resolves: an absent
  // organization must not read as every organization (#14441).
  return (
    <DeviceListScopeGate
      empty={
        <p data-testid="vendor-updates-empty-scope" className="px-6 py-8 text-center text-sm text-muted-foreground">
          {t('vendorUpdates.empty')}
        </p>
      }
    >
      {(context) => <ScopedVendorUpdatesView context={context} />}
    </DeviceListScopeGate>
  );
}

function ScopedVendorUpdatesView({ context }: { context: DeviceListContext }) {
  const { t } = useTranslation('patches');
  const currentOrgId = context.scope === 'org' ? context.orgId : null;

  // Which counts the list's filter calls for (`fleetCountsView`); the refresh asks for `countsLane`.
  const [countsView, setCountsView] = useState<FleetCountsView>({ apply: true, lane: null });
  const countsLane = countsView.lane;
  // The lane the next trigger is for, as the link adoption or `handleRowsLoaded` last decided it.
  const nextLane = useRef(countsLane);

  // A `#vendor-updates&state=…&lane=…` link becomes the list's own filter before
  // the list reads the URL, and again when one is followed while the tab is open
  // (the list then starts over from the URL).
  const [linkKey, setLinkKey] = useState(0);
  useIsomorphicLayoutEffect(() => {
    const adopt = () => {
      const next = adoptVendorUpdatesLink(window.location.hash);
      if (next === null) return false;
      replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
      return true;
    };
    adopt();
    // The counts the list's starting filter calls for: the first refresh asks for its lane.
    const view = fleetCountsView(window.location.hash);
    nextLane.current = view.lane;
    setCountsView(view);
    setLinkKey(1);
    const onHashChange = () => {
      if (adopt()) setLinkKey((key) => key + 1);
    };
    // In the capture phase: before the list reads a hash whose state is not its filter yet.
    window.addEventListener('hashchange', onHashChange, true);
    return () => window.removeEventListener('hashchange', onHashChange, true);
  }, []);

  // --- Refresh trigger
  const [fleet, setFleet] = useState<FleetCounts | null>(null);
  const [stillPending, setStillPending] = useState(0);
  const [triggerFailed, setTriggerFailed] = useState(false);
  // The route needs one organization (a system caller with none picked): nothing computed.
  const [needsOrg, setNeedsOrg] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const [listKey, setListKey] = useState(0);
  const triggerSeq = useRef(0);
  // Per trigger: whether the list has shown a pending device since it was sent,
  // whether it has answered (and how many it left to the worker), and whether
  // the list was re-read for it. One re-read per trigger at most.
  const cycle = useRef({ seenPending: false, done: false, leftToWorker: 0, reread: false });
  // A page of a new vendor showed a pending device: the trigger for that vendor starts having seen it.
  const carrySeenPending = useRef(false);

  const reread = useCallback(() => {
    cycle.current.reread = true;
    setListKey((key) => key + 1);
  }, []);

  const runTrigger = useCallback(async (force: boolean) => {
    const seq = ++triggerSeq.current;
    cycle.current = { seenPending: carrySeenPending.current, done: false, leftToWorker: 0, reread: false };
    carrySeenPending.current = false;
    setRefreshing(true);
    setTriggerFailed(false);
    setNeedsOrg(false);
    try {
      // The org scope is ambient: fetchWithAuth adds the switcher's organization.
      const query = new URLSearchParams({ limit: '1' });
      if (countsLane) query.set('lane', countsLane);
      const response = await fetchWithAuth(`/oem-updates/fleet?${query}`);
      if (seq !== triggerSeq.current) return;
      // A system caller with no organization picked: the route needs one; the list does not.
      if (response.status === 400) {
        console.warn('[VendorUpdatesView] the refresh needs one organization (400)');
        setFleet(null);
        setStillPending(0);
        setNeedsOrg(true);
        if (force) reread();
        return;
      }
      if (!response.ok) throw new Error(`vendor updates refresh failed: ${response.status}`);
      const body = await response.json();
      if (seq !== triggerSeq.current) return;
      const counts = parseCounts(body);
      if (!counts) throw new Error('vendor updates refresh answered without counts');
      const leftToWorker = typeof body?.pendingRefresh === 'number' ? body.pendingRefresh : 0;
      setFleet({ orgId: currentOrgId, lane: countsLane, counts });
      setStillPending(leftToWorker);
      cycle.current.done = true;
      cycle.current.leftToWorker = leftToWorker;
      if (force || cycle.current.seenPending) reread();
    } catch (error) {
      if (seq !== triggerSeq.current) return;
      console.error('[VendorUpdatesView] refresh failed', error);
      // Counts from an earlier answer must not stand beside a failed refresh.
      setFleet(null);
      setStillPending(0);
      setTriggerFailed(true);
    } finally {
      if (seq === triggerSeq.current) setRefreshing(false);
    }
  }, [currentOrgId, countsLane, reread]);

  // Not before the link is adopted (`linkKey`): the first refresh is for the list's starting lane.
  const listReady = linkKey > 0;
  useEffect(() => {
    if (!listReady) return;
    void runTrigger(false);
    return () => { triggerSeq.current += 1; };
  }, [runTrigger, listReady]);

  // Every row the list has shown, by row id: what a row action acts on.
  const seenRows = useRef(new Map<string, DeviceRow>());
  const handleRowsLoaded = useCallback((rows: DeviceRow[]) => {
    for (const row of rows) seenRows.current.set(row.rowId, row);
    // The list has written its filter, search and class to the URL by the time a page arrives.
    const view = fleetCountsView(window.location.hash);
    setCountsView((prev) => (prev.apply === view.apply && prev.lane === view.lane ? prev : view));
    const hasPending = rows.some((row) => oemUpdateProjection(row)?.pendingRefresh);
    if (view.lane !== nextLane.current) {
      // A new vendor sends the trigger again, for that lane (`runTrigger` follows
      // `countsLane`): that trigger, not the one before it, re-reads this page.
      nextLane.current = view.lane;
      carrySeenPending.current = hasPending;
      return;
    }
    if (!hasPending) return;
    const current = cycle.current;
    current.seenPending = true;
    // A page read before the refresh committed: read it again, once. Devices the
    // refresh left to the worker stay pending until it lands.
    if (current.done && !current.reread && current.leftToWorker === 0) reread();
  }, [reread]);

  // --- Row action: the device's own vendor updates, on its Patches tab. In the
  // row menu, as on the Compliance tab: inline, its three words wrapped the
  // button and widened the sticky actions column over the last data column.
  const pageActions = useMemo<DeviceAction[]>(() => {
    const isAgent = (row: DeviceRow) => row.class === 'agent';
    const rowOf = (targets: ActionTargets<DeviceListQuery>) =>
      targets.mode === 'ids' ? seenRows.current.get(targets.ids[0] ?? '') : undefined;
    return [
      {
        id: 'view-vendor-updates',
        label: t('vendorUpdates.actions.view'),
        appliesTo: () => true,
        visibleFor: isAgent,
        surfaces: ['row'],
        run: async (targets) => {
          const row = rowOf(targets);
          if (row && isAgent(row)) await navigateTo(`/devices/${row.id}#patches`);
        },
      },
    ];
  }, [t]);

  const columns = useMemo(() => vendorUpdatesColumns(t), [t]);
  const filterFields = useMemo(() => vendorUpdatesFilterFields(t), [t]);
  const counts = countsView.apply && fleet && fleet.orgId === currentOrgId && fleet.lane === countsLane ? fleet.counts : null;
  const quickFilters = useMemo(() => vendorUpdatesQuickFilters(t, counts), [t, counts]);

  return (
    <div className="space-y-4" data-testid="vendor-updates-view">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-3xl text-sm text-muted-foreground">{t('vendorUpdates.description')}</p>
        <button
          type="button"
          data-testid="vendor-updates-refresh"
          onClick={() => void runTrigger(true)}
          disabled={refreshing}
          className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin')} aria-hidden="true" />
          {t('vendorUpdates.refresh')}
        </button>
      </div>

      {triggerFailed && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive-ink">
          <span>{t('vendorUpdates.refreshError')}</span>
          <button
            type="button"
            data-testid="vendor-updates-retry"
            onClick={() => void runTrigger(true)}
            className="rounded-md border border-destructive/40 px-2 py-1 font-medium hover:bg-destructive/10"
          >
            {t('vendorUpdates.retry')}
          </button>
        </div>
      )}
      {needsOrg && (
        <div role="status" data-testid="vendor-updates-pick-org" className="rounded-md border bg-muted/40 px-4 py-2 text-sm text-muted-foreground">
          {t('vendorUpdates.pickOrganizationToRefresh')}
        </div>
      )}
      {!triggerFailed && stillPending > 0 && (
        <div role="status" data-testid="vendor-updates-pending-notice" className="rounded-md border bg-muted/40 px-4 py-2 text-sm text-muted-foreground">
          {t('vendorUpdates.pendingNotice', { count: stillPending })}
        </div>
      )}

      {linkKey > 0 && (
        <HostedDeviceList
          key={linkKey}
          context={context}
          list={{
            listId: VENDOR_UPDATES_LIST_ID,
            hashPrefix: VENDOR_UPDATES_LIST_HASH_PREFIX,
            label: t('patchesPage.tabs.vendorUpdates'),
            include: VENDOR_UPDATES_INCLUDE,
            defaultSort: VENDOR_UPDATES_DEFAULT_SORT,
            extraColumns: columns,
            defaultColumns: VENDOR_UPDATES_DEFAULT_COLUMNS,
            filterFields,
            quickFilters,
            pageActions,
            onRowsLoaded: handleRowsLoaded,
            refreshKey: listKey,
            emptyState: <p className="px-6 py-8 text-center text-sm text-muted-foreground">{t('vendorUpdates.empty')}</p>,
            testId: LIST_TEST_ID,
          }}
        />
      )}
    </div>
  );
}
