import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Info, Link2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { useLive } from '@/hooks/useLive';
import { fetchWithAuth } from '../../stores/auth';
import { DeviceCell } from '../shared/list';
import { EntityLink } from '../shared/EntityLink';
import { listRowSelection } from '../shared/list/rowSelection';
import { SelectPageBox, SelectRowBox } from '../shared/list/SelectBoxes';
import { useListFocus } from '../shared/list/useListFocus';
import { useListSelection } from '../shared/list/useListSelection';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import NetworkChangeDetailModal from './NetworkChangeDetailModal';
import { ResponsiveTable, DataCard, CardField, CardActions } from '../shared/ResponsiveTable';
import {
  NETWORK_EVENT_TYPES,
  eventTypeConfig,
  formatDateTime,
  type NetworkChangeEvent
} from './networkTypes';
import { useDiscoveryFilters } from './useDiscoveryFilters';
import { missingProfileName } from './profileNames';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { formatNumber } from '@/lib/i18n/format';
import { LoadErrorState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { CHANGES_PAGE_SIZE, readChanges, readMoreChanges, type LoadedChanges } from './networkChangePages';

const NO_CHANGES: NetworkChangeEvent[] = [];

const changeId = (change: NetworkChangeEvent) => change.id;
const changeName = (change: NetworkChangeEvent) => change.hostname || change.ipAddress;

type SiteOption = {
  id: string;
  name: string;
};

type ProfileOption = {
  id: string;
  name: string;
  siteId: string | null;
  recordsChanges: boolean;
};

type NetworkChangesPanelProps = {
  currentOrgId: string | null;
  siteOptions: SiteOption[];
  timezone?: string;
  /**
   * The site the page's hash names (`#changes/site/<id>`). With `onSiteChange`
   * the hash owns the site filter: the dropdown shows it and writes it back.
   */
  siteId?: string;
  onSiteChange?: (siteId: string | null, resetFilters?: boolean) => void;
  /** The page has not cleared reads yet (its site is still resolving): fetch nothing. */
  readsHeld?: boolean;
};

/** The instant a text names, within the years the field takes; a year still being typed (0002) is none yet. */
function toInstant(value: string | undefined): Date | null {
  const date = value ? new Date(value) : null;
  const year = date?.getFullYear();
  return date && year !== undefined && year >= 1970 && year <= 9999 ? date : null;
}

/** The start time as the address holds it (an instant), for the `datetime-local` field. */
function toLocalInput(iso: string | undefined): string {
  const date = toInstant(iso);
  if (!date) return '';
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

async function extractError(response: Response, fallback: string): Promise<string> {
  const data = await response.json().catch(() => null);
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    if (typeof record.error === 'string' && record.error.trim().length > 0) {
      return record.error;
    }
    if (typeof record.message === 'string' && record.message.trim().length > 0) {
      return record.message;
    }
  }
  return `${fallback} (HTTP ${response.status})`;
}

export default function NetworkChangesPanel({
  currentOrgId,
  siteOptions,
  timezone,
  siteId,
  onSiteChange,
  readsHeld = false
}: NetworkChangesPanelProps) {
  const { t } = useTranslation('discovery');
  // Null until a read of this organization and site answered.
  const [loaded, setLoaded] = useState<LoadedChanges | null>(null);
  const loadedRef = useRef<LoadedChanges | null>(null);
  const changes = loaded?.rows ?? NO_CHANGES;
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<LoadError | null>(null);
  const [profiles, setProfiles] = useState<ProfileOption[]>([]);
  const [profilesLoaded, setProfilesLoaded] = useState(false);
  const [profilesError, setProfilesError] = useState(false);
  const [profilesLoadError, setProfilesLoadError] = useState<LoadError | null>(null);
  const [filters, setFilters] = useDiscoveryFilters('changes');
  const profileFilter = filters.profile ?? 'all';
  const eventType = NETWORK_EVENT_TYPES.find((type) => type === filters.type) ?? 'all';
  // What still needs someone is shown first; the address names only another choice.
  const acknowledged = filters.ack === 'all' || filters.ack === 'true' ? filters.ack : 'false';
  const since = toInstant(filters.since)?.toISOString() ?? '';
  // What is being typed, as typed: a half-typed year must not come back changed.
  // It goes as soon as the filter is another one than this field set (Back, a link).
  const [sinceDraft, setSinceDraft] = useState<{ text: string; since: string | undefined } | null>(null);
  if (sinceDraft && sinceDraft.since !== filters.since) setSinceDraft(null);
  const baselineFilter = filters.baseline ?? null;
  const [ownSite, setOwnSite] = useState('all');
  const changesRequest = useRef(0);
  // The hash owns the site when the page hands it over; otherwise the dropdown's own state does.
  const siteFilter = onSiteChange ? (siteId ?? 'all') : ownSite;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [bulkNotes, setBulkNotes] = useState('');
  const [bulkWorking, setBulkWorking] = useState(false);
  const { can } = usePermissions();
  // Without the permission nothing is offered. Refused all the same: the panel says so.
  const mayAcknowledge = can('alerts', 'acknowledge');
  const [ackRefused, setAckRefused] = useState(false);
  const canAcknowledge = mayAcknowledge && !ackRefused;
  const [linkRefused, setLinkRefused] = useState(false);
  const canLinkDevice = can('devices', 'write') && !linkRefused;
  const [detailEventId, setDetailEventId] = useState<string | null>(null);
  const [startAtLink, setStartAtLink] = useState(false);
  const openEvent = (id: string, atLink = false) => {
    setStartAtLink(atLink);
    setDetailEventId(id);
  };
  const linkedDeviceIds = useMemo(
    () => [...new Set(changes.map((change) => change.linkedDeviceId).filter((id): id is string => !!id))],
    [changes]
  );
  const linkedDeviceOptions = useDeviceOptions({
    orgId: currentOrgId ?? undefined,
    includeIds: linkedDeviceIds,
    enabled: linkedDeviceIds.length > 0,
  });

  const fetchProfiles = useCallback(async () => {
    setProfilesLoaded(false);
    setProfilesError(false);
    setProfilesLoadError(null);
    if (readsHeld) return;
    const params = new URLSearchParams();
    if (currentOrgId) params.set('orgId', currentOrgId);
    const query = params.toString();

    try {
      const response = await fetchWithAuth(`/discovery/profiles${query ? `?${query}` : ''}`);
      if (!response.ok) {
        throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      }

      const payload = await response.json();
      const items = Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload)
          ? payload
          : [];

      const mapped: ProfileOption[] = items
        .map((row: Record<string, unknown>) => {
          const id = typeof row.id === 'string' ? row.id : null;
          const name = typeof row.name === 'string' ? row.name : null;
          if (!id || !name) return null;
          // A profile records discovery-scan change events only when the master
          // Alerting switch is on AND at least one recording sub-toggle is set —
          // the worker gates each insert on `enabled && alertOn{New,Changed,...}`
          // (assetApproval.ts), so `enabled: true` with every sub-toggle off
          // still records nothing. Mirror that here so the hint stays accurate.
          const alert = (row.alertSettings && typeof row.alertSettings === 'object')
            ? row.alertSettings as Record<string, unknown>
            : null;
          const recordsChanges = !!(alert
            && alert.enabled === true
            && [alert.alertOnNew, alert.alertOnChanged, alert.alertOnDisappeared]
              .some((flag) => flag === true));
          const siteId = typeof row.siteId === 'string' ? row.siteId : null;
          return { id, name, siteId, recordsChanges };
        })
        .filter((row: ProfileOption | null): row is ProfileOption => row !== null);

      setProfiles(mapped);
      setProfilesLoaded(true);
    } catch (profilesFetchError) {
      // Mark the profiles fetch as settled-with-error so the empty state
      // resolves to the generic message (not a perpetual spinner, not the
      // setup CTA).
      setProfilesError(true);
      setProfilesLoadError(loadErrorFromThrown(profilesFetchError));
    }
  }, [currentOrgId, readsHeld]);

  const changesKey = useMemo(() => {
    const params = new URLSearchParams();
    if (currentOrgId) params.set('orgId', currentOrgId);
    if (siteFilter !== 'all') params.set('siteId', siteFilter);
    if (profileFilter !== 'all') params.set('profileId', profileFilter);
    if (baselineFilter) params.set('baselineId', baselineFilter);
    if (eventType !== 'all') params.set('eventType', eventType);
    if (acknowledged !== 'all') params.set('acknowledged', acknowledged);
    if (since) params.set('since', since);
    return params.toString();
  }, [currentOrgId, profileFilter, baselineFilter, eventType, acknowledged, since, siteFilter]);

  const showChanges = useCallback((next: LoadedChanges | null) => {
    loadedRef.current = next;
    setLoaded(next);
  }, []);

  const rowsScope = useRef(`${currentOrgId}|${siteFilter}`);

  const live = useLive();
  const fetchChanges = useCallback(async () => {
    if (!live.current) return;
    // Only the latest request may set rows: an answer for an earlier filter
    // (another site) must not land after the filter moved on.
    const request = ++changesRequest.current;
    setLoading(true);
    setError(null);
    setLoadError(null);
    setMoreError(null);
    // Held: the page's site has not resolved. Show no rows (they belong to the
    // previous filter) and stay loading; the callback changes when the hold
    // lifts, which re-runs the effect below.
    if (readsHeld) {
      showChanges(null);
      return;
    }

    // Rows of another organization or site do not stay while this one's load.
    const scope = `${currentOrgId}|${siteFilter}`;
    if (rowsScope.current !== scope) {
      rowsScope.current = scope;
      showChanges(null);
    }

    // The same list again (a refresh, or after an action) comes back as long as it was.
    const shown = loadedRef.current?.key === changesKey ? loadedRef.current : null;
    try {
      const next = await readChanges(changesKey, shown?.read);
      if (request !== changesRequest.current) return;
      showChanges(next);
    } catch (fetchError) {
      if (request !== changesRequest.current) return;
      // Rows read with other filters never stand in for the ones that failed.
      if (!shown) showChanges(null);
      setLoadError(loadErrorFromThrown(fetchError));
    } finally {
      if (request === changesRequest.current) setLoading(false);
    }
  }, [changesKey, currentOrgId, siteFilter, readsHeld, showChanges, live]);

  // The list as it is when an action ends, not as it was when it started.
  const refetchChanges = useRef(fetchChanges);
  refetchChanges.current = fetchChanges;

  const loadMore = async () => {
    if (!loaded || loading || loadingMore) return;
    const request = ++changesRequest.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const next = await readMoreChanges(loaded);
      if (request === changesRequest.current) showChanges(next);
    } catch (moreFailure) {
      if (request === changesRequest.current) setMoreError(loadErrorFromThrown(moreFailure));
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    void fetchProfiles();
  }, [fetchProfiles]);

  useEffect(() => {
    fetchChanges();
  }, [fetchChanges]);

  // Its events name the subnet; the address holds only the id.
  const baselineSubnet = baselineFilter ? changes.find((change) => change.baselineId === baselineFilter)?.baselineSubnet : null;

  const profileById = useMemo(
    () => new Map(profiles.map((profile) => [profile.id, profile])),
    [profiles]
  );

  // Discovery-scan change events are only recorded for profiles that have
  // Alerting enabled with a recording sub-toggle on (assetApproval.ts gates
  // `shouldAlert` on `alertSettings.enabled && alertOn*`, and discoveryWorker.ts
  // only inserts a network_change_event when `shouldAlert` is true). Surface
  // that prerequisite in the empty state so an empty Changes tab isn't misread
  // as a bug. Assumes the profile list from /discovery/profiles is complete
  // (it is currently unpaginated).
  const alertingPrerequisite = useMemo<
    { state: 'profile-disabled' | 'all-disabled'; profileName?: string } | null
  >(() => {
    // A baseline records by its own alert settings, whatever its site's profiles say.
    if (profiles.length === 0 || baselineFilter) return null;

    if (profileFilter !== 'all') {
      const selected = profileById.get(profileFilter);
      if (selected && !selected.recordsChanges) {
        return { state: 'profile-disabled', profileName: selected.name };
      }
      return null;
    }

    // No specific profile selected: scope the check to the active site filter so
    // a disabled site isn't masked by an enabled profile elsewhere in the org.
    const inScope = siteFilter === 'all'
      ? profiles
      : profiles.filter((profile) => profile.siteId === siteFilter);
    if (inScope.length > 0 && inScope.every((profile) => !profile.recordsChanges)) {
      return { state: 'all-disabled' };
    }
    return null;
  }, [profiles, profileById, profileFilter, baselineFilter, siteFilter]);

  const deviceById = useMemo(
    () => new Map(linkedDeviceOptions.options.map((device) => [device.id, {
      id: device.id,
      label: deviceDisplayLabel(device.displayName, device.hostname, device.id),
      hostname: device.hostname,
    }])),
    [linkedDeviceOptions.options]
  );

  const detailEvent = useMemo(
    () => changes.find((change) => change.id === detailEventId) ?? null,
    [changes, detailEventId]
  );

  // The rows of the former filter stay until the answer for this one, to be looked at only.
  const outdated = loaded !== null && loaded.key !== changesKey;
  const selectableEventIds = useMemo(
    () => new Set(outdated ? [] : changes.filter((change) => !change.acknowledged).map(changeId)),
    [changes, outdated]
  );
  const selection = useListSelection<NetworkChangeEvent>({
    getRowId: changeId,
    isSelectable: (change) => {
      if (outdated) return { reason: t('networkChangesPanel.loading') };
      return !change.acknowledged || { reason: t('networkChangesPanel.status.acknowledged') };
    },
    resetKey: changesKey,
    presentIds: selectableEventIds
  });
  const ticks = listRowSelection(selection, { rows: changes, getRowId: changeId, rowLabel: changeName });
  // The count beside the button and the request speak of these events.
  const selectedUnacknowledgedIds = [...selectableEventIds].filter(selection.isSelected);

  const acknowledgeEvent = useCallback(async (eventId: string, notes?: string) => {
    setError(null);
    setInfo(null);

    const response = await fetchWithAuth(`/network/changes/${eventId}/acknowledge`, {
      method: 'POST',
      body: JSON.stringify(notes ? { notes } : {})
    });

    if (!response.ok) {
      if (response.status === 403) {
        setAckRefused(true);
      }
      throw new Error(await extractError(response, t('networkChangesPanel.errors.acknowledgeEvent')));
    }

    setInfo(t('networkChangesPanel.messages.eventAcknowledged'));
    await refetchChanges.current();
  }, [t]);

  const linkDevice = useCallback(async (eventId: string, deviceId: string) => {
    setError(null);
    setInfo(null);

    const response = await fetchWithAuth(`/network/changes/${eventId}/link-device`, {
      method: 'POST',
      body: JSON.stringify({ deviceId })
    });

    if (!response.ok) {
      if (response.status === 403) {
        setLinkRefused(true);
      }
      throw new Error(await extractError(response, t('networkChangesPanel.errors.linkDevice')));
    }

    setInfo(t('networkChangesPanel.messages.deviceLinked'));
    await refetchChanges.current();
  }, [t]);

  const handleBulkAcknowledge = async () => {
    if (selectedUnacknowledgedIds.length === 0) return;

    setBulkWorking(true);
    setError(null);
    setInfo(null);

    try {
      const trimmedNotes = bulkNotes.trim();
      let acknowledgedCount = 0;
      let failure: unknown = null;
      // The route takes one page of events at a time.
      for (let start = 0; start < selectedUnacknowledgedIds.length && !failure; start += CHANGES_PAGE_SIZE) {
        const eventIds = selectedUnacknowledgedIds.slice(start, start + CHANGES_PAGE_SIZE);
        try {
          const response = await fetchWithAuth('/network/changes/bulk-acknowledge', {
            method: 'POST',
            body: JSON.stringify({ eventIds, ...(trimmedNotes ? { notes: trimmedNotes } : {}) })
          });
          if (!response.ok) {
            if (response.status === 403) setAckRefused(true);
            throw new Error(await extractError(response, t('networkChangesPanel.errors.acknowledgeSelected')));
          }
          const payload = await response.json().catch(() => null);
          selection.settle({ rowIds: eventIds });
          acknowledgedCount += typeof payload?.acknowledgedCount === 'number' ? payload.acknowledgedCount : eventIds.length;
        } catch (partFailure) {
          failure = partFailure;
          if (start === 0) throw partFailure;
        }
      }

      setInfo(t('networkChangesPanel.messages.acknowledgedCount', { count: acknowledgedCount }));
      if (!failure) setBulkNotes('');
      await refetchChanges.current();
      // After the read, which clears the message of the action before it.
      if (failure) throw failure;
    } catch (bulkError) {
      setError(bulkError instanceof Error ? bulkError.message : t('networkChangesPanel.errors.acknowledgeSelected'));
    } finally {
      setBulkWorking(false);
    }
  };

  // Row pieces shared by the desktop table and the mobile cards.
  const renderSelectCheckbox = (change: NetworkChangeEvent) => (
    <SelectRowBox row={change} id={change.id} selection={ticks} testId={`changes-select-${change.id}`} />
  );
  const renderSelectAll = (testId: string, hideLabel: boolean) => (
    <SelectPageBox
      selection={ticks}
      testId={testId}
      label={t('common:list.selection.selectAll')}
      hideLabel={hideLabel}
      disabled={selectableEventIds.size === 0}
    />
  );

  const renderEventInfo = (change: NetworkChangeEvent) => {
    const type = eventTypeConfig[change.eventType];
    return (
      <>
        <div className="flex items-center gap-2">
          <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${type.color}`}>
            {t(/* i18n-dynamic */ `networkEvents.type.${change.eventType}`)}
          </span>
          <span className="font-mono text-sm">
            {/* The name is the link; an asset without one is opened by its address. */}
            {change.assetId && !change.hostname
              ? <EntityLink kind="networkDevice" id={change.assetId} name={change.ipAddress} />
              : change.ipAddress}
          </span>
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          {change.assetId && change.hostname
            ? <EntityLink kind="networkDevice" id={change.assetId} name={change.hostname} tone="muted" />
            : (change.hostname || t('networkChangesPanel.unknownHost'))} • {change.macAddress ?? t('networkChangesPanel.noMac')}
        </div>
      </>
    );
  };

  const renderStatusBadge = (change: NetworkChangeEvent) => (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${
        change.acknowledged
          ? 'bg-success/15 text-success border-success/30'
          : 'bg-warning/15 text-warning border-warning/30'
      }`}
    >
      {change.acknowledged ? t('networkChangesPanel.status.acknowledged') : t('networkChangesPanel.status.unacknowledged')}
    </span>
  );

  const renderActions = (change: NetworkChangeEvent) => (
    <div className="flex items-center justify-end gap-2">
      <button
        type="button"
        onClick={() => openEvent(change.id)}
        className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted"
      >
        <Info className="h-3.5 w-3.5" />
        {t('networkChangesPanel.actions.details')}
      </button>
      {!change.acknowledged && canAcknowledge && (
        <button
          type="button"
          onClick={() => {
            acknowledgeEvent(change.id).catch((ackError) => {
                setError(ackError instanceof Error ? ackError.message : t('networkChangesPanel.errors.acknowledgeEvent'));
            });
          }}
          disabled={outdated}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          <CheckCircle2 className="h-3.5 w-3.5" />
          {t('networkChangesPanel.actions.ack')}
        </button>
      )}
      {canLinkDevice && (
        <button
          type="button"
          onClick={() => openEvent(change.id, true)}
          disabled={outdated}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Link2 className="h-3.5 w-3.5" />
          {t('networkChangesPanel.actions.link')}
        </button>
      )}
    </div>
  );

  const renderLinkedDevice = (change: NetworkChangeEvent) => {
    const id = change.linkedDeviceId;
    if (!id) return t('networkChangesPanel.notLinked');
    return <DeviceCell device={{ id, name: deviceById.get(id)?.label ?? id, hostname: deviceById.get(id)?.hostname }} showOrg={false} />;
  };

  const resetFilters = () => {
    setSinceDraft(null);
    setOwnSite('all');
    if (onSiteChange && siteId) onSiteChange(null, true);
    else setFilters({ profile: undefined, type: undefined, ack: undefined, since: undefined, baseline: undefined });
  };
  const isNarrowed = siteFilter !== 'all' || profileFilter !== 'all' || eventType !== 'all' || since !== '' || baselineFilter !== null;
  const isFiltered = isNarrowed || acknowledged !== 'false';
  // Without a filter the list leaves out the acknowledged ones, so only "all" may say that there are none.
  const showAcknowledgedButton = (
    <button
      type="button"
      onClick={() => setFilters({ ack: 'all' })}
      className="inline-flex items-center rounded-md border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
    >
      {t('networkChangesPanel.actions.showAcknowledged')}
    </button>
  );
  const genericEmptyState = !isNarrowed && acknowledged === 'all' ? (
    <p className="text-sm font-medium text-foreground">{t('networkChangesPanel.empty.noEventsTitle')}</p>
  ) : !isFiltered ? (
    <div className="space-y-3 text-sm">
      <p className="font-medium text-foreground">{t('networkChangesPanel.empty.noneUnacknowledged')}</p>
      {showAcknowledgedButton}
    </div>
  ) : (
    <div className="space-y-3 text-sm text-muted-foreground">
      <p>{t('networkChangesPanel.empty.filtered')}</p>
      <button
        type="button"
        onClick={resetFilters}
        className="inline-flex items-center rounded-md border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
      >
        {t('networkChangesPanel.actions.clearFilters')}
      </button>
    </div>
  );

  // Don't render the *terminal* empty state until BOTH fetches have settled.
  // The changes fetch (`loading`) and the profiles fetch (`profilesLoaded` /
  // `profilesError`) run as independent effects; without this gate a genuine
  // no-profiles org briefly flashes the generic "no events" copy before the
  // setup CTA appears once profiles resolve. While profiles are still in
  // flight (neither loaded nor errored) we keep showing the loading row.
  const profilesSettled = profilesLoaded || profilesError;
  const emptyStateResolving = changes.length === 0 && (!loaded || loading || !profilesSettled);
  // Nothing to show but the failure: no count, no bulk bar, no empty text.
  const failed = !!loadError && !loaded;
  const countText = !loaded
    ? null
    : !loaded.more
      ? t('networkChangesPanel.eventsLoaded', { count: changes.length })
      : loaded.total === null
        ? t('networkChangesPanel.eventsLoadedMore', { shown: formatNumber(changes.length) })
        : t('networkChangesPanel.eventsLoadedOf', { shown: formatNumber(changes.length), total: formatNumber(loaded.total) });

  // Reached only once profiles have settled (the gate above intercepts the
  // still-loading case). When `profilesLoaded` is false here, it means the
  // profiles fetch errored — fall through to the generic message rather than
  // the setup CTA.
  const renderEmptyState = () =>
    profilesLoaded && profiles.length === 0 && !isFiltered ? (
      <div className="mx-auto max-w-xl space-y-3 text-sm text-muted-foreground" data-testid="changes-no-profiles-hint">
        <div className="space-y-1">
          <p className="font-medium text-foreground">{t('networkChangesPanel.empty.noProfilesTitle')}</p>
          <p>
            {t('networkChangesPanel.empty.noProfilesDescription')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            if (typeof window !== 'undefined') window.location.hash = 'profiles';
          }}
          className="inline-flex items-center rounded-md border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
          data-testid="changes-create-profile"
        >
          {t('networkChangesPanel.actions.goToProfiles')}
        </button>{' '}
        {/* Changes stay when their profile is deleted. */}
        {showAcknowledgedButton}
      </div>
    ) : profilesLoaded && alertingPrerequisite ? (
      <div className="mx-auto max-w-xl space-y-3 text-sm text-muted-foreground" data-testid="changes-alerting-hint">
        {genericEmptyState}
        <p>
          {alertingPrerequisite.state === 'profile-disabled'
            ? t('networkChangesPanel.empty.profileAlertingDisabled', { profile: alertingPrerequisite.profileName })
            : t('networkChangesPanel.empty.alertingDisabled')}
          {' '}<span className="font-medium text-foreground">{t('networkChangesPanel.empty.enableAlerting')}</span>{' '}
          {t('networkChangesPanel.empty.enableAlertingSuffix')}
        </p>
      </div>
    ) : genericEmptyState;

  const focusRoot = useRef<HTMLDivElement>(null);
  useListFocus(focusRoot, t('networkChangesPanel.title'));

  return (
    <div className="space-y-6">
      <div ref={focusRoot} className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-center gap-3">
          <div>
            <h2 className="text-lg font-semibold">{t('networkChangesPanel.title')}</h2>
            <p className="text-sm text-muted-foreground">
              {t('networkChangesPanel.description')}
            </p>
          </div>
          <button
            type="button"
            onClick={() => fetchChanges()}
            className="ml-auto inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
          >
            <RefreshCw className="h-4 w-4" />
            {t('common:actions.refresh')}
          </button>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('common:labels.site')}</label>
            <select
              aria-label={t('common:labels.site')}
              value={siteFilter}
              onChange={(event) => {
                const value = event.target.value;
                // A baseline is one site's.
                // The page takes it off with the site, in one step: Back brings both back.
                if (onSiteChange) onSiteChange(value === 'all' ? null : value);
                else {
                  if (baselineFilter) setFilters({ baseline: undefined });
                  setOwnSite(value);
                }
              }}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="all">{t('networkChangesPanel.options.allSites')}</option>
              {siteOptions.map((site) => (
                <option key={site.id} value={site.id}>
                  {site.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('networkChangesPanel.fields.profile')}</label>
            <select
              aria-label={t('networkChangesPanel.fields.profile')}
              value={profileFilter}
              onChange={(event) => setFilters({ profile: event.target.value === 'all' ? undefined : event.target.value })}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="all">{t('networkChangesPanel.options.allProfiles')}</option>
              {profileFilter !== 'all' && !profileById.has(profileFilter) && (
                <option value={profileFilter}>
                  {missingProfileName(profilesError ? 'failed' : profilesLoaded ? 'known' : 'loading', t)}
                </option>
              )}
              {profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('networkChangesPanel.fields.eventType')}</label>
            <select
              value={eventType}
              onChange={(event) => setFilters({ type: event.target.value === 'all' ? undefined : event.target.value })}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="all">{t('networkChangesPanel.options.allTypes')}</option>
              <option value="new_device">{t('networkEvents.type.new_device')}</option>
              <option value="device_disappeared">{t('networkEvents.type.device_disappeared')}</option>
              <option value="device_changed">{t('networkEvents.type.device_changed')}</option>
              <option value="rogue_device">{t('networkEvents.type.rogue_device')}</option>
            </select>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('networkChangesPanel.fields.acknowledged')}</label>
            <select
              value={acknowledged}
              onChange={(event) => setFilters({ ack: event.target.value === 'false' ? undefined : event.target.value })}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="all">{t('common:labels.all')}</option>
              <option value="false">{t('networkChangesPanel.status.unacknowledged')}</option>
              <option value="true">{t('networkChangesPanel.status.acknowledged')}</option>
            </select>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('networkChangesPanel.fields.since')}</label>
            <input
              type="datetime-local"
              max="9999-12-31T23:59"
              value={sinceDraft?.text ?? toLocalInput(filters.since)}
              onChange={(event) => {
                const next = toInstant(event.target.value)?.toISOString();
                setSinceDraft({ text: event.target.value, since: next });
                setFilters({ since: next });
              }}
              onBlur={() => setSinceDraft(null)}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>
        </div>

        <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
          <button
            type="button"
            onClick={resetFilters}
            className="rounded-md border px-2 py-1 hover:bg-muted"
          >
            {t('networkChangesPanel.actions.resetFilters')}
          </button>
          {countText && <span>{countText}</span>}
        </div>

        {baselineFilter && (
          <div
            className="mt-4 flex items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-sm"
            data-testid="changes-baseline-filter"
          >
            <span>
              {baselineSubnet
                ? t('networkChangesPanel.onlyBaseline', { subnet: baselineSubnet })
                : t('networkChangesPanel.onlyOneBaseline')}
            </span>
            <button
              type="button"
              onClick={() => setFilters({ baseline: undefined })}
              className="ml-auto rounded-md px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {t('networkChangesPanel.actions.allBaselines')}
            </button>
          </div>
        )}

        {ackRefused && (
          <div className="mt-4 rounded-md border border-yellow-500/40 bg-yellow-500/10 px-3 py-2 text-sm text-yellow-800">
            {t('networkChangesPanel.permissionAcknowledge')}
          </div>
        )}
        {linkRefused && (
          <div className="mt-4 rounded-md border border-yellow-500/40 bg-yellow-500/10 px-3 py-2 text-sm text-yellow-800">
            {t('networkChangesPanel.permissionLink')}
          </div>
        )}

        {error && (
          <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}
        {info && (
          <div className="mt-4 rounded-md border border-green-500/40 bg-green-500/10 px-3 py-2 text-sm text-green-700">
            {info}
          </div>
        )}

        {profilesLoadError && (
          <div className="mt-4">
            <LoadErrorState
              error={profilesLoadError}
              onRetry={() => void fetchProfiles()}
              title={t('networkChangesPanel.errors.loadProfileFilters')}
              size="sm"
              testId="changes-profiles-error"
            />
          </div>
        )}

        <StateRegion label={t('networkChangesPanel.title')}>
        {loadError && (
          <div className="mt-4">
            <LoadErrorState
              error={loadError}
              onRetry={() => void fetchChanges()}
              title={t('networkChangesPanel.errors.loadChanges')}
              testId="changes-load-error"
            />
          </div>
        )}

        {!failed && (
        <>
        {mayAcknowledge && <div className="mt-4 flex flex-col gap-2 rounded-md border bg-muted/20 p-3 lg:flex-row lg:items-center">
          <div className="text-sm">
            {t('networkChangesPanel.selectedUnacknowledged', { count: selectedUnacknowledgedIds.length })}
          </div>
          <input
            type="text"
            value={bulkNotes}
            onChange={(event) => setBulkNotes(event.target.value)}
            placeholder={t('networkChangesPanel.placeholders.bulkNotes')}
            className="h-9 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
          <button
            type="button"
            onClick={handleBulkAcknowledge}
            disabled={!canAcknowledge || bulkWorking || selectedUnacknowledgedIds.length === 0}
            className="inline-flex items-center justify-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <CheckCircle2 className="h-4 w-4" />
            {bulkWorking ? t('networkChangesPanel.actions.acknowledging') : t('networkChangesPanel.actions.acknowledgeSelected')}
          </button>
        </div>}

        <span role="status" className="sr-only">{selection.announcement}</span>
        <ResponsiveTable
          className="mt-6"
          table={
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {mayAcknowledge && <th className="px-4 py-3">
                    {renderSelectAll('changes-select-all', true)}
                  </th>}
                  <th className="px-4 py-3">{t('networkChangesPanel.columns.event')}</th>
                  <th className="px-4 py-3">{t('networkChangesPanel.fields.profile')}</th>
                  <th className="px-4 py-3">{t('networkChangesPanel.columns.detected')}</th>
                  <th className="px-4 py-3">{t('common:labels.status')}</th>
                  <th className="px-4 py-3">{t('networkChangesPanel.columns.linkedDevice')}</th>
                  <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {emptyStateResolving ? (
                  <tr>
                    <td colSpan={mayAcknowledge ? 7 : 6} className="px-4 py-6 text-center text-sm text-muted-foreground">
                      {t('networkChangesPanel.loading')}
                    </td>
                  </tr>
                ) : changes.length === 0 ? (
                  <tr>
                    <td colSpan={mayAcknowledge ? 7 : 6} className="px-4 py-6 text-center">
                      {renderEmptyState()}
                    </td>
                  </tr>
                ) : (
                  changes.map((change) => {
                    const profileName = change.profileId ? (profileById.get(change.profileId)?.name ?? t('common:states.unknown')) : t('common:states.unknown');

                    return (
                      <tr key={change.id} data-focus-row={change.id} className="transition hover:bg-muted/40">
                        {mayAcknowledge && <td className="px-4 py-3">{renderSelectCheckbox(change)}</td>}
                        <td className="px-4 py-3">{renderEventInfo(change)}</td>
                        <td className="px-4 py-3 text-sm">{profileName}</td>
                        <td className="px-4 py-3 text-sm">{formatDateTime(change.detectedAt, timezone)}</td>
                        <td className="px-4 py-3">{renderStatusBadge(change)}</td>
                        <td className="px-4 py-3 text-sm">{renderLinkedDevice(change)}</td>
                        <td className="px-4 py-3">{renderActions(change)}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          }
          cards={
            emptyStateResolving ? (
              <DataCard>
                <p className="py-2 text-center text-sm text-muted-foreground">{t('networkChangesPanel.loading')}</p>
              </DataCard>
            ) : changes.length === 0 ? (
              <DataCard>
                <div className="py-2 text-center">{renderEmptyState()}</div>
              </DataCard>
            ) : (
              <>
              {mayAcknowledge && <div className="px-1 py-2">{renderSelectAll('changes-select-all-cards', false)}</div>}
              {changes.map((change) => {
                const profileName = change.profileId ? (profileById.get(change.profileId)?.name ?? t('common:states.unknown')) : t('common:states.unknown');

                return (
                  <DataCard key={change.id} rowId={change.id}>
                    <div className="flex items-start gap-3">
                      {mayAcknowledge && <div className="mt-0.5 shrink-0">{renderSelectCheckbox(change)}</div>}
                      <div className="min-w-0 flex-1">{renderEventInfo(change)}</div>
                    </div>
                    <div className="mt-3 space-y-2 border-t pt-3">
                      <CardField label={t('networkChangesPanel.fields.profile')}>{profileName}</CardField>
                      <CardField label={t('networkChangesPanel.columns.detected')}>{formatDateTime(change.detectedAt, timezone)}</CardField>
                      <CardField label={t('common:labels.status')}>{renderStatusBadge(change)}</CardField>
                      <CardField label={t('networkChangesPanel.columns.linkedDevice')}>{renderLinkedDevice(change)}</CardField>
                    </div>
                    <CardActions>{renderActions(change)}</CardActions>
                  </DataCard>
                );
              })}
              </>
            )
          }
        />

        {loaded?.more && (
          <div className="mt-4 flex flex-col items-center gap-2 text-sm text-muted-foreground">
            {moreError && (
              <LoadErrorState
                error={moreError}
                onRetry={() => void loadMore()}
                title={t('networkChangesPanel.errors.loadMore')}
                size="sm"
                testId="changes-load-more-error"
              />
            )}
            {!moreError && (
              <button
                type="button"
                onClick={() => void loadMore()}
                disabled={loading || loadingMore}
                className="rounded-md border px-3 py-1.5 text-sm text-foreground hover:bg-muted disabled:opacity-50"
                data-testid="changes-load-more"
              >
                {loadingMore ? t('networkChangesPanel.actions.loadingMore') : t('networkChangesPanel.actions.loadMore')}
              </button>
            )}
          </div>
        )}
        </>
        )}
        </StateRegion>
      </div>

      <NetworkChangeDetailModal
        open={detailEvent !== null}
        event={detailEvent}
        startAtLink={startAtLink}
        timezone={timezone}
        currentOrgId={currentOrgId}
        canAcknowledge={canAcknowledge}
        canLinkDevice={canLinkDevice}
        onClose={() => setDetailEventId(null)}
        onAcknowledge={acknowledgeEvent}
        onLinkDevice={linkDevice}
      />
    </div>
  );
}
