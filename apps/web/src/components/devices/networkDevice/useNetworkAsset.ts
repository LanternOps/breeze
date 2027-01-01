// Data layer for the network device detail page: loads the discovery asset
// (with the malformed-response guard and the return-to-tab background
// refresh), and separately loads the site-scoped device list used by the
// proxy/manual-link pickers. Returns plain data and callbacks so the page
// component stays presentation-only.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../../stores/auth';
import { asList } from '@/lib/asList';
import {
  mapAsset,
  type ApiDiscoveryAsset,
  type DiscoveredAsset,
} from '../../networkAssets/assetTypes';
import type { DeviceOption, AgentSearchResult, MoreAgents, NetworkAssetExtras } from './types';
import { useStableT } from '@/lib/i18n/useStableT';
import type { RecordStatus } from '../../shared/record';
import { loadErrorFromStatus, loadErrorFromThrown } from '../../shared/states/loadError';

const toOption = (d: any): DeviceOption => ({
  id: d.id,
  name: d.displayName || d.hostname || d.id,
  ...(d.displayName && d.hostname && d.displayName !== d.hostname && { hostname: d.hostname }),
  online: d.status === 'online',
});

/** The agents a web session can go through: online, and of the asset's site when that is known. */
const agentsUrl = (siteId: string | null | undefined, extra: Record<string, string>) =>
  `/devices?${new URLSearchParams({ ...(siteId ? { siteId } : {}), status: 'online', ...extra })}`;

