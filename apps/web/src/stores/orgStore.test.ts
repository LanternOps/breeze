import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

const person = vi.hoisted(() => ({ permissions: undefined as { resource: string; action: string }[] | undefined }));
vi.mock('./auth', () => ({
  // The server confirms the stored list: the same rights, read again.
  useAuthStore: { getState: () => ({ sessionGeneration: 0, user: { permissions: person.permissions } }) },
  fetchAndApplyPreferences: async () => { person.permissions = [...(person.permissions ?? [])]; },
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn()
}));

import { fetchWithAuth } from './auth';
import { getCurrentOrganization, MAX_RECENT_ORGS, useOrgStore } from './orgStore';
import type { ServiceManagementMode } from './orgStore';
import { orgScopeStamp } from '../lib/orgScopeStamp';

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('org store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem('breeze-org');
    useOrgStore.setState({
      currentPartnerId: null,
      currentOrgId: null,
      allOrgs: false,
      lastOrgId: null,
      partners: [],
      organizations: [],
      organizationsLoaded: false,
      organizationsFailure: null,
      sites: [],
      isLoading: false,
      error: null,
      serviceManagementMode: 'native',
      recentOrgIds: []
    });
  });

  it('fetchOrganizations tells a refusal from a fault, and forgets it only when a read succeeds', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ error: 'Forbidden' }, false, 403));
    await useOrgStore.getState().fetchOrganizations();
    expect(useOrgStore.getState()).toMatchObject({ error: 'Failed to fetch organizations', organizationsFailure: 'denied' });
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({}, false, 500));
    await useOrgStore.getState().fetchOrganizations();
    expect(useOrgStore.getState()).toMatchObject({ error: 'Failed to fetch organizations', organizationsFailure: 'failed' });
    useOrgStore.setState({ organizationsFailure: null });
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse(null));
    await useOrgStore.getState().fetchOrganizations();
    expect(useOrgStore.getState()).toMatchObject({ error: 'Failed to fetch organizations', organizationsFailure: 'failed', organizationsLoaded: false });
    // Neither the start of another read nor one of the partners takes it away.
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ data: [], pagination: { total: 0 } }));
    const again = useOrgStore.getState().fetchOrganizations();
    expect(useOrgStore.getState()).toMatchObject({ error: null, organizationsFailure: 'failed' });
    await again;
    expect(useOrgStore.getState()).toMatchObject({ organizationsLoaded: true, organizationsFailure: null });
  });

  it('fetchOrganizations auto-selects first org and loads its sites', async () => {
    useOrgStore.setState({ currentPartnerId: 'partner-1' });

    fetchWithAuthMock
      .mockResolvedValueOnce(
        makeResponse({
          data: [{ id: 'org-1', partnerId: 'partner-1', name: 'Org One', status: 'active' }]
        })
      )
      .mockResolvedValueOnce(
        makeResponse({
          data: [
            {
              id: 'site-1',
              organizationId: 'org-1',
              name: 'HQ',
              status: 'active',
              deviceCount: 10
            }
          ]
        })
      );

    await useOrgStore.getState().fetchOrganizations();
    await flushAsync();

    expect(fetchWithAuthMock).toHaveBeenCalledWith('/orgs/organizations?page=1&limit=100&partnerId=partner-1');
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      '/orgs/sites?organizationId=org-1&includeEnrollmentDefaults=1&page=1&limit=100'
    );
    expect(useOrgStore.getState().currentOrgId).toBe('org-1');
    expect(useOrgStore.getState().sites).toHaveLength(1);
    expect(getCurrentOrganization()?.id).toBe('org-1');
  });

  it('keeps explicit All-orgs scope across a re-fetch (does not snap back to first org)', async () => {
    // The All-orgs pill clears the selection: currentOrgId null + allOrgs true.
    useOrgStore.getState().setOrganization('');
    expect(useOrgStore.getState().currentOrgId).toBeNull();
    expect(useOrgStore.getState().allOrgs).toBe(true);

    useOrgStore.setState({ currentPartnerId: 'partner-1' });
    fetchWithAuthMock.mockResolvedValueOnce(
      makeResponse({
        data: [{ id: 'org-1', partnerId: 'partner-1', name: 'Org One', status: 'active' }]
      })
    );

    await useOrgStore.getState().fetchOrganizations();
    await flushAsync();

    // Auto-select must be suppressed so the user's All-orgs choice survives the
    // post-switch reload instead of silently jumping to org-1.
    expect(useOrgStore.getState().currentOrgId).toBeNull();
    expect(useOrgStore.getState().allOrgs).toBe(true);
  });

  it('clearOrgContext resets the persisted scope fields (no cross-session leak)', () => {
    useOrgStore.getState().setOrganization('org-9');
    useOrgStore.getState().setOrganization(''); // explicit All-orgs
    expect(useOrgStore.getState().allOrgs).toBe(true);
    expect(useOrgStore.getState().lastOrgId).toBe('org-9');

    useOrgStore.setState({ organizationsFailure: 'denied' });

    useOrgStore.getState().clearOrgContext();

    expect(useOrgStore.getState().organizationsFailure).toBeNull();
    // A logout must not leave All-orgs / a stale lastOrgId for the next user.
    expect(useOrgStore.getState().allOrgs).toBe(false);
    expect(useOrgStore.getState().lastOrgId).toBeNull();
    expect(useOrgStore.getState().currentOrgId).toBeNull();
  });

  it('tells the shared parts when another organization is in view, and only then', () => {
    let before = orgScopeStamp();
    const moved = () => { const now = orgScopeStamp(); const up = now > before; before = now; return up; };
    useOrgStore.getState().selectOrganization('org-1');
    expect(moved()).toBe(true);
    useOrgStore.setState({ isLoading: true, sites: [] });
    expect(moved()).toBe(false);
    useOrgStore.getState().setOrganization('');
    expect(moved()).toBe(true);
    useOrgStore.getState().setOrganization('org-2');
    expect(moved()).toBe(true);
  });

  it('selecting a concrete org records it as lastOrgId and clears All-orgs', () => {
    useOrgStore.getState().setOrganization('');
    expect(useOrgStore.getState().allOrgs).toBe(true);

    useOrgStore.getState().setOrganization('org-7');

    expect(useOrgStore.getState().currentOrgId).toBe('org-7');
    expect(useOrgStore.getState().allOrgs).toBe(false);
    expect(useOrgStore.getState().lastOrgId).toBe('org-7');
  });

  it('fetchPartners uses orgs route and auto-selects first partner', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(
        makeResponse({
          data: [{ id: 'partner-1', name: 'Partner One', status: 'active' }]
        })
      )
      .mockResolvedValueOnce(
        makeResponse({
          data: [{ id: 'org-1', partnerId: 'partner-1', name: 'Org One', status: 'active' }]
        })
      )
      .mockResolvedValueOnce(makeResponse({ data: [] }));

    await useOrgStore.getState().fetchPartners();
    await flushAsync();

    expect(fetchWithAuthMock).toHaveBeenCalledWith('/orgs/partners');
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/orgs/organizations?page=1&limit=100&partnerId=partner-1');
    expect(useOrgStore.getState().currentPartnerId).toBe('partner-1');
    expect(useOrgStore.getState().partners).toHaveLength(1);
  });

  it('fetchPartners adopting the first partner preserves an explicit All-orgs choice', async () => {
    // /settings/partner regression: pages that fetch partners must not hijack
    // the user's context. Adopting the first partner id used to go through
    // setPartner, whose reset + auto-select snapped scope to the first org.
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });

    fetchWithAuthMock
      .mockResolvedValueOnce(
        makeResponse({ data: [{ id: 'partner-1', name: 'Partner One', status: 'active' }] })
      )
      .mockResolvedValueOnce(
        makeResponse({
          data: [{ id: 'org-1', partnerId: 'partner-1', name: 'Org One', status: 'active' }]
        })
      );

    await useOrgStore.getState().fetchPartners();
    await flushAsync();

    expect(useOrgStore.getState().currentPartnerId).toBe('partner-1');
    expect(useOrgStore.getState().currentOrgId).toBeNull();
    expect(useOrgStore.getState().allOrgs).toBe(true);
  });

  it('fetchPartners adopting the first partner preserves a concrete org selection', async () => {
    useOrgStore.setState({ currentOrgId: 'org-2', lastOrgId: 'org-2' });

    fetchWithAuthMock
      .mockResolvedValueOnce(
        makeResponse({ data: [{ id: 'partner-1', name: 'Partner One', status: 'active' }] })
      )
      .mockResolvedValueOnce(
        makeResponse({
          data: [
            { id: 'org-1', partnerId: 'partner-1', name: 'Org One', status: 'active' },
            { id: 'org-2', partnerId: 'partner-1', name: 'Org Two', status: 'active' }
          ]
        })
      );

    await useOrgStore.getState().fetchPartners();
    await flushAsync();

    expect(useOrgStore.getState().currentPartnerId).toBe('partner-1');
    expect(useOrgStore.getState().currentOrgId).toBe('org-2');
  });

  it('fetchSites populates the shared site cache for the selected org', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1' });

    fetchWithAuthMock.mockResolvedValueOnce(
      makeResponse({
        data: [
          {
            id: 'site-1',
            organizationId: 'org-1',
            name: 'HQ',
            status: 'active',
            deviceCount: 5
          }
        ]
      })
    );

    await useOrgStore.getState().fetchSites();

    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      '/orgs/sites?organizationId=org-1&includeEnrollmentDefaults=1&page=1&limit=100'
    );
    expect(useOrgStore.getState().sites.map((s) => s.id)).toEqual(['site-1']);
  });

  it('walks past the first page of sites and only page 1 pays for the enrollment-defaults join (#6412)', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1' });
    const sitePage = (from: number, size: number) =>
      Array.from({ length: size }, (_, i) => ({
        id: `site-${from + i}`,
        organizationId: 'org-1',
        name: `Site ${from + i}`,
        status: 'active',
        deviceCount: 0,
      }));

    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse({ data: sitePage(1, 100), pagination: { total: 103 } }))
      .mockResolvedValueOnce(makeResponse({ data: sitePage(101, 3), pagination: { total: 103 } }));

    await useOrgStore.getState().fetchSites();

    expect(useOrgStore.getState().sites).toHaveLength(103);
    // The site the single-page fetch used to hide.
    expect(useOrgStore.getState().sites.map((s) => s.id)).toContain('site-103');
    // `includeEnrollmentDefaults` costs a second pooled connection per request
    // and only page 1's answer is read, so pages 2+ must not ask for it.
    expect(fetchWithAuthMock).toHaveBeenNthCalledWith(
      2,
      '/orgs/sites?organizationId=org-1&page=2&limit=100',
    );
  });

  it('captures the enrollment defaults riding along on the sites response (#2776)', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1' });

    fetchWithAuthMock.mockResolvedValueOnce(
      makeResponse({
        data: [],
        enrollmentDefaults: { ttlMinutes: 10080, deviceCount: 25, maxTtlMinutes: 43200 }
      })
    );

    await useOrgStore.getState().fetchSites();

    // No second round trip — the Add Device modal reads these straight off the
    // store when it opens. This store is the ONLY caller that opts in to the
    // extra settings read, so other GET /orgs/sites callers pay nothing.
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    expect(String(fetchWithAuthMock.mock.calls[0][0])).toContain(
      'includeEnrollmentDefaults=1'
    );
    expect(useOrgStore.getState().enrollmentDefaults).toEqual({
      ttlMinutes: 10080,
      deviceCount: 25,
      maxTtlMinutes: 43200
    });
  });

  it('drops the previous org\'s enrollment defaults when the selection changes', () => {
    useOrgStore.setState({
      currentOrgId: 'org-1',
      enrollmentDefaults: { ttlMinutes: 10080, deviceCount: 25, maxTtlMinutes: 43200, ttlConfigured: true, deviceCountConfigured: true }
    });

    // Showing org-1's cap while minting a link for org-2 would be a
    // cross-tenant misstatement.
    useOrgStore.getState().selectOrganization('org-2');
    expect(useOrgStore.getState().enrollmentDefaults).toBeNull();
  });

  it('sets error when organization fetch fails', async () => {
    useOrgStore.setState({ currentPartnerId: 'partner-1' });
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ error: 'nope' }, false, 500));

    await useOrgStore.getState().fetchOrganizations();

    expect(useOrgStore.getState().error).toBe('Failed to fetch organizations');
    expect(useOrgStore.getState().isLoading).toBe(false);
  });

  it('marks organizationsLoaded only after a successful fetch (empty-partner is distinguishable from loading)', async () => {
    useOrgStore.setState({ currentPartnerId: 'partner-1' });
    expect(useOrgStore.getState().organizationsLoaded).toBe(false);

    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ data: [] }));
    await useOrgStore.getState().fetchOrganizations();

    // Zero orgs: nothing auto-selects, but the list HAS resolved.
    expect(useOrgStore.getState().organizationsLoaded).toBe(true);
    expect(useOrgStore.getState().currentOrgId).toBeNull();
    expect(useOrgStore.getState().allOrgs).toBe(false);
  });

  it('vanished cached org with nothing to auto-select resets to the unresolved shape (not All-orgs)', async () => {
    // A concrete org was selected, but the refetched list no longer contains it
    // and is otherwise empty — must clear WITHOUT flipping allOrgs, or the
    // persisted null would read as an explicit All-orgs choice.
    useOrgStore.setState({ currentPartnerId: 'partner-1', currentOrgId: 'org-gone', allOrgs: false });
    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ data: [] }));

    await useOrgStore.getState().fetchOrganizations();

    expect(useOrgStore.getState().currentOrgId).toBeNull();
    expect(useOrgStore.getState().allOrgs).toBe(false);
  });

  it('selectAllOrgs / selectOrganization / resetSelection are explicit about intent', () => {
    useOrgStore.getState().selectAllOrgs();
    expect(useOrgStore.getState().allOrgs).toBe(true);
    expect(useOrgStore.getState().currentOrgId).toBeNull();

    fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ data: [] }));
    useOrgStore.getState().selectOrganization('org-3');
    expect(useOrgStore.getState().currentOrgId).toBe('org-3');
    expect(useOrgStore.getState().allOrgs).toBe(false);
    expect(useOrgStore.getState().lastOrgId).toBe('org-3');

    useOrgStore.getState().resetSelection();
    expect(useOrgStore.getState().currentOrgId).toBeNull();
    expect(useOrgStore.getState().allOrgs).toBe(false);
  });

  it('rehydrate merge normalizes a contradictory persisted {currentOrgId + allOrgs:true}', () => {
    // Simulate stale/tampered localStorage from an older schema.
    localStorage.setItem(
      'breeze-org',
      JSON.stringify({ state: { currentOrgId: 'org-1', allOrgs: true, currentPartnerId: 'partner-1', lastOrgId: 'org-1' }, version: 0 })
    );
    useOrgStore.persist.rehydrate();

    // Concrete selection wins; the contradictory allOrgs is dropped.
    expect(useOrgStore.getState().currentOrgId).toBe('org-1');
    expect(useOrgStore.getState().allOrgs).toBe(false);
  });

  describe('serviceManagementMode (#5075 W04)', () => {
    it('defaults to native', () => {
      expect(useOrgStore.getState().serviceManagementMode).toBe('native');
    });

    it('setServiceManagementMode updates it', () => {
      useOrgStore.getState().setServiceManagementMode('off');
      expect(useOrgStore.getState().serviceManagementMode).toBe('off');
    });

    it('clearOrgContext resets it to native (no cross-session/cross-partner leak)', () => {
      useOrgStore.getState().setServiceManagementMode('off');
      useOrgStore.getState().clearOrgContext();
      expect(useOrgStore.getState().serviceManagementMode).toBe('native');
    });

    it('rehydrate merge sanitises a bogus persisted mode to native (fail open, never crash-loop on unknown data)', () => {
      localStorage.setItem(
        'breeze-org',
        JSON.stringify({
          state: { currentOrgId: null, allOrgs: false, serviceManagementMode: 'bogus-mode' as ServiceManagementMode },
          version: 0
        })
      );
      useOrgStore.persist.rehydrate();
      expect(useOrgStore.getState().serviceManagementMode).toBe('native');
    });

    it('rehydrate merge lets a VALID persisted mode survive (a merge that always forces native must not pass this)', () => {
      localStorage.setItem(
        'breeze-org',
        JSON.stringify({
          state: { currentOrgId: null, allOrgs: false, serviceManagementMode: 'off' },
          version: 0
        })
      );
      useOrgStore.persist.rehydrate();
      expect(useOrgStore.getState().serviceManagementMode).toBe('off');
    });
  });

  describe('recentOrgIds (UI flow W02)', () => {
    it('recordRecentOrg keeps newest first, de-duplicates and caps at MAX_RECENT_ORGS', () => {
      expect(MAX_RECENT_ORGS).toBe(3);
      const { recordRecentOrg } = useOrgStore.getState();
      for (const id of ['a', 'b', 'c', 'd']) recordRecentOrg(id);
      expect(useOrgStore.getState().recentOrgIds).toEqual(['d', 'c', 'b']);
      recordRecentOrg('c');
      expect(useOrgStore.getState().recentOrgIds).toEqual(['c', 'd', 'b']);
    });

    it('recentOrgIds persist under breeze-org', () => {
      useOrgStore.getState().recordRecentOrg('a');
      expect(JSON.parse(localStorage.getItem('breeze-org')!).state.recentOrgIds).toEqual(['a']);
    });

    it('rehydrate merge sanitises a tampered recentOrgIds', () => {
      localStorage.setItem('breeze-org', JSON.stringify({ state: { recentOrgIds: 'nope' }, version: 0 }));
      useOrgStore.persist.rehydrate();
      expect(useOrgStore.getState().recentOrgIds).toEqual([]);

      localStorage.setItem(
        'breeze-org',
        JSON.stringify({ state: { recentOrgIds: ['a', 7, 'b', 'c', 'd'] }, version: 0 })
      );
      useOrgStore.persist.rehydrate();
      expect(useOrgStore.getState().recentOrgIds).toEqual(['a', 'b', 'c']);

      // Duplicates and empty ids would render duplicate keys / blank rows.
      localStorage.setItem(
        'breeze-org',
        JSON.stringify({ state: { recentOrgIds: ['a', 'a', '', 'b'] }, version: 0 })
      );
      useOrgStore.persist.rehydrate();
      expect(useOrgStore.getState().recentOrgIds).toEqual(['a', 'b']);
    });

    it('clearOrgContext and setPartner reset recentOrgIds', () => {
      useOrgStore.getState().recordRecentOrg('a');
      useOrgStore.getState().clearOrgContext();
      expect(useOrgStore.getState().recentOrgIds).toEqual([]);

      fetchWithAuthMock.mockResolvedValue(makeResponse({ data: [] }));
      useOrgStore.getState().recordRecentOrg('a');
      useOrgStore.getState().setPartner('partner-2');
      expect(useOrgStore.getState().recentOrgIds).toEqual([]);
    });
  });
});

