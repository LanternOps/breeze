import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Inbox, KeyRound, MonitorSmartphone, RefreshCw } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { usePreAssignmentGate } from '../../stores/featuresStore';
import { navigateTo } from '../../lib/navigation';
import { OrgRequiredState } from '../shared/OrgRequiredState';
import { showToast } from '../shared/Toast';
import PreAssignmentDenied, { readPreAssignmentDenial, type PreAssignmentDenial } from './PreAssignmentDenied';
import { usePreAssignmentPartner } from '../../lib/preAssignmentPartner';
import { preAssignmentPath } from '../../lib/preAssignmentPath';
import AssignParkedDeviceDialog, { type ParkedDeviceSummary } from './AssignParkedDeviceDialog';
import { useHashState } from '../../lib/useHashState';
import { usePageHistory } from '../../lib/usePageHistory';
import { PageHeader } from '../shared/PageHeader';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import DeployKeysPanel from './deployKeys/DeployKeysPanel';
import { DEPLOY_KEY_NAME_HASH, PARKED_KEY_NAME_HASH } from './deployKeys/deployKeyHash';
import '../../lib/i18n';
import { replaceUrl } from '../../lib/replaceUrl';
import { useDeviceListPreview } from './list/useDeviceListPreview';
import { MAX_BATCH, UnassignedDevicesList } from './UnassignedDevicesList';
import { formatDateTime } from '@/lib/dateTimeFormat';

/** One row of GET /pre-assignment/devices. Identity fields are device-reported. */
export interface ParkedDeviceRow extends ParkedDeviceSummary {
  agentVersion: string;
  status: string;
  parkedAt: string;
  lastSeenAt: string | null;
  deployKeyName: string | null;
}

/**
 * The page's two tabs (#8318 wave D-2). The hash leads with `deploy-keys` on
 * the key tab; on the device tab it leads with the device whose assign dialog
 * is open. The shared list's own keys (`sort=…`, `size=…`) follow after `&`.
 */
const TABS = ['devices', 'deploy-keys'] as const;
type UnassignedTab = (typeof TABS)[number];
const DEPLOY_KEYS_TAB: UnassignedTab = 'deploy-keys';
const TAB_TEST_ID_PREFIX = 'unassigned-tab-';

/** `assign=<id>,<id>`: the devices whose shared assign dialog is open. */
const BATCH_HASH_KEY = 'assign';

/** The key tab, on the keys of one name when a name is given. */
function deployKeysHref(name?: string): string {
  return `#${DEPLOY_KEYS_TAB}${name ? `&${DEPLOY_KEY_NAME_HASH}=${encodeURIComponent(name)}` : ''}`;
}