export function useNetworkAsset(assetId: string) {
  const { t } = useTranslation('devices');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [asset, setAsset] = useState<DiscoveredAsset | null>(null);
  const [extras, setExtras] = useState<NetworkAssetExtras>({});
  const [status, setStatus] = useState<RecordStatus>('loading');
  const [refreshFailed, setRefreshFailed] = useState(false);
  // Only the newest read counts: an older answer, or one for the asset before, is dropped.
  const readSeq = useRef(0);
  const loadedRef = useRef(false);
  // Text for the page's single polite live region — the only way screen
  // reader users hear about outcomes that don't otherwise move focus or
  // change what's on screen: a type save/reset, an unlink, opening the web UI
  // in a new tab, and a background refresh landing quietly behind the
  // scenes. The toasts these outcomes already trigger are sighted-only
  // (CSS-positioned, not announced here) — this is in addition to them, not
  // a replacement.
  const [liveMessage, setLiveMessage] = useState('');
  // Clear first and set the real message on the next tick: setting the same
  // string twice in a row is a no-op state update, so React bails out of the
  // second render and the live region's DOM text never actually changes —
  // screen reader users never hear the repeat. Clearing first guarantees two
  // distinct DOM mutations even when the message is identical to the last one.
  const announce = useCallback((message: string) => {
    setLiveMessage('');
    setTimeout(() => setLiveMessage(message), 0);
  }, []);

  // `background: true` is used for the return-to-tab refresh below and after a
  // save: it must not flash the loading state over content the operator is
  // already looking at, and a failure leaves the page as it is and says so.
  const fetchAsset = useCallback(async (opts?: { background?: boolean }): Promise<boolean> => {
    // Without an asset on the page there is nothing to leave as it is.
    const background = (opts?.background ?? false) && loadedRef.current;
    const seq = ++readSeq.current;
    const failed = (failure: RecordStatus | null): boolean => {
      // A newer read answers for the page by now.
      if (seq !== readSeq.current) return true;
      // Null is an ended session: the redirect to the sign-in page answers that.
      if (failure && background) setRefreshFailed(true);
      else if (failure) setStatus(failure);
      return false;
    };
    try {
      if (!background) setStatus('loading');
      const response = await fetchWithAuth(`/discovery/assets/${assetId}`);
      if (!response.ok) return failed(loadErrorFromStatus(response.status, await response.json().catch(() => null)));

      const body = await response.json();
      const raw: (ApiDiscoveryAsset & NetworkAssetExtras) | undefined =
        body?.data ?? body?.asset ?? body;
      // A 200 with an empty/wrong-shaped body would otherwise sail through
      // `mapAsset` (which never returns null) and render a blank "—" shell with
      // an `asset=undefined` deep-link. Treat a missing id as a load failure.
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') {
        return failed({ kind: 'error', message: stableT('networkDeviceDetailPage.errors.malformed'), retryable: true });
      }
      if (seq !== readSeq.current) return true;
      loadedRef.current = true;
      setAsset(mapAsset(raw));
      setExtras({
        model: raw.model ?? null,
        netbiosName: raw.netbiosName ?? null,
        orgId: raw.orgId ?? null,
        siteId: raw.siteId ?? null,
        siteName: raw.siteName ?? null,
        siteTimezone: raw.siteTimezone ?? null,
        reachability: (raw as NetworkAssetExtras).reachability ?? null,
        probe: raw.probe ?? raw.reachability?.detail?.probe ?? null,
        nicVendor: (raw as NetworkAssetExtras).nicVendor ?? null,
        firstSeenAt: raw.firstSeenAt ?? null,
        snmpMonitoringEnabled: raw.snmpMonitoringEnabled ?? false,
        networkMonitoringEnabled: raw.networkMonitoringEnabled ?? false,
        suggestedBridgeDeviceId: (raw as NetworkAssetExtras).suggestedBridgeDeviceId ?? null,
        autoLinkSuppressedAt: (raw as NetworkAssetExtras).autoLinkSuppressedAt ?? null,
      });
      setStatus('ready');
      setRefreshFailed(false);
      // Only the silent refresh needs an announcement — the initial load already
      // has a visible loading state, and a manual Retry follows an error the
      // operator was already looking at.
      if (background) {
        announce(stableT('networkDeviceDetailPage.live.refreshed'));
      }
      return true;
    } catch (err) {
      return failed(loadErrorFromThrown(err));
    }
  }, [assetId, stableT, announce]);

  useEffect(() => {
    void fetchAsset();
  }, [fetchAsset]);

  // Return-to-tab refresh: a technician who tabs away for a while and comes
  // back is looking at status that may be well out of date. Only refetch
  // after a real away-period (60s+), not a quick alt-tab, and never while
  // still on the initial load (no `asset` yet to refresh in place).
  useEffect(() => {
    let hiddenAt: number | null = null;
    const MIN_HIDDEN_MS = 60_000;
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      if (document.visibilityState === 'visible' && hiddenAt !== null) {
        const hiddenDuration = Date.now() - hiddenAt;
        hiddenAt = null;
        if (hiddenDuration >= MIN_HIDDEN_MS) {
          void fetchAsset({ background: true });
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [fetchAsset]);

  // Device list for the proxy "through agent" picker. Site-scoped to the
  // asset's site when known — same call shape LinkManuallyControl already
  // uses — so an operator only sees agents that can plausibly bridge to this
  // network, instead of an unscoped list across every site. Only the online
  // ones, since no other can carry a session: offline devices would use up the
  // page the server answers with. Falls back to
  // the unscoped list when the asset has no site on record.
  const [devices, setDevices] = useState<DeviceOption[]>([]);
  const [devicesError, setDevicesError] = useState(false);
  // An empty `devices` means "no agent" only once this is true.
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  // What the page of the server left out; null when it holds every online agent.
  const [agentCount, setAgentCount] = useState<{ listed: number; total: number } | null>(null);
  const assetLoaded = asset != null;
  // Guards against a slower, earlier fetchDevices call resolving AFTER a
  // later one (e.g. a manual "Retry" firing while the initial load is still
  // in flight) and clobbering the fresher result with stale data. Each call
  // captures its own sequence number and only commits state if it's still
  // the most recent call by the time its response lands.
  const fetchSeqRef = useRef(0);
  // The agents that searches found, for one asset and site.
  const scopeRef = useRef('');
  scopeRef.current = `${assetId} ${extras.siteId ?? ''}`;
  const foundRef = useRef({ scope: '', agents: new Map<string, DeviceOption>() });
  const fetchDevices = useCallback(async () => {
    // The site scope isn't known until the asset has loaded; firing early
    // would always (and silently) fall through to the unscoped branch.
    if (!assetLoaded) return;
    const seq = ++fetchSeqRef.current;
    setDevicesError(false);
    try {
      const response = await fetchWithAuth(agentsUrl(extras.siteId, { includeTotal: 'true' }));
      if (seq !== fetchSeqRef.current) return; // superseded by a newer call
      if (!response.ok) {
        setDevicesError(true);
        return;
      }
      const data = await response.json();
      if (seq !== fetchSeqRef.current) return;
      const raw: any[] = asList(data, 'devices');
      let list: DeviceOption[] = raw.map(toOption);
      const total = data?.pagination?.nextCursor ? data.pagination.total : undefined;
      const left = typeof total === 'number' && total > raw.length ? { listed: raw.length, total } : null;

      // The suggested bridge (the agent that ran the discovery scan) can
      // be missing from that page (offline, or past its end) — never
      // silently drop it, or the default bridge target from #proxy-entry
      // quietly regresses to an arbitrary agent.
      const suggestedId = extras.suggestedBridgeDeviceId;
      if (suggestedId && !list.some((d) => d.id === suggestedId)) {
        try {
          const suggestedResponse = await fetchWithAuth(`/devices/${suggestedId}`);
          if (seq !== fetchSeqRef.current) return;
          if (suggestedResponse.ok) {
            const suggestedRaw = await suggestedResponse.json();
            if (seq !== fetchSeqRef.current) return;
            // Not one of another site: the server lets no session go through it.
            const otherSite = Boolean(extras.siteId && suggestedRaw?.siteId && suggestedRaw.siteId !== extras.siteId);
            if (suggestedRaw && typeof suggestedRaw.id === 'string' && !otherSite) {
              list = [toOption(suggestedRaw), ...list];
            }
          }
        } catch {
          // Best-effort — the suggested device just won't appear as an option.
        }
      }

      list.sort((a, b) => {
        if (a.id === suggestedId) return -1;
        if (b.id === suggestedId) return 1;
        return a.name.localeCompare(b.name);
      });

      // What a search found is still wanted when the list is read again. A list
      // that holds every online agent needs no help.
      const found = foundRef.current.scope === scopeRef.current ? [...foundRef.current.agents.values()] : [];
      setDevices(left ? [...list, ...found.filter((d) => !list.some((l) => l.id === d.id))] : list);
      setAgentCount(left);
      setDevicesLoaded(true);
    } catch {
      if (seq === fetchSeqRef.current) setDevicesError(true);
    }
  }, [assetLoaded, extras.siteId, extras.suggestedBridgeDeviceId]);

  useEffect(() => {
    void fetchDevices();
  }, [fetchDevices]);

  const searchAgents = useCallback(async (text: string): Promise<AgentSearchResult> => {
    const scope = scopeRef.current;
    try {
      const response = await fetchWithAuth(agentsUrl(extras.siteId, { search: text.trim(), limit: '200' }));
      if (!response.ok) return 'failed';
      const data = await response.json();
      const found: DeviceOption[] = asList<any>(data, 'devices').map(toOption);
      // The page shows another asset by now.
      if (scope !== scopeRef.current) return 'failed';
      if (foundRef.current.scope !== scope) foundRef.current = { scope, agents: new Map() };
      for (const d of found) foundRef.current.agents.set(d.id, d);
      // Behind the listed ones, so that the agent chosen by default stays the first.
      setDevices((current) => {
        const newer = new Map(found.map((d) => [d.id, d]));
        return [...current.map((d) => newer.get(d.id) ?? d), ...found.filter((d) => !current.some((c) => c.id === d.id))];
      });
      return data?.pagination?.nextCursor ? 'more' : 'all';
    } catch {
      return 'failed';
    }
  }, [extras.siteId]);
  const moreAgents = useMemo<MoreAgents | null>(
    () => (agentCount ? { ...agentCount, search: searchAgents } : null),
    [agentCount, searchAgents],
  );

  // The failed first read in one sentence, for the list's Web UI button.
  const error = typeof status === 'string'
    ? undefined
    : status.kind === 'notFound'
      ? t('networkDeviceDetailPage.errors.notFound')
      : (status.kind === 'error' && status.message) || t('networkDeviceDetailPage.errors.load');

  return {
    asset,
    extras,
    status,
    refreshFailed,
    error,
    liveMessage,
    announce,
    fetchAsset,
    devices,
    devicesError,
    devicesLoaded,
    moreAgents,
    fetchDevices,
  };
}
