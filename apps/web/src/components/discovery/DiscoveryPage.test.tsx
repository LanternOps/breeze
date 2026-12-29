import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSyncExternalStore } from 'react';

import DiscoveryPage from './DiscoveryPage';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '../../lib/navigation';
import { showToast } from '../shared/Toast';
import HashLink from '../shared/HashLink';
import { giveTabsRoom } from '../../testUtils/tabWidths';
import { applyOrgSwitch } from '../../lib/orgSwitch';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn()
}));

const orgStoreState: {
  currentOrgId: string | null;
  sites: unknown[];
  organizations: unknown[];
  organizationsLoaded: boolean;
  error: string | null;
  allOrgs: boolean;
  fetchSites: () => void;
} = {
  currentOrgId: 'org-1',
  sites: [],
  organizations: [],
  organizationsLoaded: true,
  error: null,
  allOrgs: false,
  fetchSites: vi.fn()
};

// Subscribable, so a switch made during a test re-renders the page.
let orgStoreVersion = 0;
const orgStoreListeners = new Set<() => void>();
function setOrgStore(partial: Partial<typeof orgStoreState>) {
  Object.assign(orgStoreState, partial);
  orgStoreVersion += 1;
  orgStoreListeners.forEach((listener) => listener());
}

// Selector-aware: OrgRequiredState reads useOrgStore((s) => s.organizations).
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) => {
    useSyncExternalStore(
      (listener) => { orgStoreListeners.add(listener); return () => orgStoreListeners.delete(listener); },
      () => orgStoreVersion
    );
    return selector ? selector(orgStoreState) : orgStoreState;
  }
}));

// The real ritual navigates; here it only moves the selection, as its first step does.
vi.mock('../../lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/orgSwitch')>()),
  applyOrgSwitch: vi.fn(async (orgId: string | null) => {
    setOrgStore({ currentOrgId: orgId, allOrgs: orgId === null });
  })
}));

// Counts renders of the organization prompt, which must never come before a site resolves.
const { orgRequiredRenders } = vi.hoisted(() => ({ orgRequiredRenders: { count: 0 } }));
vi.mock('../shared/OrgRequiredState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/OrgRequiredState')>();
  return {
    ...actual,
    OrgRequiredState: (props: Parameters<typeof actual.OrgRequiredState>[0]) => {
      orgRequiredRenders.count += 1;
      return actual.OrgRequiredState(props);
    }
  };
});

vi.mock('../../lib/navigation', () => ({
  navigateTo: vi.fn(async () => 'soft')
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn()
}));

// The real form is pinned by DiscoveryProfileForm.test.tsx; here it is a stub
// that hands the page whatever values the test sets, plus a hook to drive the
// count loader the page passes it in edit mode.
const { mockFormValues } = vi.hoisted(() => ({
  mockFormValues: { current: null as Record<string, unknown> | null, loadedAgents: null as unknown }
}));
vi.mock('./DiscoveryProfileForm', () => ({
  defaultAlertSettings: {
    enabled: false,
    severity: 'warning',
    channels: []
  },
  default: ({ onSubmit, loadMovableAssetCount, loadSiteAgents }: {
    onSubmit: (values: unknown) => void;
    loadMovableAssetCount?: () => Promise<number>;
    loadSiteAgents?: (siteId: string) => Promise<unknown>;
  }) => (
    <div>
      <button type="button" data-testid="mock-form-submit" onClick={() => onSubmit(mockFormValues.current)}>submit</button>
      {loadSiteAgents && (
        <button
          type="button"
          data-testid="mock-form-load-agents"
          onClick={() => void loadSiteAgents('site-1').then((agents) => { mockFormValues.loadedAgents = agents; })}
        >agents</button>
      )}
      {loadMovableAssetCount && (
        <button type="button" data-testid="mock-form-load-count" onClick={() => void loadMovableAssetCount()}>count</button>
      )}
    </div>
  )
}));

vi.mock('./DiscoveryJobList', () => ({
  default: () => <div data-testid="jobs-filter">{window.location.hash}</div>
}));

vi.mock('./DiscoveredAssetList', () => ({
  default: ({ siteId }: { siteId?: string }) => <div>{siteId ? `Assets tab site:${siteId}` : 'Assets tab'}</div>
}));

vi.mock('./AssetDetailModal', () => ({
  default: () => null
}));

vi.mock('./NetworkTopologyMap', () => ({
  default: () => null
}));

// The topology tab mounts the site explorer entry, which owns the legacy map.
vi.mock('../topology/TopologyEntry', () => ({
  default: () => <div>Topology tab</div>
}));