describe('lists that cannot be read, in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it.each([
    ['fetchPartners', 'Die Partner konnten nicht geladen werden'],
    ['fetchOrganizations', 'Die Organisationen konnten nicht geladen werden'],
    ['fetchSites', 'Die Standorte konnten nicht geladen werden'],
  ] as const)('%s says so in that language', async (action, text) => {
    const { fetchWithAuth } = await import('./auth');
    vi.mocked(fetchWithAuth).mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as Response);
    useOrgStore.setState({ currentPartnerId: 'p1', currentOrgId: 'o1' });
    await useOrgStore.getState()[action]();
    expect(useOrgStore.getState().error).toBe(text);
  });
});

describe('GET /orgs/sites asks for sites:read', () => {
  afterEach(() => { person.permissions = undefined; });

  it.each([
    [[{ resource: 'devices', action: 'read' }], 0],
    [[{ resource: 'sites', action: 'read' }], 1],
    [[{ resource: '*', action: '*' }], 1],
    [undefined, 1],
  ])('with %j it is asked %i times', async (permissions, times) => {
    person.permissions = permissions;
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue(makeResponse({ data: [] }));
    useOrgStore.setState({ currentOrgId: 'org-1', sites: [], error: null });
    await useOrgStore.getState().fetchSites();
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(times);
    // The pages read the same as after a refusal.
    expect(useOrgStore.getState()).toMatchObject({ sites: [], isLoading: false, error: times === 0 ? 'Failed to fetch sites' : null });
  });
});
