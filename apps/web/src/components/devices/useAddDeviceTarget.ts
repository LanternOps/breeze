import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ResolvedEnrollmentDefaults } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore, type Organization, type Site } from '../../stores/orgStore';
import { fetchAllPages, ListFetchError } from '@/lib/fetchAllPages';
import { sortByDisplayName } from '@/lib/sortByDisplayName';

/** Organizations an agent can enroll into; the API refuses any other. */
const ENROLLABLE_STATUSES: ReadonlySet<Organization['status']> = new Set(['active', 'trial']);

interface PickedOrgSites {
  orgId: string;
  status: 'loading' | 'ready' | 'failed';
  sites: Site[];
  enrollmentDefaults: ResolvedEnrollmentDefaults | null;
}

/** This window's own read through the store, whose `isLoading` and `error` are also those of its other reads. */
interface StoreRead {
  orgId: string;
  /** The store's list when the read began: a read that succeeds puts another in its place, a failed one leaves it. */
  before: Site[];
  settled: boolean;
}

const NO_SITES: Site[] = [];

/** One organization's sites, with the enrollment defaults that ride on the first page (#2776). */
async function readOrgSites(orgId: string, signal: AbortSignal): Promise<Pick<PickedOrgSites, 'sites' | 'enrollmentDefaults'>> {
  let enrollmentDefaults: ResolvedEnrollmentDefaults | null = null;
  const sites = await fetchAllPages<Site>(async (page, limit) => {
    const res = await fetchWithAuth(
      `/orgs/sites?organizationId=${orgId}${page === 1 ? '&includeEnrollmentDefaults=1' : ''}&page=${page}&limit=${limit}`,
      { signal },
    );
    if (!res.ok) throw new ListFetchError(res.status, `Failed to fetch sites (status ${res.status})`);
    const body = await res.json();
    if (page === 1) enrollmentDefaults = body?.enrollmentDefaults ?? null;
    return body;
  }, { aliasKeys: ['sites'] });
  return { sites: sortByDisplayName(sites ?? []), enrollmentDefaults };
}

/**
 * The organization the Add device window is for, and its sites. The header's
 * organization when there is one (the store holds its sites). Under "All
 * organizations" the store holds none, so the window asks, unless there is only
 * one to choose, and reads that organization's sites itself.
 */
export function useAddDeviceTarget(isOpen: boolean) {
  const store = useOrgStore();
  const { currentOrgId, organizations, fetchSites, fetchOrganizations } = store;
  const [pickedOrgId, setPickedOrgId] = useState('');
  const [picked, setPicked] = useState<PickedOrgSites | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [storeRead, setStoreRead] = useState<StoreRead | null>(null);

  const options = useMemo(
    () => (organizations ?? []).filter((org) => ENROLLABLE_STATUSES.has(org.status)),
    [organizations],
  );
  const asks = !currentOrgId && options.length > 1;
  const onlyOrgId = options.length === 1 ? options[0]!.id : null;
  const chosenOrgId = options.some((org) => org.id === pickedOrgId) ? pickedOrgId : null;
  const ownOrgId = currentOrgId ? null : (onlyOrgId ?? chosenOrgId);
  const orgId = currentOrgId ?? ownOrgId;

  // A reopened window asks again: the next device may be another customer's.
  useEffect(() => {
    if (!isOpen) setPickedOrgId('');
  }, [isOpen]);

  // Sites are fetched lazily (the switcher does not preload them).
  const storeSites = store.sites;
  const storeSiteCount = storeSites.length;
  const latestStoreSites = useRef(storeSites);
  latestStoreSites.current = storeSites;
  const readStoreSites = useCallback(async () => {
    if (!currentOrgId) return;
    const read: StoreRead = { orgId: currentOrgId, before: latestStoreSites.current, settled: false };
    setStoreRead(read);
    await fetchSites();
    // Only for the read that is still the last one: a retry or another organization may have begun its own.
    setStoreRead((last) => (last === read ? { ...read, settled: true } : last));
  }, [currentOrgId, fetchSites]);
  useEffect(() => {
    if (isOpen && currentOrgId && storeSiteCount === 0) void readStoreSites();
  }, [isOpen, currentOrgId, storeSiteCount, readStoreSites]);

  useEffect(() => {
    if (!isOpen || !ownOrgId) return;
    const controller = new AbortController();
    const settle = (next: PickedOrgSites) => {
      // Another organization was chosen meanwhile: this answer is not its.
      if (!controller.signal.aborted) setPicked(next);
    };
    setPicked({ orgId: ownOrgId, status: 'loading', sites: [], enrollmentDefaults: null });
    readOrgSites(ownOrgId, controller.signal).then(
      (answer) => settle({ orgId: ownOrgId, status: 'ready', ...answer }),
      () => settle({ orgId: ownOrgId, status: 'failed', sites: [], enrollmentDefaults: null }),
    );
    return () => controller.abort();
  }, [isOpen, ownOrgId, attempt]);

  const answered = storeSiteCount > 0 || (storeRead?.orgId === currentOrgId && storeRead?.before !== storeSites);
  const storeFailed = !answered && storeRead?.orgId === currentOrgId && !!storeRead?.settled;
  const own = picked && picked.orgId === ownOrgId ? picked : null;
  const listedSites = currentOrgId ? store.sites : (own?.sites ?? NO_SITES);
  const sites = useMemo(() => listedSites.filter((site) => site.orgId === orgId), [listedSites, orgId]);

  const organizationsFailed = !orgId && !asks && !!store.organizationsFailure;
  /** Reading again cannot help against a refusal. */
  const organizationsDenied = organizationsFailed && store.organizationsFailure === 'denied';
  const organizationsPending = !orgId && !asks && !organizationsFailed && store.organizationsLoaded === false;

  const retry = useCallback(() => {
    if (organizationsFailed) void fetchOrganizations();
    else if (currentOrgId) void readStoreSites();
    else setAttempt((n) => n + 1);
  }, [organizationsFailed, currentOrgId, fetchOrganizations, readStoreSites]);

  return {
    orgId,
    orgName: organizations?.find((org) => org.id === orgId)?.name ?? null,
    /** The window must ask which organization: all are chosen in the header, and there are several. */
    asks,
    options,
    pickOrg: setPickedOrgId,
    sites,
    loading: currentOrgId ? !answered && !storeFailed : organizationsPending || (!!ownOrgId && (!own || own.status === 'loading')),
    failed: currentOrgId ? storeFailed : own?.status === 'failed',
    organizationsFailed,
    /** Read, and none of them can take a device. */
    noOrganizations: !orgId && !asks && !organizationsFailed && !organizationsPending,
    /** Absent when reading again cannot help. */
    retry: organizationsDenied ? undefined : retry,
    enrollmentDefaults: currentOrgId ? store.enrollmentDefaults : (own?.enrollmentDefaults ?? null),
    /** The organization a request must name, or undefined when the header's is sent anyway. */
    orgIdOverride: currentOrgId ? undefined : (ownOrgId ?? undefined),
  };
}