vi.mock('./NetworkChangesPanel', () => ({
  default: ({ siteId, readsHeld, onSiteChange }: { siteId?: string; readsHeld?: boolean; onSiteChange?: (id: string | null) => void }) => (
    <div>
      {siteId ? `Changes tab site:${siteId}` : 'Changes tab'}
      {readsHeld ? ' (held)' : ''}
      <button type="button" data-testid="mock-changes-site" onClick={() => onSiteChange?.(SITE_2)}>pick site 2</button>
    </div>
  )
}));

vi.mock('./NetworkBaselinesPanel', () => ({
  default: ({ currentSiteId }: { currentSiteId?: string | null }) => (
    <div>
      Baselines tab
      <span data-testid="baselines-site">{currentSiteId ?? 'none'}</span>
      <HashLink hash="changes&changes.baseline=baseline-1">View changes for baseline</HashLink>
    </div>
  )
}));

// The discovery profiles render through ResponsiveTable, which puts both a
// desktop <table> and a mobile card list in the DOM at once (the sm: breakpoint
// is CSS-only, invisible to jsdom). Scope row text/label queries to the desktop
// surface so duplicated content doesn't produce multiple-match errors.
const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const applyOrgSwitchMock = vi.mocked(applyOrgSwitch);
const showToastMock = vi.mocked(showToast);
const navigateToMock = vi.mocked(navigateTo);

const profilesPayload = {
  data: [{
    id: 'profile-1',
    name: 'HQ sweep',
    siteId: 'site-1',
    subnets: ['10.0.0.0/24'],
    methods: ['icmp'],
    schedule: { type: 'manual' },
    lastRunAt: null
  }]
};

function makeJsonResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  } as unknown as Response;
}

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SITE_2 = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const ORGS = [
  { id: 'org-1', name: 'Org One', partnerId: 'p-1', status: 'active', createdAt: '2026-01-01T00:00:00Z' },
  { id: 'org-2', name: 'Org Two', partnerId: 'p-1', status: 'active', createdAt: '2026-01-01T00:00:00Z' }
];

const editFormValues = {
  name: 'HQ sweep',
  siteId: 'site-1',
  subnets: ['10.0.0.0/24'],
  methods: ['ping'],
  schedule: { cadence: 'daily', time: '02:00', timezone: 'UTC' },
  snmp: {
    version: 'v2c', community: 'public', port: 161, timeout: 2000, retries: 1,
    username: '', authProtocol: 'sha', authPassphrase: '', privacyProtocol: 'aes', privacyPassphrase: ''
  },
  alertSettings: { enabled: false, alertOnNew: true, alertOnDisappeared: true, alertOnChanged: true, changeRetentionDays: 90 }
};

giveTabsRoom();

