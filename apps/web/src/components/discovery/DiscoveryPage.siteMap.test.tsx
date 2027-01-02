import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveryPage from './DiscoveryPage';
import { fetchWithAuth } from '../../stores/auth';
import { topologyApi } from '../topology/topologyApi';
import { clearTopologyPrefetch } from '../topology/topologyPrefetch';
import { topologySettingsFixture } from '../topology/topologyFixtures';

// #14564: the network map opened under a site chip, with the site's topology
// explorer off. The page, the entry and the fallback map are real; only the
// network, the stores and the canvas library are stubbed.

const SITE_A = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SITE_B = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const orgStoreState = {
  currentOrgId: 'org-1' as string | null,
  sites: [
    { id: SITE_A, name: 'North Office' },
    { id: SITE_B, name: 'South Office' }
  ],
  organizations: [{ id: 'org-1', name: 'Org One', partnerId: 'p-1', status: 'active', createdAt: '2026-01-01T00:00:00Z' }],
  organizationsLoaded: true,
  error: null as string | null,
  allOrgs: false,
  fetchSites: vi.fn(),
  selectOrganization: vi.fn()
};
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) => (selector ? selector(orgStoreState) : orgStoreState)
}));

vi.mock('../topology/topologyApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../topology/topologyApi')>();
  return {
    ...actual,
    topologyApi: { ...actual.topologyApi, settings: vi.fn(), graph: vi.fn(() => new Promise(() => {})), siteOwner: vi.fn() }
  };
});
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved' as const, claims: { scope: 'organization', orgId: 'org-1', partnerId: null } }),
  getJwtClaims: () => ({ scope: 'organization', orgId: 'org-1', partnerId: null })
}));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string) => resource === 'topology' })
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft') }));
vi.mock('./DiscoveryAssetsTab', () => ({ default: () => null }));
vi.mock('./AssetDetailModal', () => ({ default: () => null }));