/** The hash's leading segment (before the first `&`), unless it is a `key=value` pair. */
function leadingToken(hash: string): string {
  const first = hash.replace(/^#/, '').split('&', 1)[0] ?? '';
  if (first.includes('=')) return '';
  try {
    return decodeURIComponent(first);
  } catch {
    return '';
  }
}

/** The hash names the device whose assign dialog is open (URL state convention). */
function parseHashDeviceId(hash: string): string | null | undefined {
  const token = leadingToken(hash);
  if (token === DEPLOY_KEYS_TAB) return null;
  return token.length > 0 ? token : undefined;
}

function parseHashTab(hash: string): UnassignedTab | undefined {
  return leadingToken(hash) === DEPLOY_KEYS_TAB ? DEPLOY_KEYS_TAB : undefined;
}

/** The deploy key whose waiting devices the address asks for. */
function parseParkedKey(hash: string): string | null {
  return parseHashGrammar(hash, [DEPLOY_KEYS_TAB]).params[PARKED_KEY_NAME_HASH]?.join(',') ?? null;
}

/**
 * Sets the hash's leading segment (a device id or the key tab), keeping the
 * `key=value` pairs after it. Opening something pushes a history entry, as
 * before; clearing it replaces the current one.
 */
function writeHash(token: string | null) {
  if (typeof window === 'undefined') return;
  const pairs = window.location.hash.replace(/^#/, '').split('&').filter((seg) => seg.includes('='));
  if (token) {
    window.location.hash = [encodeURIComponent(token), ...pairs].join('&');
  } else if (window.location.hash) {
    const rest = pairs.join('&');
    replaceUrl(window.location.pathname + window.location.search + (rest ? `#${rest}` : ''));
  }
}

/**
 * Devices enrolled with a partner deploy key wait in the partner's holding
 * area until someone assigns them: a full partner admin, or a technician
 * limited to selected orgs while the partner's technician triage is on
 * (#8318 §9, wave H). The API refuses everyone else with 403. Only full
 * partner admins see the second tab. It manages
 * the partner's deploy-key switch and its deploy keys (#8318 wave D-2).
 */
/**
 * The Unassigned Devices surface exists only while the platform's
 * PRE_ASSIGNMENT_ENROLLMENT_ENABLED switch is on (runtime /config). With it
 * off the page renders nothing and sends the user to the device list; the
 * pre-assignment API itself stays available to full partner admins.
 */
export default function UnassignedDevicesPage() {
  const { enabled, loaded } = usePreAssignmentGate();
  useEffect(() => {
    if (loaded && !enabled) void navigateTo('/devices', { replace: true });
  }, [loaded, enabled]);
  if (!loaded || !enabled) return null;
  return <UnassignedDevicesContent />;
}

function UnassignedDevicesContent() {
  const { t } = useTranslation('devices');
  usePageHistory();
  // The rows with the partner they were read for: rows of another partner are never shown.
  const [loaded, setLoaded] = useState<{ partnerId: string | null; rows: ParkedDeviceRow[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [activeId, setActiveId] = useHashState<string | null>(null, parseHashDeviceId);
  const [bulkOpen, setBulkOpen] = useState(false);
  // The batch chosen in the shared list.
  const [batchIds, setBatchIds] = useHashState<string[] | null>(null, (hash) => parseHashGrammar(hash, []).params[BATCH_HASH_KEY] ?? null);
  const showBatch = useCallback((ids: string[] | null) => {
    setBatchIds(ids);
    const hash = writeHashKeys(window.location.hash, { [BATCH_HASH_KEY]: ids }, []);
    if (hash !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + hash);
  }, [setBatchIds]);
  // The name of the deploy key whose devices the list shows; null shows all.
  const [parkedKey, setParkedKey] = useHashState<string | null>(null, parseParkedKey);
  const showAllParked = () => {
    setParkedKey(null);
    replaceUrl(window.location.pathname + window.location.search + writeHashKeys(window.location.hash, { [PARKED_KEY_NAME_HASH]: null }, [DEPLOY_KEYS_TAB]));
  };
  // Bumped when an assignment completes: the shared list starts again with nothing ticked.
  const [listGeneration, setListGeneration] = useState(0);
  const [tab, setTab] = useHashState<UnassignedTab>('devices', parseHashTab);
  // The shared list is always shown now; the page table is unreachable and goes in W3b (#13852).
  const preview = useDeviceListPreview();
  // A 403 is a permission (or MFA) state, not a transient failure: show it
  // instead of the page chrome and a raw server error.
  const [denial, setDenial] = useState<PreAssignmentDenial | null>(null);
  // From the list (`access.fullAdmin`) once it answers. Until then, or when
  // the list read fails, the session's own partner-wide right decides
  // (`canManagePartnerWide`, the rule the API's `fullAdmin` uses), so a full
  // admin keeps the key tab and `#deploy-keys` without the list. A technician
  // never sees the key tab (§9.2).
  const [listFullAdmin, setFullAdmin] = useState<boolean | null>(null);
  const sessionPartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  const fullAdmin: boolean | null = listFullAdmin ?? (sessionPartnerWide === true ? true : null);
  const partner = usePreAssignmentPartner();
  const partnerId = partner.status === 'ready' ? partner.partnerId : null;
  const devices = useMemo(
    () => (loaded !== null && loaded.partnerId === partnerId ? loaded.rows : []),
    [loaded, partnerId],
  );

  const listed = useMemo(
    () => (parkedKey === null ? devices : devices.filter((d) => d.deployKeyName === parkedKey)),
    [devices, parkedKey],
  );

  // Only the latest read may change the page: an answer for an earlier partner is dropped.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    // Bumped also when there is no partner to read for, so a read still in flight is dropped.
    const seq = ++loadSeq.current;
    if (partner.status !== 'ready') return;
    const current = () => seq === loadSeq.current;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetchWithAuth(preAssignmentPath('/pre-assignment/devices', partner.partnerId));
      if (!current()) return;
      if (response.status === 403) {
        const denied = await readPreAssignmentDenial(response);
        if (current()) setDenial(denied);
        return;
      }
      setDenial(null);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(typeof body?.error === 'string' ? body.error : t('unassignedDevices.loadFailed'));
      }
      const body = await response.json();
      if (!current()) return;
      const list: ParkedDeviceRow[] = Array.isArray(body?.devices) ? body.devices : [];
      // An API without `access` (before wave H) answers only full partner admins.
      setFullAdmin(body?.access ? body.access.fullAdmin === true : true);
      setLoaded({ partnerId: partner.partnerId, rows: list });
      setSelected((prev) => new Set([...prev].filter((id) => list.some((d) => d.id === id))));
    } catch (err) {
      if (current()) setLoadError(err instanceof Error ? err.message : t('unassignedDevices.loadFailed'));
    } finally {
      if (current()) setLoading(false);
    }
  }, [partner, t]);

  useEffect(() => { void load(); }, [load]);

  // The key tab counts anew each time it opens, so its number may be of devices that enrolled
  // after this page's read. Its link reads again, and the earlier rows do not stand in for the answer.
  const keyReadFor = useRef<string | null | undefined>(undefined);
  useLayoutEffect(() => {
    if (keyReadFor.current === undefined) {
      // The key the page opened with: the first read is for it.
      keyReadFor.current = parseParkedKey(window.location.hash.replace(/^#/, ''));
      return;
    }
    if (parkedKey === keyReadFor.current) return;
    keyReadFor.current = parkedKey;
    if (parkedKey === null) return;
    setLoaded(null);
    void load();
  }, [parkedKey, load]);

  const activeDevice = useMemo(() => devices.find((d) => d.id === activeId) ?? null, [devices, activeId]);
  const selectedDevices = useMemo(() => devices.filter((d) => selected.has(d.id)), [devices, selected]);
  const batchDevices = useMemo(
    () => (batchIds === null ? [] : devices.filter((d) => batchIds.includes(d.id))),
    [devices, batchIds],
  );
  const allSelected = devices.length > 0 && selected.size === Math.min(devices.length, MAX_BATCH);

  const atCap = selected.size >= MAX_BATCH;
  const toggle = (id: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else if (next.size < MAX_BATCH) next.add(id);
    return next;
  });

  const openSingle = useCallback((id: string) => { setActiveId(id); writeHash(id); }, [setActiveId]);
  const closeSingle = () => { setActiveId(null); writeHash(null); };
  const completed = () => {
    setSelected(new Set());
    showBatch(null);
    setListGeneration((n) => n + 1);
    void load();
  };

  const formatDate = (value: string | null) => (value ? formatDateTime(value) : t('unassignedDevices.never'));

  const changeTab = (next: string) => {
    // Already there: the address keeps the key the panel is showing.
    if (next === DEPLOY_KEYS_TAB && shownTab === DEPLOY_KEYS_TAB) return;
    const chosen = next === DEPLOY_KEYS_TAB ? DEPLOY_KEYS_TAB : 'devices';
    replaceUrl(window.location.pathname + window.location.search + writeHashKeys(window.location.hash, { [DEPLOY_KEY_NAME_HASH]: null, [PARKED_KEY_NAME_HASH]: null }, [DEPLOY_KEYS_TAB]));
    setParkedKey(null);
    setTab(chosen);
    setActiveId(null);
    writeHash(chosen === DEPLOY_KEYS_TAB ? DEPLOY_KEYS_TAB : null);
  };

  // The key tab is a full-partner-admin surface: a technician on
  // `#deploy-keys` stays on the device list.
  const keyTabShown = fullAdmin === true;
  const shownTab: UnassignedTab = keyTabShown ? tab : 'devices';
  const onDevicesTab = partner.status === 'ready' && shownTab !== DEPLOY_KEYS_TAB;

  // A batch in the address may name devices that somebody assigned or deleted meanwhile.
  const batchReadFor = useRef<string | null>(null);
  useEffect(() => {
    if (batchIds === null || !onDevicesTab || !preview.available || loadError) return;
    const batch = batchIds.join(',');
    if (loading || loaded?.partnerId !== partnerId) {
      batchReadFor.current = batch;
      return;
    }
    const left = batchDevices.map((d) => d.id);
    const gone = batchIds.filter((id) => !left.includes(id)).length;
    if (gone === 0 && left.length > 1) return;
    if (gone > 0 && batchReadFor.current !== batch) {
      // The list may have shown a device that enrolled after this page's read.
      batchReadFor.current = batch;
      void load();
      return;
    }
    if (gone > 0) showToast({ type: 'warning', message: t('unassignedDevices.batchGone', { count: gone }) });
    showBatch(left.length > 1 ? left : null);
    if (left.length === 1) openSingle(left[0]!);
  }, [batchIds, batchDevices, onDevicesTab, preview.available, loadError, loading, loaded, partnerId, load, showBatch, openSingle, t]);

  if (denial) {
    return <PreAssignmentDenied denial={denial} testId="unassigned-devices-denied" />;
  }

  return (
    <div className="space-y-4" data-testid="unassigned-devices-page">
      <PageHeader
        title={t('unassignedDevices.title')}
        description={(
          <span data-testid="unassigned-devices-description">
            {fullAdmin === false ? t('unassignedDevices.descriptionTechnician') : t('unassignedDevices.description')}
          </span>
        )}
      />

      <OverflowTabs
        tabs={[
          { id: 'devices', label: t('unassignedDevices.tabs.devices'), icon: <MonitorSmartphone className="h-4 w-4" aria-hidden="true" /> },
          ...(keyTabShown
            ? [{ id: DEPLOY_KEYS_TAB, label: t('unassignedDevices.tabs.deployKeys'), icon: <KeyRound className="h-4 w-4" aria-hidden="true" /> }]
            : []),
        ]}
        activeTab={shownTab}
        onTabChange={changeTab}
        testIdPrefix={TAB_TEST_ID_PREFIX}
      />

      <div
        role="tabpanel"
        id={overflowPanelId(shownTab, TAB_TEST_ID_PREFIX)}
        aria-labelledby={overflowTabId(shownTab, TAB_TEST_ID_PREFIX)}
        className="space-y-4"
      >
      {partner.status === 'needsOrg' ? (
        <OrgRequiredState description={t('unassignedDevices.partnerRequired')} />
      ) : partner.status === 'pending' ? (
        <p className="text-sm text-muted-foreground" data-testid="unassigned-devices-pending">{t('unassignedDevices.loading')}</p>
      ) : shownTab === DEPLOY_KEYS_TAB ? <DeployKeysPanel partnerId={partnerId} /> : preview.available ? (
      <>
      <p className="text-xs text-muted-foreground" data-testid="parked-devices-reported-caption">
        {t('unassignedDevices.reportedCaption')}
      </p>

      {parkedKey !== null && (
        <p className="text-sm text-muted-foreground" data-testid="parked-devices-of-key">
          {t('unassignedDevices.onlyOfKey', { name: parkedKey })}{' '}
          <button type="button" onClick={showAllParked} className="font-medium text-foreground underline underline-offset-4">
            {t('unassignedDevices.showAll')}
          </button>
        </p>
      )}

      <UnassignedDevicesList
        // Other rows are a list of their own: nothing stays ticked that is not shown.
        key={`${partnerId ?? ''}:${listGeneration}:${parkedKey ?? ''}`}
        devices={listed}
        keyName={parkedKey}
        loading={loading}
        loadError={loadError}
        onRefresh={() => void load()}
        onAssign={openSingle}
        onAssignBatch={showBatch}
        deployKeysHref={keyTabShown ? deployKeysHref : undefined}
      />
      </>
      ) : (
      <>
      <div className="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-muted"
          data-testid="parked-devices-refresh"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          {t('unassignedDevices.refresh')}
        </button>
        <button
          type="button"
          onClick={() => setBulkOpen(true)}
          disabled={selectedDevices.length < 2}
          className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          data-testid="parked-devices-bulk-assign"
        >
          {t('unassignedDevices.bulkAssign', { count: selectedDevices.length })}
        </button>
      </div>

      {atCap && (
        <p className="text-xs text-warning" data-testid="parked-devices-selection-cap">
          {t('unassignedDevices.selectionCap', { max: MAX_BATCH })}
        </p>
      )}

      <p className="text-xs text-muted-foreground" data-testid="parked-devices-reported-caption">
        {t('unassignedDevices.reportedCaption')}
      </p>

      {loading ? (
        <p className="text-sm text-muted-foreground" data-testid="parked-devices-loading">{t('unassignedDevices.loading')}</p>
      ) : loadError ? (
        <p className="text-sm text-destructive" role="alert" data-testid="parked-devices-error">{loadError}</p>
      ) : devices.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-md border border-dashed p-10 text-center" data-testid="parked-devices-empty">
          <Inbox className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
          <p className="text-sm text-muted-foreground">{t('unassignedDevices.empty')}</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="w-10 px-3 py-2">
                  <input
                    type="checkbox"
                    aria-label={t('unassignedDevices.selectAll')}
                    checked={allSelected}
                    onChange={() => setSelected(allSelected ? new Set() : new Set(devices.slice(0, MAX_BATCH).map((d) => d.id)))}
                    data-testid="parked-devices-select-all"
                  />
                </th>
                <th className="px-3 py-2">{t('unassignedDevices.columns.hostname')}</th>
                <th className="px-3 py-2">{t('unassignedDevices.columns.os')}</th>
                <th className="px-3 py-2">{t('unassignedDevices.columns.serial')}</th>
                <th className="px-3 py-2">{t('unassignedDevices.columns.mac')}</th>
                <th className="px-3 py-2">{t('unassignedDevices.columns.deployKey')}</th>
                <th className="px-3 py-2">{t('unassignedDevices.columns.parkedAt')}</th>
                <th className="px-3 py-2">{t('unassignedDevices.columns.lastSeen')}</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {devices.map((d) => (
                <tr
                  key={d.id}
                  className={`border-t ${activeId === d.id ? 'bg-muted/40' : ''}`}
                  data-testid={`parked-device-row-${d.id}`}
                >
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label={t('unassignedDevices.selectRow', { hostname: d.hostname })}
                      checked={selected.has(d.id)}
                      onChange={() => toggle(d.id)}
                      disabled={atCap && !selected.has(d.id)}
                      data-testid={`parked-device-select-${d.id}`}
                    />
                  </td>
                  <td className="px-3 py-2 font-medium">{d.hostname}</td>
                  <td className="px-3 py-2">{`${d.osType} ${d.osVersion}`}</td>
                  <td className="px-3 py-2">{d.serialNumber ?? '—'}</td>
                  <td className="px-3 py-2">{d.primaryMacAddress ?? '—'}</td>
                  <td className="px-3 py-2">{d.deployKeyName ?? '—'}</td>
                  <td className="px-3 py-2">{formatDate(d.parkedAt)}</td>
                  <td className="px-3 py-2">{formatDate(d.lastSeenAt)}</td>
                  <td className="px-3 py-2 text-right">
                    <button
                      type="button"
                      onClick={() => openSingle(d.id)}
                      className="rounded-md border px-3 py-1 text-sm hover:bg-muted"
                      data-testid={`parked-device-assign-${d.id}`}
                    >
                      {t('unassignedDevices.assign')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      </>
      )}

      {/* The assign dialogs belong to the device tab, whichever list it shows. */}
      {onDevicesTab && activeDevice && (
        <AssignParkedDeviceDialog
          open
          devices={[activeDevice]}
          partnerId={partnerId}
          onClose={closeSingle}
          onCompleted={completed}
          offerReattach
          fullAdmin={fullAdmin !== false}
        />
      )}
      {onDevicesTab && !preview.available && bulkOpen && selectedDevices.length > 1 && (
        <AssignParkedDeviceDialog
          open
          devices={selectedDevices}
          partnerId={partnerId}
          onClose={() => setBulkOpen(false)}
          onCompleted={completed}
        />
      )}
      {onDevicesTab && preview.available && batchDevices.length > 1 && (
        <AssignParkedDeviceDialog
          open
          devices={batchDevices}
          partnerId={partnerId}
          onClose={() => showBatch(null)}
          onCompleted={completed}
        />
      )}
      </div>
    </div>
  );
}