describe('DiscoveryPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    orgRequiredRenders.count = 0;
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.sites = [];
    orgStoreState.organizations = [];
    orgStoreState.organizationsLoaded = true;
    orgStoreState.error = null;
    orgStoreState.allOrgs = false;
    mockFormValues.current = null;
    mockFormValues.loadedAgents = null;
    window.history.pushState({}, '', '/discovery#profiles');
  });

  describe('profile site move (edit)', () => {
    const openEditor = async (stored: Record<string, unknown> = {}) => {
      orgStoreState.sites = [{ id: 'site-1', name: 'HQ' }, { id: 'site-2', name: 'Branch' }];
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ ...profilesPayload.data[0], ...stored }));
      render(<DiscoveryPage />);
      await screen.findAllByText('HQ sweep');
      fireEvent.click(desktop().getByTitle('Edit profile'));
      await screen.findByTestId('mock-form-submit');
    };

    it('says that access to the profiles is missing when they are refused, without a retry', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => makeJsonResponse({ error: 'Forbidden' }, false, 403));
    render(<DiscoveryPage />);
    expect(await screen.findByTestId('discovery-profiles-denied')).toHaveTextContent('Access denied');
    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
  });

  it('sends siteId and moveDiscoveredAssets on PATCH and toasts what moved', async () => {
      await openEditor();
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({
        ...profilesPayload.data[0],
        siteId: 'site-2',
        assetMove: { candidates: 12, moved: 12, unlinkedDevices: 1, monitorsReattached: 0, topologyPoliciesDisabled: 2 }
      }));
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
      mockFormValues.current = { ...editFormValues, siteId: 'site-2', moveDiscoveredAssets: true };

      fireEvent.click(screen.getByTestId('mock-form-submit'));

      await waitFor(() => {
        expect(fetchWithAuthMock).toHaveBeenCalledWith('/discovery/profiles/profile-1', expect.objectContaining({ method: 'PATCH' }));
      });
      const patchCall = fetchWithAuthMock.mock.calls.find(([url, init]) => url === '/discovery/profiles/profile-1' && init?.method === 'PATCH');
      expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({ siteId: 'site-2', moveDiscoveredAssets: true });

      await waitFor(() => {
        expect(showToastMock).toHaveBeenCalledWith({
          message: 'Profile moved to Branch. 12 network assets moved; 1 agent link removed; 2 topology policies disabled.',
          type: 'success'
        });
      });
    });

    it('toasts a plain update when the site did not change and omits zero clauses', async () => {
      await openEditor();
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ ...profilesPayload.data[0], name: 'HQ sweep v2' }));
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
      mockFormValues.current = { ...editFormValues, name: 'HQ sweep v2', moveDiscoveredAssets: false };

      fireEvent.click(screen.getByTestId('mock-form-submit'));

      await waitFor(() => {
        expect(showToastMock).toHaveBeenCalledWith({ message: 'Discovery profile "HQ sweep v2" updated', type: 'success' });
      });
      const patchCall = fetchWithAuthMock.mock.calls.find(([url, init]) => url === '/discovery/profiles/profile-1' && init?.method === 'PATCH');
      const body = JSON.parse(String(patchCall?.[1]?.body));
      expect(body).toMatchObject({ name: 'HQ sweep v2' });
      expect(body).not.toHaveProperty('siteId');
      expect(body).not.toHaveProperty('moveDiscoveredAssets');
    });

    it('#7969: a new profile POST carries the chosen scan agent', async () => {
      orgStoreState.sites = [{ id: 'site-1', name: 'HQ' }];
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
      render(<DiscoveryPage />);
      await screen.findAllByText('HQ sweep');
      fireEvent.click(screen.getAllByRole('button', { name: /New Profile/ })[0]!);
      await screen.findByTestId('mock-form-submit');
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ ...profilesPayload.data[0], id: 'profile-new' }));
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
      mockFormValues.current = { ...editFormValues, pinnedDeviceId: 'dev-1' };

      fireEvent.click(screen.getByTestId('mock-form-submit'));

      await waitFor(() => {
        expect(fetchWithAuthMock).toHaveBeenCalledWith('/discovery/profiles', expect.objectContaining({ method: 'POST' }));
      });
      const postCall = fetchWithAuthMock.mock.calls.find(([url, init]) => url === '/discovery/profiles' && init?.method === 'POST');
      expect(JSON.parse(String(postCall?.[1]?.body))).toMatchObject({ pinnedDeviceId: 'dev-1', siteId: 'site-1' });
    });

    it('#7969: sends the chosen scan agent, and null for Automatic', async () => {
      await openEditor();
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload.data[0]));
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
      mockFormValues.current = { ...editFormValues, pinnedDeviceId: 'dev-1', moveDiscoveredAssets: false };
      fireEvent.click(screen.getByTestId('mock-form-submit'));
      await waitFor(() => {
        expect(fetchWithAuthMock).toHaveBeenCalledWith('/discovery/profiles/profile-1', expect.objectContaining({ method: 'PATCH' }));
      });
      const patchCall = fetchWithAuthMock.mock.calls.find(([url, init]) => url === '/discovery/profiles/profile-1' && init?.method === 'PATCH');
      expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({ pinnedDeviceId: 'dev-1' });
    });

    it('#7969: Automatic (empty pin) is sent as null so the API clears the pin', async () => {
      await openEditor({ pinnedDeviceId: 'dev-1' });
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload.data[0]));
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
      mockFormValues.current = { ...editFormValues, pinnedDeviceId: '', moveDiscoveredAssets: false };
      fireEvent.click(screen.getByTestId('mock-form-submit'));
      await waitFor(() => {
        expect(fetchWithAuthMock).toHaveBeenCalledWith('/discovery/profiles/profile-1', expect.objectContaining({ method: 'PATCH' }));
      });
      const patchCall = fetchWithAuthMock.mock.calls.find(([url, init]) => url === '/discovery/profiles/profile-1' && init?.method === 'PATCH');
      expect(JSON.parse(String(patchCall?.[1]?.body)).pinnedDeviceId).toBeNull();
    });

    it('#7969: loads the site\'s devices for the scan-agent picker, scoped to the current org', async () => {
      await openEditor();
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [
        { id: 'dev-2', hostname: 'zulu', status: 'offline' },
        { id: 'dev-1', hostname: 'alpha', displayName: 'Alpha desk', status: 'online' },
      ] }));

      fireEvent.click(screen.getByTestId('mock-form-load-agents'));

      await waitFor(() => expect(mockFormValues.loadedAgents).not.toBeNull());
      const url = String(fetchWithAuthMock.mock.calls.at(-1)?.[0]);
      expect(url).toMatch(/^\/devices\?/);
      const params = new URLSearchParams(url.split('?')[1]);
      expect(params.get('siteId')).toBe('site-1');
      expect(params.get('orgId')).toBe('org-1');
      expect(mockFormValues.loadedAgents).toEqual([
        { id: 'dev-1', name: 'Alpha desk', online: true },
        { id: 'dev-2', name: 'zulu', online: false },
      ]);
    });

    it('loads the movable-asset count from the profile endpoint', async () => {
      await openEditor();
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ count: 7, siteId: 'site-1' }));

      fireEvent.click(screen.getByTestId('mock-form-load-count'));

      await waitFor(() => {
        expect(fetchWithAuthMock).toHaveBeenCalledWith('/discovery/profiles/profile-1/movable-assets');
      });
    });
  });

  it('only the topology tab carries the topology_map Beta tag', async () => {
    render(<DiscoveryPage />);
    const tag = await screen.findByTestId('maturity-badge-topology_map');
    const topology = screen.getByRole('tab', { name: /^Topology.*Beta/ });
    expect(topology).toContainElement(tag);
    const others = screen.getAllByRole('tab').filter((el) => el !== topology);
    expect(others).toHaveLength(5);
    for (const tab of others) expect(tab.querySelector('[data-testid^="maturity-badge-"]')).toBeNull();
  });

  it('derives the initial tab from window.location.hash', async () => {
    window.history.pushState({}, '', '/discovery#topology');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    render(<DiscoveryPage />);

    expect(await screen.findByText('Topology tab')).toBeInTheDocument();
  });

  it('defaults to the Assets tab when there is no hash', async () => {
    window.history.pushState({}, '', '/discovery');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    render(<DiscoveryPage />);

    expect(await screen.findByText('Assets tab')).toBeInTheDocument();
  });

  it('updates the hash when a tab is clicked', async () => {
    window.history.pushState({}, '', '/discovery');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    render(<DiscoveryPage />);
    await screen.findByText('Assets tab');

    fireEvent.click(screen.getByRole('tab', { name: /^Topology/ }));

    expect(window.location.hash).toBe('#topology');
    expect(await screen.findByText('Topology tab')).toBeInTheDocument();
  });

  it('renders the Baselines tab and wires it up via the hash (#5433)', async () => {
    window.history.pushState({}, '', '/discovery#baselines');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    render(<DiscoveryPage />);

    expect(await screen.findByText('Baselines tab')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Baselines' })).toBeInTheDocument();
  });

  it('hands off "view changes" from a baseline to the Changes tab (#5433)', async () => {
    window.history.pushState({}, '', '/discovery#baselines');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    render(<DiscoveryPage />);
    await screen.findByText('Baselines tab');

    fireEvent.click(screen.getByRole('link', { name: 'View changes for baseline' }));

    expect(window.location.hash).toBe('#changes&changes.baseline=baseline-1');
    expect(await screen.findByText('Changes tab')).toBeInTheDocument();
  });

  it('deletes a profile through a confirm dialog and toasts the outcome', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ success: true }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [] }));

    render(<DiscoveryPage />);
    await screen.findAllByText('HQ sweep');

    fireEvent.click(desktop().getByTitle('Delete profile'));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchWithAuthMock).not.toHaveBeenCalledWith('/discovery/profiles/profile-1', expect.objectContaining({ method: 'DELETE' }));

    fireEvent.click(await screen.findByTestId('discovery-profile-delete-confirm'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/discovery/profiles/profile-1', { method: 'DELETE' });
    });
    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith({ message: 'Discovery profile "HQ sweep" deleted', type: 'success' });
    });
    confirmSpy.mockRestore();
  });

  it('toasts and shows a per-profile loading state while queuing a scan', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));

    let resolveScan: (response: Response) => void = () => {};
    fetchWithAuthMock.mockImplementationOnce(
      () => new Promise<Response>(resolve => {
        resolveScan = resolve;
      })
    );

    render(<DiscoveryPage />);

    await screen.findAllByText('HQ sweep');

    fireEvent.click(desktop().getByLabelText('Run HQ sweep'));

    expect(desktop().getByLabelText('Running HQ sweep')).toBeDisabled();
    expect(fetchWithAuthMock).toHaveBeenLastCalledWith('/discovery/scan', {
      method: 'POST',
      body: JSON.stringify({ profileId: 'profile-1' })
    });

    resolveScan(makeJsonResponse({ success: true }));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith({
        message: 'Discovery scan queued for "HQ sweep"',
        type: 'success'
      });
    });
    expect(await screen.findByTestId('jobs-filter')).toHaveTextContent('#jobs&jobs.profile=profile-1');
  });

  it('surfaces an error toast and inline message, clears the spinner, and stays on the profiles tab when the scan fails', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ error: 'Scan queue is full' }, false, 500)
    );

    render(<DiscoveryPage />);
    await screen.findAllByText('HQ sweep');

    fireEvent.click(desktop().getByLabelText('Run HQ sweep'));

    // Error toast fired (runAction surfaces non-401 ActionErrors).
    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith({
        message: 'Scan queue is full',
        type: 'error'
      });
    });

    // Inline banner also rendered for the persistent failure signal.
    expect(await screen.findByText('Scan queue is full')).toBeInTheDocument();

    // Spinner cleared (finally ran) — button is back to its idle, enabled state.
    await waitFor(() => expect(desktop().getByLabelText('Run HQ sweep')).not.toBeDisabled());

    // A failed queue must NOT navigate the user to an empty jobs view.
    expect(screen.queryByTestId('jobs-filter')).not.toBeInTheDocument();
  });

  it('treats an HTTP-200 {success:false} body as a failure', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ success: false, error: 'Agent offline' })
    );

    render(<DiscoveryPage />);
    await screen.findAllByText('HQ sweep');

    fireEvent.click(desktop().getByLabelText('Run HQ sweep'));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith({
        message: 'Agent offline',
        type: 'error'
      });
    });
    expect(screen.queryByTestId('jobs-filter')).not.toBeInTheDocument();
    await waitFor(() => expect(desktop().getByLabelText('Run HQ sweep')).not.toBeDisabled());
  });

  it('redirects to login on 401 without showing an inline error or switching tabs', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(profilesPayload));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ error: 'Unauthorized' }, false, 401)
    );

    render(<DiscoveryPage />);
    await screen.findAllByText('HQ sweep');

    fireEvent.click(desktop().getByLabelText('Run HQ sweep'));

    await waitFor(() => {
      expect(navigateToMock).toHaveBeenCalledWith('/login', { replace: true });
    });

    // 401 is handled by the redirect: no error toast, no inline banner, no tab switch.
    expect(showToastMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' })
    );
    expect(screen.queryByText('Unauthorized')).not.toBeInTheDocument();
    expect(screen.queryByTestId('jobs-filter')).not.toBeInTheDocument();

    // Spinner still cleared on the early-return path (finally ran).
    await waitFor(() => expect(desktop().getByLabelText('Run HQ sweep')).not.toBeDisabled());
  });

  describe('All-Orgs mode (explicit allOrgs scope, currentOrgId === null)', () => {
    beforeEach(() => {
      // Explicit All-Orgs scope: allOrgs flag set, not a transient hydration null.
      orgStoreState.currentOrgId = null;
      orgStoreState.allOrgs = true;
    });

    it('renders the select-an-organization prompt and does not fire org-scoped requests', async () => {
      window.history.pushState({}, '', '/discovery#assets');
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

      render(<DiscoveryPage />);

      // Prompt is shown instead of an error state.
      expect(
        await screen.findByTestId('org-required-state')
      ).toBeInTheDocument();

      // No tab content is rendered (none of the org-scoped tabs mount).
      expect(screen.queryByText('Assets tab')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Topology (Beta)' })).not.toBeInTheDocument();

      // Crucially, the page never fires the org-scoped request that would 400.
      expect(fetchWithAuthMock).not.toHaveBeenCalledWith('/discovery/profiles');
    });

    it('does not fire the org-scoped asset-detail fetch for an ?asset= deep link', async () => {
      // The `?asset=<id>` deep link sets topologyAssetId, which would otherwise
      // fetch the org-scoped /discovery/assets/<id> endpoint and 400 in All-Orgs
      // mode. The guard must suppress it.
      window.history.pushState({}, '', '/discovery?asset=asset-9#assets');
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

      render(<DiscoveryPage />);

      await screen.findByTestId('org-required-state');
      expect(fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/discovery/assets'))).toEqual([]);
    });

    it('hides the New Profile action while in All-Orgs mode', async () => {
      window.history.pushState({}, '', '/discovery#profiles');
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

      render(<DiscoveryPage />);

      await screen.findByTestId('org-required-state');
      expect(screen.queryByRole('button', { name: /New Profile/ })).not.toBeInTheDocument();
    });

    it('restores normal behavior and fetches profiles when a single org is selected', async () => {
      window.history.pushState({}, '', '/discovery#profiles');
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse(profilesPayload));

      const { rerender } = render(<DiscoveryPage />);

      // Starts on the prompt, no profiles request.
      await screen.findByTestId('org-required-state');
      expect(fetchWithAuthMock).not.toHaveBeenCalledWith('/discovery/profiles');

      // User picks a concrete org via the switcher -> store updates, re-render.
      orgStoreState.currentOrgId = 'org-1';
      orgStoreState.allOrgs = false;
      rerender(<DiscoveryPage />);

      // Prompt is gone, the profiles tab mounts, and the org-scoped fetch fires.
      // 'HQ sweep' renders in BOTH the desktop table and the mobile cards
      // (ResponsiveTable, #1760), so wait for the async render then scope the
      // assertion to the desktop table — matches the sibling tests in this file
      // which use findAllByText + desktop(). A bare findByText sees 2 matches.
      await screen.findAllByText('HQ sweep');
      expect(desktop().getByText('HQ sweep')).toBeInTheDocument();
      expect(
        screen.queryByTestId('org-required-state')
      ).not.toBeInTheDocument();
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/discovery/profiles');
    });
  });

  it('renders neither the prompt nor the tab content on a transient pre-hydration null org', () => {
    // Before the persisted context rehydrates / the first org auto-selects,
    // currentOrgId is null and allOrgs is false. Single-org users must NOT see
    // the "select an organization" prompt in this window — and the tab content
    // must not mount either, since child components (assets list) would fire
    // org-less fetches that 400 before the context resolves.
    orgStoreState.currentOrgId = null;
    orgStoreState.allOrgs = false;
    orgStoreState.organizationsLoaded = false;
    window.history.pushState({}, '', '/discovery#assets');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    render(<DiscoveryPage />);

    expect(screen.queryByTestId('org-required-state')).not.toBeInTheDocument();
    expect(screen.queryByText('Assets tab')).not.toBeInTheDocument();
  });
});
import '@/lib/i18n';

