import TopologyEntry from '../topology/TopologyEntry';
import { usePageHistory } from '@/lib/usePageHistory';
import { useCallback, useId, useMemo, useRef, useState, useEffect } from 'react';
import { useHashState } from '@/lib/useHashState';
import { replaceUrl } from '@/lib/replaceUrl';
import { ClipboardList, GitCompare, History, Network, Plus, Radar, Server, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import AccessDenied from '../shared/AccessDenied';
import type { TFunction } from 'i18next';
import DiscoveryProfileList, { type DiscoveryProfile, type DiscoveryProfileStatus } from './DiscoveryProfileList';
import { parseSimpleCron } from '@/lib/simpleCron';
import DiscoveryProfileForm, { type DiscoveryProfileFormValues, type ScanAgentOption } from './DiscoveryProfileForm';
import {
  newProfileBody,
  profilePatch,
  profileToForm,
  storedProfileFacts,
  type ApiDiscoveryProfile,
  type ApiDiscoverySchedule,
} from './discoveryProfileEdit';
import DiscoveryJobList from './DiscoveryJobList';
import { mapAsset, toDetail, type ApiDiscoveryAsset } from '../networkAssets/assetTypes';
import DiscoveryAssetsTab from './DiscoveryAssetsTab';
import AssetDetailModal, { type AssetDetail } from './AssetDetailModal';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { readBody, useRead } from '../shared/states/useRead';
import NetworkTopologyMap from './NetworkTopologyMap';
import { changesFiltersForOtherSite } from './networkChangeFilter';
import NetworkChangesPanel from './NetworkChangesPanel';
import NetworkBaselinesPanel from './NetworkBaselinesPanel';
import { fetchAndApplyPreferences, fetchWithAuth } from '../../stores/auth';
import { throwIfNotOk } from '@/lib/httpError';
import { friendlyFetchError } from '@/lib/utils';
import { useOrgStore } from '../../stores/orgStore';
import { useOrgScope } from '@/hooks/useOrgScope';
import { ActionError, runAction } from '../../lib/runAction';
import { navigateTo } from '../../lib/navigation';
import { formatRelativeTime } from '../../lib/dateTimeFormat';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import { OrgRequiredState } from '../shared/OrgRequiredState';
import { OrgLoadFailedState } from '../shared/OrgLoadFailedState';
import { asList } from '@/lib/asList';
import { useLive } from '@/hooks/useLive';
import { useSiteFromHash, type SiteFromHashOptions } from '@/hooks/useSiteFromHash';
import SiteScopeChip from '../shared/SiteScopeChip';
import { DISCOVERY_TABS, formatDiscoveryHash, parseDiscoveryHash, readDiscoveryFilters, type DiscoveryTab } from './discoveryHash';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';

const TAB_PREFIX = 'discovery-tab-';
const TAB_ICONS: Record<DiscoveryTab, typeof Network> = {
  assets: Server, profiles: ClipboardList, jobs: Radar, topology: Network, changes: GitCompare, baselines: History,
};

// The site key in `#<tab>/site/<id>` (network map, assets, changes), resolved
// before any read and before the organization gate (#14519). Taking the site off
// keeps the tab's filters, and not its page, a place in the rows of that site; another organization does not have their profiles.
const SITE_FROM_HASH: SiteFromHashOptions = {
  parse: (hash) => parseDiscoveryHash(hash).siteId,
  withoutSite: (hash) => {
    const { tab } = parseDiscoveryHash(hash);
    return formatDiscoveryHash({ tab, filters: { ...readDiscoveryFilters(hash, tab), page: '' } });
  },
  keepAcrossOrgSwitch: (hash) => formatDiscoveryHash(parseDiscoveryHash(hash)),
  // A tab that asks for an organization leads back to itself.
  keepWithoutSite: true,
};

type ProfileAssetMoveSummary = {
  candidates: number;
  moved: number;
  unlinkedDevices: number;
  monitorsReattached: number;
  topologyPoliciesDisabled: number;
};

/** Success toast for a profile save. A site change leads with the new site and
 *  appends only the non-zero move clauses. */
function composeProfileSavedToast(
  t: TFunction,
  input: {
    created: boolean;
    name: string;
    previousSiteId?: string;
    siteId?: string;
    siteName?: string;
    assetMove?: ProfileAssetMoveSummary | null;
  }
): string {
  if (input.created) return t('discoveryPage.toasts.profileCreated', { name: input.name });
  const siteChanged = input.previousSiteId !== undefined && input.siteId !== undefined && input.siteId !== input.previousSiteId;
  if (!siteChanged) return t('discoveryPage.toasts.profileUpdated', { name: input.name });

  const parts = [t('discoveryPage.toasts.profileMoved', { site: input.siteName ?? t('common:filters.value.unknownSite') })];
  const move = input.assetMove;
  if (move) {
    const clauses: string[] = [];
    if (move.moved > 0) clauses.push(t('discoveryPage.toasts.assetsMoved', { count: move.moved }));
    if (move.unlinkedDevices > 0) clauses.push(t('discoveryPage.toasts.agentLinksRemoved', { count: move.unlinkedDevices }));
    if (move.monitorsReattached > 0) clauses.push(t('discoveryPage.toasts.monitorsReattached', { count: move.monitorsReattached }));
    if (move.topologyPoliciesDisabled > 0) clauses.push(t('discoveryPage.toasts.topologyPoliciesDisabled', { count: move.topologyPoliciesDisabled }));
    if (clauses.length > 0) parts.push(`${clauses.join('; ')}.`);
  }
  return parts.join(' ');
}

function scheduleToDisplay(schedule: ApiDiscoverySchedule | null | undefined, t: TFunction): { label: string; status: DiscoveryProfileStatus } {
  if (!schedule) return { label: t('discoveryPage.schedule.manual'), status: 'draft' };

  if (schedule.type === 'manual') {
    return { label: t('discoveryPage.schedule.manual'), status: 'draft' };
  }

  if (schedule.type === 'interval') {
    const minutes = schedule.intervalMinutes ?? 0;
    if (minutes > 0 && minutes % 60 === 0) {
      const hours = minutes / 60;
      return { label: t('discoveryPage.schedule.everyHours', { count: hours }), status: 'active' };
    }
    return { label: minutes ? t('discoveryPage.schedule.everyMinutes', { count: minutes }) : t('discoveryPage.schedule.interval'), status: 'active' };
  }

  // The server runs a cron in the zone it was saved with, and in UTC without one. A zone
  // that this browser does not know is still the zone of the scan: it is named as stored.
  const zone = schedule.timezone || 'UTC';
  const inZone = (label: string) => ({ label: `${label} (${zone})`, status: 'active' as const });

  const parsed = parseSimpleCron(schedule.cron);
  if (!parsed) {
    return schedule.cron
      ? inZone(t('discoveryPage.schedule.cronValue', { cron: schedule.cron }))
      : { label: t('discoveryPage.schedule.cron'), status: 'active' };
  }

  switch (parsed.cadence) {
    case 'weekly':
      return inZone(t('discoveryPage.schedule.weekly', { day: t(/* i18n-dynamic */ `discoveryPage.days.${parsed.dayOfWeek.toLowerCase()}`), time: parsed.time }));
    case 'monthly':
      return inZone(t('discoveryPage.schedule.monthly', { day: parsed.dayOfMonth, time: parsed.time }));
    default:
      return inZone(t('discoveryPage.schedule.daily', { time: parsed.time }));
  }
}

function mapProfileToDisplay(profile: ApiDiscoveryProfile, t: TFunction): DiscoveryProfile {
  const schedule = scheduleToDisplay(profile.schedule, t);
  return {
    id: profile.id,
    name: profile.name,
    siteId: profile.siteId,
    subnets: profile.subnets ?? [],
    methods: profile.methods ?? [],
    schedule: schedule.label,
    // Switched off, its schedule starts nothing.
    status: profile.enabled === false ? 'paused' : schedule.status,
    lastRun: profile.lastRunAt ? formatRelativeTime(profile.lastRunAt) : undefined
  };
}

/** `?asset=<id>` opened the quick view; closed, it must not open again on a reload or from a copied link. */
function dropAssetFromAddress(): void {
  const { pathname, search, hash } = window.location;
  const params = new URLSearchParams(search);
  if (!params.has('asset')) return;
  params.delete('asset');
  replaceUrl(`${pathname}${params.size > 0 ? `?${params}` : ''}${hash}`);
}

const NO_PROFILES: ApiDiscoveryProfile[] = [];

export default function DiscoveryPage() {
  usePageHistory();
  const { t } = useTranslation(['discovery', 'networkAssets']);
  const [pendingDeleteProfile, setPendingDeleteProfile] = useState<DiscoveryProfile | null>(null);
  const [deletingProfile, setDeletingProfile] = useState(false);
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { currentOrgId, sites, fetchSites, allOrgs, selectOrganization } = useOrgStore();
  // "All orgs" mode: a person who has *explicitly* chosen All organizations in
  // the switcher. The Assets tab then lists the network assets of all of them.
  // Every other tab is of one organization: its API refuses a request without
  // one (400, #1727), so the tab asks for an organization and reads nothing.
  //
  // Gate on the store's explicit `allOrgs` intent flag, NOT raw
  // `currentOrgId === null`: the store also reports a *transient* null org on a
  // fresh session before the first org is auto-selected (orgStore.ts:35-43), and
  // keying on the bare null would flash the prompt at single-org users on every
  // cold load before hydration completes.
  const allOrgsMode = allOrgs && currentOrgId === null;
  // Full context resolution for the render gate below. Distinguishes the
  // transient pre-hydration window (loading → render nothing for that frame)
  // from a genuine load failure (error → retry card) and a zero-org partner
  // (empty → org-required prompt), instead of collapsing all three into a
  // permanently blank page.
  const scope = useOrgScope();
  // A site in the hash holds every read, and the organization prompt, until it
  // resolves under its own organization (spec 2026-12-19 §4.4).
  const siteFromHash = useSiteFromHash(SITE_FROM_HASH);
  const readsAllowed = siteFromHash.canRead;
  const siteStatus = siteFromHash.scope.status;
  const siteBlocksPage = siteStatus === 'forbidden' || siteStatus === 'notFound' || siteStatus === 'error' || siteStatus === 'mismatch';
  const siteResolving = siteStatus === 'reading' || siteStatus === 'pending';
  // The organization whose data this page last showed. A site picked inside the
  // page (the map's or the changes tab's own site select) resolves while that
  // view stays mounted with its reads held, so the map keeps its focus and
  // expanded state; a site that arrives from outside mounts nothing until it
  // has resolved.
  const [shownOrgId, setShownOrgId] = useState<string | null>(null);
  useEffect(() => {
    if (readsAllowed && currentOrgId) setShownOrgId(currentOrgId);
  }, [readsAllowed, currentOrgId]);
  const keepViewWhileResolving = siteStatus === 'pending' && shownOrgId !== null && shownOrgId === currentOrgId;

  // Read together with the hash state of the tabs (`useHashState` has one listener): on Back a tab that
  // is left is then gone before it could write its own keys into the address of the next one.
  const [activeTab, setActiveTab] = useHashState<DiscoveryTab>('assets', (hash) => parseDiscoveryHash(hash).tab);
  // With the organization they were read for: those of the former one are never shown as this one's.
  const [loadedProfiles, setLoadedProfiles] = useState<{ orgId: string; rows: ApiDiscoveryProfile[] } | null>(null);
  const profilesKnown = loadedProfiles !== null && loadedProfiles.orgId === currentOrgId;
  const profiles = profilesKnown ? loadedProfiles.rows : NO_PROFILES;
  const [profilesLoading, setProfilesLoading] = useState(true);
  const [profilesError, setProfilesError] = useState<string>();
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [profilesReadFailure, setProfilesReadError] = useState<unknown>();
  const profilesReadError = profilesReadFailure === undefined ? undefined : friendlyFetchError(profilesReadFailure, t('discoveryPage.errors.fetchProfiles'));
  const [profilesFailed, setProfilesFailed] = useState(false);
  const [profilesDenied, setProfilesDenied] = useState(false);
  const [profileFormError, setProfileFormError] = useState<string>();
  const [savingProfile, setSavingProfile] = useState(false);
  const [runningProfileId, setRunningProfileId] = useState<string | null>(null);
  const [isProfileModalOpen, setIsProfileModalOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<ApiDiscoveryProfile | null>(null);
  const [profileDirty, setProfileDirty] = useState(false);
  const [askDiscard, setAskDiscard] = useState(false);
  useUnsavedGuard(profileDirty, t('discoveryPage.modal.unsaved.leave'));
  // The quick view: from a row of the Assets tab, a node of the map, or `?asset=<id>` (#1322).
  const [quickViewOf, setQuickViewOf] = useState<{ assetId: string; tab: DiscoveryTab } | null>(null);
  const quickViewId = quickViewOf?.assetId ?? null;
  const openQuickView = useCallback((assetId: string) => {
    setQuickViewOf({ assetId, tab: parseDiscoveryHash(window.location.hash).tab });
  }, []);
  useEffect(() => {
    const assetId = new URLSearchParams(window.location.search).get('asset');
    if (assetId) openQuickView(assetId);
  }, [openQuickView]);
  // Left with Back, it does not come back with its tab. The address, not `activeTab`: that is not read yet at first.
  useEffect(() => {
    const { tab } = parseDiscoveryHash(window.location.hash);
    setQuickViewOf((open) => (open && open.tab !== tab ? null : open));
  }, [activeTab]);
  const closeQuickView = () => {
    setQuickViewOf(null);
    dropAssetFromAddress();
  };
  // By id, whatever the list or the map shows. With All organizations only over the list: the map asks for one first.
  const quickViewReads = readsAllowed && (!allOrgsMode || quickViewOf?.tab === 'assets');
  const quickView = useRead<AssetDetail>(
    quickViewId && quickViewReads ? `/discovery/assets/${encodeURIComponent(quickViewId)}` : null,
    async (url, signal) => {
      const body = await readBody<Record<string, unknown>>(await fetchWithAuth(url, { signal }));
      // The mapping the older map uses too, so the quick view is the same from everywhere (#1728).
      return toDetail(mapAsset((body.data ?? body.asset ?? body) as ApiDiscoveryAsset));
    },
  );

  const tabLabels: Record<DiscoveryTab, string> = {
    profiles: t('discoveryPage.tabs.profiles'),
    jobs: t('discoveryPage.tabs.jobs'),
    assets: t('discoveryPage.tabs.assets'),
    topology: t('discoveryPage.tabs.topology'),
    changes: t('discoveryPage.tabs.changes'),
    baselines: t('discoveryPage.tabs.baselines')
  };
  // The organization can change while a read is on its way: only the newest one may answer.
  const profilesSeq = useRef(0);
  /** The organization of this render is still the chosen one: what follows an action may outlive it. */
  const live = useLive();
  const orgNow = useRef(currentOrgId);
  orgNow.current = currentOrgId;
  const orgIsCurrent = useCallback(() => live.current && orgNow.current === currentOrgId, [currentOrgId, live]);
  const fetchProfiles = useCallback(async () => {
    if (!orgIsCurrent()) return;
    const seq = ++profilesSeq.current;
    // Held while a site in the hash resolves: the selection may be about to change.
    if (!readsAllowed) {
      setProfilesLoading(true);
      return;
    }
    // No concrete org → don't fire the unscoped request (it would 400). This
    // covers two null-org cases: explicit All-Orgs scope (the tabs ask for
    // an organization; clear to an empty list) and the transient pre-hydration null
    // before the first org is auto-selected (keep the spinner up so the
    // profiles tab doesn't flash "no profiles"). The effect re-runs once
    // `currentOrgId` resolves.
    if (currentOrgId === null) {
      setProfilesError(undefined);
      setProfilesReadError(undefined);
      if (allOrgsMode) {
        setLoadedProfiles(null);
        setProfilesFailed(false);
        setProfilesDenied(false);
        setProfilesLoading(false);
      } else {
        setProfilesLoading(true);
      }
      return;
    }
    try {
      setProfilesLoading(true);
      setProfilesError(undefined);
      const response = await fetchWithAuth('/discovery/profiles');
      if (seq !== profilesSeq.current) return;
      setProfilesDenied(response.status === 403);
      setProfilesFailed(response.status === 403);
      if (response.status === 403) {
        setProfilesReadError(undefined);
        return;
      }
      throwIfNotOk(response);
      const data = await response.json();
      if (seq !== profilesSeq.current) return;
      setLoadedProfiles({ orgId: currentOrgId, rows: asList(data, 'profiles') });
      setProfilesReadError(undefined);
    } catch (err) {
      if (seq !== profilesSeq.current) return;
      setProfilesFailed(true);
      setProfilesReadError(err);
    } finally {
      if (seq === profilesSeq.current) setProfilesLoading(false);
    }
  }, [orgIsCurrent, currentOrgId, allOrgsMode, readsAllowed, stableT]);

  useEffect(() => {
    fetchProfiles();
  }, [fetchProfiles]);

  // `#profiles/site/<id>` lists one site's profiles.
  const profilesSiteId = siteFromHash.siteId;
  const displayProfiles = useMemo(
    () => (readsAllowed ? profiles : NO_PROFILES)
      .filter(profile => !profilesSiteId || profile.siteId === profilesSiteId)
      .map(profile => mapProfileToDisplay(profile, t)),
    [readsAllowed, profiles, profilesSiteId, t]
  );
  const profileNames = useMemo(() => Object.fromEntries(profiles.map(p => [p.id, p.name])), [profiles]);
  const profileNamesState = profilesLoading ? 'loading' : profilesFailed ? 'failed' : 'known';

  const profileSubnets = useMemo(() => {
    const map: Record<string, string[]> = {};
    for (const p of profiles) {
      if (p.subnets?.length) map[p.id] = p.subnets;
    }
    return map;
  }, [profiles]);

  // Sites are fetched lazily now that the org switcher no longer preloads
  // them; the profile form and changes-panel site filter need the list.
  useEffect(() => {
    if (readsAllowed && currentOrgId && sites.length === 0) void fetchSites();
  }, [readsAllowed, currentOrgId, sites.length, fetchSites]);

  const siteOptions = useMemo(() => sites.map(s => ({ id: s.id, name: s.name, timezone: s.timezone })), [sites]);

  const formInitialValues = useMemo<DiscoveryProfileFormValues | undefined>(
    () => (editingProfile ? profileToForm(editingProfile) : undefined),
    [editingProfile]
  );
  const storedFacts = useMemo(
    () => (editingProfile ? storedProfileFacts(editingProfile, t) : undefined),
    [editingProfile, t]
  );

  /** The whole profile; null when it is not there any more. */
  const readProfile = async (id: string): Promise<ApiDiscoveryProfile | null> => {
    const response = await fetchWithAuth(`/discovery/profiles/${id}`);
    if (response.status === 404) return null;
    if (!response.ok) {
      const errData = await response.json().catch(() => null);
      throw new Error(errData?.error ?? t('discoveryPage.errors.loadProfileDetailsHttp', { status: response.status }));
    }
    const data = await response.json();
    return data.data ?? data.profile ?? data;
  };

  const handleSubmitProfile = async (values: DiscoveryProfileFormValues) => {
    setSavingProfile(true);
    setProfileFormError(undefined);

    if (!values.siteId) {
      setProfileFormError(t('discoveryPage.errors.selectSite'));
      setSavingProfile(false);
      return;
    }

    // A stored login is asked for a user name or a passphrase only when that is what was changed.
    const before = formInitialValues?.snmp;
    if (values.snmp.version === 'v3') {
      const newLogin = before?.version !== 'v3';
      if (!values.snmp.username.trim() && (newLogin || before.username !== values.snmp.username)) {
        setProfileFormError(t('discoveryPage.errors.snmpUsername'));
        setSavingProfile(false);
        return;
      }
      if (typeof values.snmp.authPassphrase === 'string' && !values.snmp.authPassphrase.trim() && (newLogin || before.authPassphrase !== values.snmp.authPassphrase)) {
        setProfileFormError(t('discoveryPage.errors.snmpAuthPassphrase'));
        setSavingProfile(false);
        return;
      }
    }

    const payload = editingProfile
      ? profilePatch(editingProfile, values)
      : { ...newProfileBody(values), ...(currentOrgId ? { orgId: currentOrgId } : {}) };
    if (editingProfile && Object.keys(payload).length === 0) {
      setSavingProfile(false);
      setEditingProfile(null);
      setIsProfileModalOpen(false);
      return;
    }

    try {
      const url = editingProfile
        ? `/discovery/profiles/${editingProfile.id}`
        : '/discovery/profiles';
      const method = editingProfile ? 'PATCH' : 'POST';
      const previousSiteId = editingProfile?.siteId;
      const created = !editingProfile;

      await runAction<ApiDiscoveryProfile & { assetMove?: ProfileAssetMoveSummary | null }>({
        request: () => fetchWithAuth(url, {
          method,
          body: JSON.stringify(payload)
        }),
        errorFallback: t('discoveryPage.errors.saveProfile'),
        friendly: (code) => (code === 'PROFILE_CHANGED' ? t('discoveryPage.errors.saveProfile') : undefined),
        successMessage: (saved) => composeProfileSavedToast(t, {
          created,
          name: saved?.name ?? values.name,
          previousSiteId,
          siteId: saved?.siteId ?? values.siteId,
          siteName: siteOptions.find(site => site.id === (saved?.siteId ?? values.siteId))?.name,
          assetMove: saved?.assetMove ?? null
        }),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });

      await fetchProfiles();
      setEditingProfile(null);
      setIsProfileModalOpen(false);
      setProfileFormError(undefined);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (editingProfile && err instanceof ActionError && err.code === 'PROFILE_CHANGED') {
        // The form starts again from what is stored now, so the next save cannot undo the other person's change.
        const current = await readProfile(editingProfile.id).catch(() => null);
        if (current) {
          setEditingProfile(current);
          void fetchProfiles();
        }
        setProfileFormError(current ? t('discoveryPage.errors.profileChanged') : t('discoveryPage.errors.profileChangedUnread'));
        return;
      }
      // runAction already toasted a non-401 ActionError; the modal stays open,
      // so mirror the message inline where the user is looking.
      setProfileFormError(err instanceof Error ? err.message : t('discoveryPage.errors.generic'));
    } finally {
      setSavingProfile(false);
    }
  };

  const loadMovableAssetCount = useCallback(async () => {
    if (!editingProfile) return 0;
    const response = await fetchWithAuth(`/discovery/profiles/${editingProfile.id}/movable-assets`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { count?: number };
    return typeof data.count === 'number' ? data.count : 0;
  }, [editingProfile]);

  // #7969: devices in the chosen site, for the profile's scan-agent picker.
  // The API re-validates the pin (same org + site) on save.
  const loadSiteAgents = useCallback(async (siteId: string): Promise<ScanAgentOption[]> => {
    const params = new URLSearchParams({ siteId, limit: '500' });
    if (currentOrgId) params.set('orgId', currentOrgId);
    const response = await fetchWithAuth(`/devices?${params.toString()}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const raw = asList<{ id: string; displayName?: string | null; hostname?: string | null; status?: string }>(await response.json(), 'devices');
    return raw
      .map(device => ({
        id: device.id,
        name: device.displayName || device.hostname || device.id,
        online: device.status === 'online',
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [currentOrgId]);

  const handleDeleteProfile = (profile: DiscoveryProfile) => {
    setPendingDeleteProfile(profile);
  };

  const confirmDeleteProfile = async () => {
    const profile = pendingDeleteProfile;
    if (!profile) return;

    setProfilesError(undefined);
    setDeletingProfile(true);

    try {
      await runAction({
        request: () => fetchWithAuth(`/discovery/profiles/${profile.id}`, {
          method: 'DELETE'
        }),
        errorFallback: t('discoveryPage.errors.deleteProfile'),
        successMessage: t('discoveryPage.toasts.profileDeleted', { name: profile.name }),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });

      setPendingDeleteProfile(null);
      await fetchProfiles();
    } catch (err) {
      setPendingDeleteProfile(null);
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        setProfilesError(err.message);
      } else {
        setProfilesError(err instanceof Error ? err.message : t('discoveryPage.errors.generic'));
      }
    } finally {
      setDeletingProfile(false);
    }
  };

  const handleRunProfile = async (profile: DiscoveryProfile) => {
    setProfilesError(undefined);
    setRunningProfileId(profile.id);

    try {
      await runAction({
        request: () => fetchWithAuth('/discovery/scan', {
          method: 'POST',
          body: JSON.stringify({ profileId: profile.id })
        }),
        errorFallback: t('discoveryPage.errors.runProfile', { name: profile.name }),
        successMessage: t('discoveryPage.toasts.scanQueued', { name: profile.name }),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });

      // Switch to jobs tab filtered to this profile so user can see the queued scan
      navigateToTab('jobs', profile.id);
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        setProfilesError(err.message);
      } else {
        setProfilesError(err instanceof Error ? err.message : t('discoveryPage.errors.generic'));
      }
    } finally {
      setRunningProfileId(null);
    }
  };

  const handleEditProfile = async (profile: DiscoveryProfile) => {
    setProfilesError(undefined);
    setProfileFormError(undefined);
    try {
      const fullProfile = await readProfile(profile.id);
      if (!orgIsCurrent()) return;
      if (!fullProfile) {
        // Never the list row instead: it carries no SNMP settings, so the form would call them unset.
        setProfilesError(t('discoveryPage.errors.profileDeletedRefresh'));
        return;
      }
      setEditingProfile(fullProfile);
      setIsProfileModalOpen(true);
    } catch (err) {
      setProfilesError(friendlyFetchError(err, t('discoveryPage.errors.loadProfileDetails')));
    }
  };

  const navigateToTab = useCallback((tab: DiscoveryTab, profileId?: string) => {
    if (typeof window !== 'undefined') {
      window.location.hash = formatDiscoveryHash({ tab, filters: profileId ? { profile: profileId } : {} });
    }
    setActiveTab(tab);
  }, []);

  const handleNavigateToJobs = useCallback((profileId: string) => {
    navigateToTab('jobs', profileId);
  }, [navigateToTab]);

  // A tab opens without filters: they stay with the address they were set in.
  const handleTabClick = useCallback((tab: DiscoveryTab) => navigateToTab(tab), [navigateToTab]);

  // The changes dropdown writes its site into the hash (a new entry, so Back restores it).
  const handleChangesSite = useCallback((siteId: string | null, resetFilters = false) => {
    window.location.hash = formatDiscoveryHash({
      tab: 'changes',
      siteId,
      // A baseline is one site's: it goes with the site, in the same history entry.
      filters: resetFilters ? {} : changesFiltersForOtherSite(window.location.hash),
    });
  }, []);

  const { permissions, can } = usePermissions();
  const canManageProfiles = can('devices', 'write');
  const canScan = can('devices', 'execute');
  // The map and every read of a site's topology ask for it; the other tabs for devices:read.
  const mayReadTopology = can('topology', 'read');
  // A link to the map: no panel then, for there is no tab that names it.
  const mapWithheld = activeTab === 'topology' && !mayReadTopology;
  // The shell reads the permissions once for a session; a map that waits for them asks itself.
  const mapUndecided = mapWithheld && permissions === undefined;
  const [permissionsFailed, setPermissionsFailed] = useState(false);
  const readPermissions = useCallback(async () => {
    setPermissionsFailed(false);
    await fetchAndApplyPreferences();
    setPermissionsFailed(true); // seen only while they are still not known
  }, []);
  useEffect(() => {
    if (mapUndecided) void readPermissions();
  }, [mapUndecided, readPermissions]);

  const newProfileReasonId = useId();

  // A form or a question of one organization does not stay over the assets of all.
  useEffect(() => {
    if (!allOrgsMode) return;
    setAskDiscard(false);
    setIsProfileModalOpen(false);
    setEditingProfile(null);
    setProfileDirty(false);
    setPendingDeleteProfile(null);
  }, [allOrgsMode]);

  const closeProfileForm = () => {
    setAskDiscard(false);
    setIsProfileModalOpen(false);
    setEditingProfile(null);
    setProfileFormError(undefined);
  };
  const handleCloseProfileModal = () => {
    if (savingProfile) return;
    if (profileDirty) setAskDiscard(true);
    else closeProfileForm();
  };

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<Radar className="h-5 w-5" />}
        title={t('discoveryPage.title')}
        description={t('discoveryPage.description')}
        actions={activeTab === 'profiles' && canManageProfiles && (
          <button
            type="button"
            className="flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-primary"
            // Not `disabled`: the reason must be found with the keyboard too.
            aria-disabled={allOrgsMode || undefined}
            aria-describedby={allOrgsMode ? newProfileReasonId : undefined}
            title={allOrgsMode ? t('networkAssets:pages.chooseOrgToScan') : undefined}
            onClick={() => {
              if (allOrgsMode) return;
              setEditingProfile(null);
              setProfileFormError(undefined);
              setIsProfileModalOpen(true);
            }}
          >
            <Plus className="h-4 w-4" />
            {t('discoveryPage.actions.newProfile')}
            {allOrgsMode && <span id={newProfileReasonId} hidden>{t('networkAssets:pages.chooseOrgToScan')}</span>}
          </button>
        )}
      />

      <SiteScopeChip scope={siteFromHash.scope} onRemove={siteFromHash.remove} onRetry={siteFromHash.retry} />

      {siteBlocksPage ? null : siteResolving && (allOrgsMode || scope.status !== 'resolved') ? null : scope.status === 'error' ? (
        <OrgLoadFailedState error={scope.error} />
      ) : scope.status === 'loading' ? null : scope.status === 'empty' ? (
        <OrgRequiredState description={t('discoveryPage.allOrgs.description')} />
      ) : (
        <>
      <OverflowTabs
        tabs={DISCOVERY_TABS.filter((id) => id !== 'topology' || mayReadTopology).map((id) => {
          const Icon = TAB_ICONS[id];
          return { id, label: tabLabels[id], icon: <Icon className="h-4 w-4" />, feature: id === 'topology' ? 'topology_map' as const : undefined };
        })}
        activeTab={activeTab}
        onTabChange={(id) => handleTabClick(id as DiscoveryTab)}
        testIdPrefix={TAB_PREFIX}
        ariaLabel={t('discoveryPage.title')}
        mobileMode="scroll"
      />

      <div {...(mapWithheld ? {} : { role: 'tabpanel', id: overflowPanelId(activeTab, TAB_PREFIX), 'aria-labelledby': overflowTabId(activeTab, TAB_PREFIX) })}>
      {mapWithheld ? (
        mapUndecided && permissionsFailed ? (
          <LoadErrorState
            error={{ kind: 'error', message: t('networkTopologyMap.errors.generic'), retryable: true }}
            onRetry={() => void readPermissions()}
            title={t('networkTopologyMap.errors.fetch')}
            testId="discovery-topology-permissions-error"
          />
        ) : mapUndecided
          ? <p role="status" data-testid="discovery-topology-loading" className="text-sm text-muted-foreground">{t('networkTopologyMap.loading')}</p>
          : <AccessDenied />
      ) : allOrgsMode && activeTab !== 'assets' ? (
        <OrgRequiredState description={t('networkAssets:pages.chooseOrgForTab')} />
      ) : (
      <>
      {activeTab === 'profiles' && (
        <DiscoveryProfileList
          profiles={displayProfiles}
          otherSites={profiles.length > displayProfiles.length}
          loading={profilesLoading || !(readsAllowed && (profilesKnown || profilesFailed))}
          readError={profilesReadError}
          error={profilesError}
          denied={profilesDenied}
          onRetry={fetchProfiles}
          onEdit={canManageProfiles ? handleEditProfile : undefined}
          onDelete={canManageProfiles ? handleDeleteProfile : undefined}
          onRun={canScan ? handleRunProfile : undefined}
          runningProfileId={runningProfileId}
          onViewJobs={handleNavigateToJobs}
        />
      )}

      {activeTab === 'jobs' && (
        <DiscoveryJobList
          key={currentOrgId}
          profileSubnets={profilesKnown ? profileSubnets : undefined}
          profilesLoading={profilesLoading}
          profileNames={profileNames}
          profileNamesState={profileNamesState}
        />
      )}

      {activeTab === 'assets' && readsAllowed && (
        <DiscoveryAssetsTab
          siteId={siteFromHash.siteId}
          profileNames={profileNames}
          profileNamesState={profileNamesState}
          onViewDetails={openQuickView}
        />
      )}

      {activeTab === 'topology' && (readsAllowed || keepViewWhileResolving) && (
        <>
          {/* The fallback map (explorer off for the site) draws the page's site, or the whole
              organization when the hash names none (#14564). A site picked in the entry's own
              select is pending here while the entry stays mounted: the map waits for it rather
              than read and draw the organization under that site's chip. */}
          <TopologyEntry
            sites={sites}
            organization={{ currentOrgId, selectOrganization }}
            legacy={readsAllowed
              ? <NetworkTopologyMap siteId={siteFromHash.siteId} onNodeClick={openQuickView} />
              : <p role="status" className="text-sm text-muted-foreground">{t('networkTopologyMap.loading')}</p>}
          />
        </>
      )}

      {activeTab === 'changes' && (readsAllowed || keepViewWhileResolving) && (
        <NetworkChangesPanel
          key={currentOrgId}
          currentOrgId={currentOrgId}
          siteOptions={siteOptions}
          siteId={siteFromHash.scope.status === 'pending' ? siteFromHash.scope.siteId : siteFromHash.siteId}
          onSiteChange={handleChangesSite}
          readsHeld={!readsAllowed}
        />
      )}

      {activeTab === 'baselines' && readsAllowed && (
        // `#baselines/site/<id>` opens the tab on one site (#14522); the panel's
        // own site dropdown still lets a user pick one when creating a baseline.
        // "Changes" of a baseline opens the Changes tab on that baseline, on the same site when one is set.
        <NetworkBaselinesPanel
          key={currentOrgId}
          currentOrgId={currentOrgId}
          currentSiteId={siteFromHash.siteId ?? null}
          siteOptions={siteOptions}
        />
      )}
      </>
      )}
      </div>
      {quickViewId && quickViewReads && (activeTab === 'assets' || activeTab === 'topology') && (
        quickView.error?.retryable ? (
          <Dialog open onClose={closeQuickView} title={t('assetDetailModal.deviceDetailsTitle')} maxWidth="md" className="p-6">
            <LoadErrorState
              error={quickView.error}
              onRetry={quickView.reload}
              title={t('assetDetailModal.detailsUnavailableTitle')}
              testId="discovery-quick-view-failed"
            />
          </Dialog>
        ) : (
          <AssetDetailModal open asset={quickView.data} loading={quickView.loading} onClose={closeQuickView} />
        )
      )}
        </>
      )}

      {isProfileModalOpen && (
        <Dialog
          open
          onClose={handleCloseProfileModal}
          title={editingProfile ? t('discoveryPage.modal.editTitle') : t('discoveryPage.modal.newTitle')}
          maxWidth="5xl"
          className="p-6"
          dismissOnBackdrop={false}
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold">
                {editingProfile ? t('discoveryPage.modal.editTitle') : t('discoveryPage.modal.newTitle')}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {t('discoveryPage.modal.description')}
              </p>
            </div>
            <button
              type="button"
              onClick={handleCloseProfileModal}
              className="flex h-8 w-8 items-center justify-center rounded-md border text-muted-foreground hover:text-foreground"
              disabled={savingProfile}
              aria-label={t('discoveryPage.modal.closeAria')}
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-5 max-h-[calc(100vh-12rem)] overflow-y-auto pr-1">
            <DiscoveryProfileForm
              initialValues={formInitialValues}
              stored={storedFacts}
              sites={siteOptions}
              onSubmit={handleSubmitProfile}
              onCancel={handleCloseProfileModal}
              submitLabel={editingProfile
                ? (savingProfile ? t('discoveryPage.modal.updating') : t('discoveryPage.modal.updateProfile'))
                : (savingProfile ? t('discoveryPage.modal.creating') : t('discoveryPage.modal.createProfile'))}
              disabled={savingProfile}
              error={profileFormError}
              loadMovableAssetCount={editingProfile ? loadMovableAssetCount : undefined}
              loadSiteAgents={loadSiteAgents}
              onDirtyChange={setProfileDirty}
            />
          </div>
        </Dialog>
      )}

      <ConfirmDialog
        open={askDiscard}
        onClose={() => setAskDiscard(false)}
        onConfirm={closeProfileForm}
        title={t('discoveryPage.modal.unsaved.title')}
        message={editingProfile ? t('discoveryPage.modal.unsaved.message', { name: editingProfile.name }) : t('discoveryPage.modal.unsaved.messageNew')}
        confirmLabel={t('discoveryPage.modal.unsaved.discard')}
        cancelLabel={t('discoveryPage.modal.unsaved.keep')}
        variant="warning"
      />

      <ConfirmDialog
        open={pendingDeleteProfile !== null}
        onClose={() => { if (!deletingProfile) setPendingDeleteProfile(null); }}
        onConfirm={() => void confirmDeleteProfile()}
        title={t('discoveryProfileList.actions.deleteProfile')}
        message={pendingDeleteProfile
          ? t('discoveryPage.confirmDeleteProfile', { name: pendingDeleteProfile.name })
          : ''}
        confirmLabel={t('discoveryProfileList.actions.deleteProfile')}
        variant="destructive"
        isLoading={deletingProfile}
        confirmTestId="discovery-profile-delete-confirm"
      />
    </div>
  );
}