const { cytoscapeFactory } = vi.hoisted(() => {
  const instance = {
    on: vi.fn(),
    nodes: vi.fn(() => ({ length: 0, positions: vi.fn(), filter: vi.fn(() => ({ lock: vi.fn(), unlock: vi.fn(), layout: vi.fn(() => ({ run: vi.fn() })) })) })),
    layout: vi.fn(() => ({ run: vi.fn() })),
    destroy: vi.fn(),
    add: vi.fn(),
    container: vi.fn(() => null),
    batch: vi.fn((fn: () => void) => fn()),
    getElementById: vi.fn(() => ({ empty: () => true, addClass: vi.fn(), closedNeighborhood: () => ({}), connectedNodes: () => ({}), union: () => ({}) })),
    elements: vi.fn(() => ({ remove: vi.fn(), nonempty: () => true, removeClass: vi.fn(), not: vi.fn(() => ({ addClass: vi.fn() })) })),
    fit: vi.fn(),
    resize: vi.fn(),
    zoom: vi.fn(() => 1),
    pan: vi.fn(() => ({ x: 0, y: 0 })),
    userPanningEnabled: vi.fn(),
    userZoomingEnabled: vi.fn(),
    autoungrabify: vi.fn(),
    style: vi.fn()
  };
  const factory = vi.fn(() => instance) as ReturnType<typeof vi.fn> & { use: ReturnType<typeof vi.fn> };
  factory.use = vi.fn();
  return { cytoscapeFactory: factory };
});
vi.mock('cytoscape', () => ({ default: cytoscapeFactory }));
vi.mock('cytoscape-fcose', () => ({ default: vi.fn() }));
// The arrangement needs the real library: topologyArrange.test.ts runs it.
vi.mock('./topologyArrange', () => ({ arrangeUnplaced: vi.fn() }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function json(body: unknown, status = 200): Response {
  return { ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(body) } as unknown as Response;
}

// The organization-wide payload GET /discovery/topology returns: two sites.
const topology = {
  subnets: ['10.0.1.0/24', '10.0.2.0/24'],
  layout: [],
  edges: [
    { id: 'e-a', source: 'a-gw', target: 'a-switch', method: 'lldp' },
    { id: 'e-b', source: 'b-gw', target: 'b-switch', method: 'lldp' }
  ],
  nodes: [
    { id: 'a-gw', label: 'north-gateway', type: 'router', status: 'online', ipAddress: '10.0.1.1', siteId: SITE_A },
    { id: 'a-switch', label: 'north-switch', type: 'switch', status: 'online', ipAddress: '10.0.1.2', siteId: SITE_A },
    { id: 'b-gw', label: 'south-gateway', type: 'router', status: 'online', ipAddress: '10.0.2.1', siteId: SITE_B },
    { id: 'b-switch', label: 'south-switch', type: 'switch', status: 'online', ipAddress: '10.0.2.2', siteId: SITE_B }
  ]
};

const sitePending: Record<string, ((r: Response) => void) | undefined> = {};

function routeFetch({ holdSite }: { holdSite?: string } = {}) {
  fetchWithAuthMock.mockImplementation((url: string) => {
    for (const site of [SITE_A, SITE_B]) {
      if (url === `/orgs/sites/${site}`) {
        if (site === holdSite) return new Promise<Response>((resolve) => { sitePending[site] = resolve; });
        return Promise.resolve(json({ id: site, name: site === SITE_A ? 'North Office' : 'South Office', orgId: 'org-1' }));
      }
    }
    if (url === '/discovery/topology') return Promise.resolve(json(topology));
    return Promise.resolve(json({ data: [] }));
  });
}

function explorerOff() {
  const settings = topologySettingsFixture();
  settings.flags.ui = false;
  settings.capabilities.ui = { available: false, reason: 'materialization_disabled' };
  return settings;
}

describe('DiscoveryPage network map with the topology explorer off (#14564)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(topologyApi.settings).mockResolvedValue(explorerOff());
    if (!window.ResizeObserver) {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
  });
  afterEach(() => clearTopologyPrefetch());

  it('under site A, the fallback map draws site A and no site B node', async () => {
    window.history.pushState({}, '', `/discovery#topology/site/${SITE_A}`);
    routeFetch();

    render(<DiscoveryPage />);

    expect(await screen.findByTestId('topology-device-row-a-gw')).toBeInTheDocument();
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('North Office');
    expect(screen.getByTestId('topology-device-row-a-switch')).toBeInTheDocument();
    expect(screen.queryByTestId('topology-device-row-b-gw')).not.toBeInTheDocument();
    expect(screen.queryByTestId('topology-device-row-b-switch')).not.toBeInTheDocument();
    expect(vi.mocked(topologyApi.settings).mock.calls[0]?.[0]).toBe(SITE_A);
  });

  it('a site picked while the map is shown reads nothing until it resolves, then draws only that site', async () => {
    window.history.pushState({}, '', `/discovery#topology/site/${SITE_A}`);
    routeFetch({ holdSite: SITE_B });

    render(<DiscoveryPage />);
    await screen.findByTestId('topology-device-row-a-gw');
    const topologyReads = () => fetchWithAuthMock.mock.calls.filter(([url]) => url === '/discovery/topology').length;
    const readsBefore = topologyReads();

    // The entry's own site select, as a user picks a site.
    await act(async () => { fireEvent.change(screen.getByTestId('topology-site'), { target: { value: SITE_B } }); });
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'pending'));
    // Let the entry's settings read for site B settle while the site lookup is still held.
    await act(async () => {});
    expect(screen.queryByTestId('topology-device-row-a-gw')).not.toBeInTheDocument();
    expect(screen.queryByTestId('topology-device-row-b-gw')).not.toBeInTheDocument();
    expect(topologyReads()).toBe(readsBefore);

    await act(async () => sitePending[SITE_B]?.(json({ id: SITE_B, name: 'South Office', orgId: 'org-1' })));
    expect(await screen.findByTestId('topology-device-row-b-gw')).toBeInTheDocument();
    expect(screen.queryByTestId('topology-device-row-a-gw')).not.toBeInTheDocument();
  });

  it('with no site in the hash and one site picked by default, the map still draws the organization', async () => {
    window.history.pushState({}, '', '/discovery#topology');
    routeFetch();
    const sites = orgStoreState.sites;
    orgStoreState.sites = [sites[0]!];
    try {
      render(<DiscoveryPage />);
      // One site: the entry picks it; with no site chip the map is the organization's, as before.
      expect(await screen.findByTestId('topology-device-row-a-gw')).toBeInTheDocument();
      expect(screen.getByTestId('topology-device-row-b-gw')).toBeInTheDocument();
      expect(screen.queryByTestId('site-scope-chip')).not.toBeInTheDocument();
    } finally {
      orgStoreState.sites = sites;
    }
  });
});