describe('DiscoveryPage — a site in the hash (#14519)', () => {
  const siteBody = { id: SITE, name: 'North Office', orgId: 'org-1' };
  const calledUrls = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url));

  function routeFetch(site: Response | (() => Promise<Response>)) {
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.startsWith('/orgs/sites/')) return typeof site === 'function' ? site() : Promise.resolve(site);
      if (url.startsWith('/discovery/profiles')) return Promise.resolve(makeJsonResponse(profilesPayload));
      return Promise.resolve(makeJsonResponse({ data: [] }));
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    orgRequiredRenders.count = 0;
    orgStoreState.sites = [];
    orgStoreState.organizations = ORGS;
    orgStoreState.organizationsLoaded = true;
    orgStoreState.error = null;
    setOrgStore({ currentOrgId: 'org-1', allOrgs: false });
  });

  it('with All organizations and #topology/site/<id>, resolves and switches before the organization prompt renders', async () => {
    setOrgStore({ currentOrgId: null, allOrgs: true });
    window.history.pushState({}, '', `/discovery#topology/site/${SITE}`);
    let callsAtSwitch: string[] = [];
    applyOrgSwitchMock.mockImplementationOnce(async (orgId) => {
      callsAtSwitch = calledUrls();
      setOrgStore({ currentOrgId: orgId, allOrgs: false });
    });
    routeFetch(makeJsonResponse(siteBody));

    render(<DiscoveryPage />);
    expect(screen.queryByText('Topology tab')).not.toBeInTheDocument();

    expect(await screen.findByText('Topology tab')).toBeInTheDocument();
    expect(applyOrgSwitchMock).toHaveBeenCalledWith('org-1', 'Switched to Org One', `/discovery#topology/site/${SITE}`);
    expect(orgRequiredRenders.count).toBe(0);
    // Nothing org-scoped was read before the switch: only the site lookup.
    expect(callsAtSwitch).toEqual([`/orgs/sites/${SITE}`]);
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: North Office');
  });

  it('#assets/site/<id> selects assets and passes the site', async () => {
    window.history.pushState({}, '', `/discovery#assets/site/${SITE}`);
    routeFetch(makeJsonResponse(siteBody));

    render(<DiscoveryPage />);
    expect(await screen.findByText(`Assets tab site:${SITE}`)).toBeInTheDocument();
    expect(screen.queryByText('Assets tab')).not.toBeInTheDocument();
    expect(applyOrgSwitchMock).not.toHaveBeenCalled();
  });

  it('#changes/site/<id> selects changes and passes the site', async () => {
    window.history.pushState({}, '', `/discovery#changes/site/${SITE}`);
    routeFetch(makeJsonResponse(siteBody));

    render(<DiscoveryPage />);
    expect(await screen.findByText(`Changes tab site:${SITE}`)).toBeInTheDocument();
  });

  it('#baselines/site/<id> selects baselines and passes the site', async () => {
    window.history.pushState({}, '', `/discovery#baselines/site/${SITE}`);
    routeFetch(makeJsonResponse(siteBody));

    render(<DiscoveryPage />);
    await screen.findByText('Baselines tab');
    expect(screen.getByTestId('baselines-site')).toHaveTextContent(SITE);
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: North Office');
  });

  it('#baselines without a site passes none', async () => {
    window.history.pushState({}, '', '/discovery#baselines');
    routeFetch(makeJsonResponse(siteBody));

    render(<DiscoveryPage />);
    await screen.findByText('Baselines tab');
    expect(screen.getByTestId('baselines-site')).toHaveTextContent('none');
  });

  it('an unreadable site on baselines mounts no panel and keeps the key', async () => {
    window.history.pushState({}, '', `/discovery#baselines/site/${SITE}`);
    routeFetch(makeJsonResponse({ error: 'x' }, false, 403));

    render(<DiscoveryPage />);
    expect(await screen.findByTestId('site-scope-chip')).toHaveAttribute('data-status', 'forbidden');
    await act(async () => {});
    expect(screen.queryByText('Baselines tab')).not.toBeInTheDocument();
    expect(calledUrls()).toEqual([`/orgs/sites/${SITE}`]);
    expect(window.location.hash).toBe(`#baselines/site/${SITE}`);
  });

  it('the changes dropdown writes the site into the hash', async () => {
    window.history.pushState({}, '', `/discovery#changes/site/${SITE}`);
    routeFetch(makeJsonResponse(siteBody));

    render(<DiscoveryPage />);
    await screen.findByText(`Changes tab site:${SITE}`);
    fireEvent.click(screen.getByTestId('mock-changes-site'));
    expect(window.location.hash).toBe(`#changes/site/${SITE_2}`);
  });

  it('another site and no site keep the filters of the tab', async () => {
    window.history.pushState({}, '', `/discovery#changes/site/${SITE}&changes.type=rogue_device`);
    routeFetch(makeJsonResponse(siteBody));

    render(<DiscoveryPage />);
    await screen.findByText(`Changes tab site:${SITE}`);
    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    expect(navigateToMock).toHaveBeenCalledWith('/discovery#changes&changes.type=rogue_device');
    fireEvent.click(screen.getByTestId('mock-changes-site'));
    expect(window.location.hash).toBe(`#changes/site/${SITE_2}&changes.type=rogue_device`);
  });

  describe('an unreadable site renders the chip state and no list', () => {
    it.each([
      [403, 'forbidden', 'You do not have access to this site'],
      [404, 'notFound', 'This site was not found'],
      [500, 'error', 'Could not load this site'],
    ] as const)('HTTP %i → %s', async (status, state, text) => {
      setOrgStore({ currentOrgId: null, allOrgs: true });
      window.history.pushState({}, '', `/discovery#assets/site/${SITE}`);
      routeFetch(makeJsonResponse({ error: 'x' }, false, status));

      render(<DiscoveryPage />);
      const chip = await screen.findByTestId('site-scope-chip');
      await waitFor(() => expect(chip).toHaveAttribute('data-status', state));
      expect(chip).toHaveTextContent(text);
      expect(screen.queryByText(/Assets tab/)).not.toBeInTheDocument();
      expect(orgRequiredRenders.count).toBe(0);
      expect(calledUrls()).toEqual([`/orgs/sites/${SITE}`]);
      expect(applyOrgSwitchMock).not.toHaveBeenCalled();
      // The site key stays: the page never turns into the unfiltered list.
      expect(window.location.hash).toBe(`#assets/site/${SITE}`);
    });

    it('with an organization selected, a 403 still reads nothing and keeps the key', async () => {
      window.history.pushState({}, '', `/discovery#changes/site/${SITE}`);
      routeFetch(makeJsonResponse({ error: 'x' }, false, 403));

      render(<DiscoveryPage />);
      expect(await screen.findByTestId('site-scope-chip')).toHaveAttribute('data-status', 'forbidden');
      await act(async () => {});
      expect(calledUrls()).toEqual([`/orgs/sites/${SITE}`]);
      expect(screen.queryByText(/Changes tab/)).not.toBeInTheDocument();
      expect(window.location.hash).toBe(`#changes/site/${SITE}`);
    });

    it('a non-uuid site key → not found, with no request at all', async () => {
      window.history.pushState({}, '', '/discovery#changes/site/not-a-uuid');
      routeFetch(makeJsonResponse(siteBody));

      render(<DiscoveryPage />);
      expect(await screen.findByTestId('site-scope-chip')).toHaveAttribute('data-status', 'notFound');
      await act(async () => {});
      expect(screen.queryByText(/Changes tab/)).not.toBeInTheDocument();
      expect(fetchWithAuthMock).not.toHaveBeenCalled();
    });
  });

  it('a manual switch after arrival shows the mismatch and drops the rows', async () => {
    window.history.pushState({}, '', `/discovery#assets/site/${SITE}`);
    routeFetch(makeJsonResponse(siteBody));

    render(<DiscoveryPage />);
    await screen.findByText(`Assets tab site:${SITE}`);
    await act(async () => {});
    const before = calledUrls().length;
    act(() => setOrgStore({ currentOrgId: 'org-2' }));
    await act(async () => {});

    // Nothing is read under the organization that does not own the site.
    expect(calledUrls().slice(before)).toEqual([]);
    expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'mismatch');
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('North Office is not in Org Two');
    expect(screen.queryByText(/Assets tab/)).not.toBeInTheDocument();
  });

  it('removing the chip asks for the hash without the site', async () => {
    window.history.pushState({}, '', `/discovery#assets/site/${SITE}`);
    routeFetch(makeJsonResponse(siteBody));

    render(<DiscoveryPage />);
    await screen.findByText(`Assets tab site:${SITE}`);
    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    expect(navigateToMock).toHaveBeenCalledWith('/discovery#assets');
  });

  it('switching tab drops the site segment', async () => {
    window.history.pushState({}, '', `/discovery#assets/site/${SITE}`);
    routeFetch(makeJsonResponse(siteBody));

    render(<DiscoveryPage />);
    await screen.findByText(`Assets tab site:${SITE}`);
    fireEvent.click(screen.getByRole('tab', { name: 'Profiles' }));
    expect(window.location.hash).toBe('#profiles');
    await waitFor(() => expect(screen.queryByTestId('site-scope-chip')).not.toBeInTheDocument());
  });

  it('a site key wins over the switcher: no organization-scoped read before it resolves', async () => {
    setOrgStore({ currentOrgId: 'org-2' });
    window.history.pushState({}, '', `/discovery#assets/site/${SITE}`);
    let answer: (r: Response) => void = () => {};
    routeFetch(() => new Promise<Response>((resolve) => { answer = resolve; }));

    render(<DiscoveryPage />);
    await waitFor(() => expect(calledUrls()).toContain(`/orgs/sites/${SITE}`));
    await act(async () => {});
    expect(calledUrls()).toEqual([`/orgs/sites/${SITE}`]);
    expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'pending');
    // The list is not mounted while the site resolves: it would read the other organization's rows.
    expect(screen.queryByText(/Assets tab/)).not.toBeInTheDocument();

    await act(async () => answer(makeJsonResponse(siteBody)));
    expect(await screen.findByText(`Assets tab site:${SITE}`)).toBeInTheDocument();
    expect(applyOrgSwitchMock).toHaveBeenCalledWith('org-1', 'Switched to Org One', `/discovery#assets/site/${SITE}`);
  });

  it('an arriving site mounts no changes panel until it resolves', async () => {
    window.history.pushState({}, '', `/discovery#changes/site/${SITE}`);
    let answer: (r: Response) => void = () => {};
    routeFetch(() => new Promise<Response>((resolve) => { answer = resolve; }));

    render(<DiscoveryPage />);
    await waitFor(() => expect(calledUrls()).toEqual([`/orgs/sites/${SITE}`]));
    expect(screen.queryByText(/Changes tab/)).not.toBeInTheDocument();

    await act(async () => answer(makeJsonResponse(siteBody)));
    expect(await screen.findByText(`Changes tab site:${SITE}`)).toBeInTheDocument();
  });

  it('a site picked in the changes tab keeps the panel mounted, held, while it resolves', async () => {
    window.history.pushState({}, '', `/discovery#changes/site/${SITE}`);
    let answer2: (r: Response) => void = () => {};
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url === `/orgs/sites/${SITE}`) return Promise.resolve(makeJsonResponse(siteBody));
      if (url === `/orgs/sites/${SITE_2}`) return new Promise<Response>((resolve) => { answer2 = resolve; });
      return Promise.resolve(makeJsonResponse({ data: [] }));
    });

    render(<DiscoveryPage />);
    await screen.findByText(`Changes tab site:${SITE}`);
    fireEvent.click(screen.getByTestId('mock-changes-site'));

    expect(await screen.findByText(`Changes tab site:${SITE_2} (held)`)).toBeInTheDocument();
    await act(async () => answer2(makeJsonResponse({ id: SITE_2, name: 'South Office', orgId: 'org-1' })));
    expect(await screen.findByText(`Changes tab site:${SITE_2}`)).toBeInTheDocument();
    expect(screen.queryByText(/\(held\)/)).not.toBeInTheDocument();
  });
});
