import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../flows/api', () => ({ listFlows: vi.fn().mockResolvedValue({ flows: [], total: 0 }) }));

import { fetchWithAuth } from '../../../stores/auth';
import { listFlows } from '../../flows/api';
import { entriesToSelection } from './capabilityModel';
import { useAgentToolCatalog } from './useAgentToolCatalog';

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = 200): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const CATALOG = {
  capabilities: [{ id: 'services_startup', tone: 'standard' }],
  tools: [
    {
      name: 'manage_services',
      capability: 'services_startup',
      tier: 3,
      readOnly: false,
      operations: [{ key: 'manage_services:restart', action: 'restart', tier: 3, readOnly: false, policyDecidable: true, actEligible: true, actRequiresAuthorizedScripts: false }],
    },
  ],
  presets: { triage: ['manage_services:restart'], patch: [], helpdesk: [] },
};

const CEILING = { toolAllowlist: ['manage_services'], supervisedActionKeys: [], scriptIds: [] };

describe('useAgentToolCatalog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // #13208: the runtime starts a flow only when it is allowlisted AND Tier 1
  // (agentFlowTools.ts), so a Tier-1 flow must be tickable and a higher-tier one not offered.
  it('offers Tier-1 manual flows as selectable operations and leaves out flows an agent cannot start', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ data: CATALOG })));
    vi.mocked(listFlows).mockResolvedValueOnce({
      flows: [
        { slug: 'tier1', name: 'My flow (v2)', triggerType: 'manual', effectiveTier: 1 },
        { slug: 'tier2', triggerType: 'manual', effectiveTier: 2 },
        { slug: 'untiered', triggerType: 'manual', effectiveTier: null },
        { slug: 'scheduled', triggerType: 'schedule', effectiveTier: 1 },
      ],
      total: 4,
    } as unknown as Awaited<ReturnType<typeof listFlows>>);

    const { result } = renderHook(() => useAgentToolCatalog({ kind: 'triage', ownerScope: 'partner' }));

    await waitFor(() => expect(result.current.catalog?.tools.some((t) => t.name.startsWith('flow__'))).toBe(true));
    const catalog = result.current.catalog!;
    expect(catalog.tools.filter((t) => t.name.startsWith('flow__')).map((t) => [t.name, t.label])).toEqual([['flow__tier1', 'My flow (v2)']]);
    expect(entriesToSelection(['flow__tier1'], catalog)).toEqual({ selected: new Set(['flow__tier1']), unrecognised: [] });
  });

  it('fetches the catalog exactly once and returns it', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: CATALOG }));
      return Promise.resolve(json({ data: null }));
    });

    const { result } = renderHook(() => useAgentToolCatalog({ kind: 'triage', ownerScope: 'partner' }));

    await waitFor(() => expect(result.current.catalog).toEqual(CATALOG));
    expect(fetchMock).toHaveBeenCalledWith('/ai/agents/tool-catalog');
    expect(fetchMock.mock.calls.filter(([url]) => url === '/ai/agents/tool-catalog')).toHaveLength(1);
    expect(result.current.error).toBe(false);
  });

  it('does not fetch the ceiling for a partner-owned draft', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: CATALOG }));
      return Promise.resolve(json({ data: CEILING }));
    });

    const { result } = renderHook(() => useAgentToolCatalog({ kind: 'triage', ownerScope: 'partner' }));

    await waitFor(() => expect(result.current.catalog).toEqual(CATALOG));
    expect(fetchMock.mock.calls.some(([url]) => (url as string).startsWith('/ai/agents/ceiling'))).toBe(false);
    expect(result.current.ceiling).toBeNull();
  });

  it('fetches the ceiling with the kind in the query only for an organization-owned draft, and re-fetches when kind changes', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: CATALOG }));
      if (url === '/ai/agents/ceiling?kind=triage') return Promise.resolve(json({ data: CEILING }));
      if (url === '/ai/agents/ceiling?kind=patch') return Promise.resolve(json({ data: { toolAllowlist: ['run_script'], supervisedActionKeys: [], scriptIds: [] } }));
      return Promise.resolve(json({ data: null }));
    });

    const { result, rerender } = renderHook(
      ({ kind }: { kind: 'triage' | 'patch' }) => useAgentToolCatalog({ kind, ownerScope: 'organization' }),
      { initialProps: { kind: 'triage' } },
    );

    await waitFor(() => expect(result.current.ceiling).toEqual(CEILING));
    expect(fetchMock).toHaveBeenCalledWith('/ai/agents/ceiling?kind=triage');

    rerender({ kind: 'patch' });

    await waitFor(() => expect(result.current.ceiling).toEqual({ toolAllowlist: ['run_script'], supervisedActionKeys: [], scriptIds: [] }));
    expect(fetchMock).toHaveBeenCalledWith('/ai/agents/ceiling?kind=patch');
  });

  it('sets error true on a non-OK response and never throws', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ error: 'boom' }, false, 500));
      return Promise.resolve(json({ data: CEILING }));
    });

    const { result } = renderHook(() => useAgentToolCatalog({ kind: 'triage', ownerScope: 'organization' }));

    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.catalog).toBeNull();
  });

  it('sets error true when fetchWithAuth throws', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.reject(new Error('network down'));
      return Promise.resolve(json({ data: CEILING }));
    });

    const { result } = renderHook(() => useAgentToolCatalog({ kind: 'triage', ownerScope: 'partner' }));

    await waitFor(() => expect(result.current.error).toBe(true));
  });

  it('reports loading true until the catalog fetch resolves, independent of the ceiling fetch', async () => {
    let resolveCatalog!: (value: Response) => void;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') {
        return new Promise((resolve) => {
          resolveCatalog = resolve;
        });
      }
      return Promise.resolve(json({ data: null }));
    });

    const { result } = renderHook(() => useAgentToolCatalog({ kind: 'triage', ownerScope: 'partner' }));
    expect(result.current.loading).toBe(true);

    resolveCatalog(json({ data: CATALOG }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.catalog).toEqual(CATALOG);
  });

  it('reports ceilingResolved only once an org draft\'s ceiling fetch has settled, and immediately for a partner draft (#5063 review)', async () => {
    let resolveCeiling: (value: Response) => void = () => {};
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: CATALOG }));
      if (url.startsWith('/ai/agents/ceiling')) return new Promise<Response>((resolve) => { resolveCeiling = resolve; });
      return Promise.resolve(json({ data: null }));
    });
    const { result, rerender } = renderHook(
      ({ ownerScope }: { ownerScope: 'organization' | 'partner' }) => useAgentToolCatalog({ kind: 'triage', ownerScope }),
      { initialProps: { ownerScope: 'organization' as 'organization' | 'partner' } },
    );
    await waitFor(() => expect(result.current.catalog).not.toBeNull());
    expect(result.current.ceilingResolved).toBe(false);
    expect(result.current.ceiling).toBeNull();

    resolveCeiling(json({ data: null }));
    await waitFor(() => expect(result.current.ceilingResolved).toBe(true));

    rerender({ ownerScope: 'partner' });
    await waitFor(() => expect(result.current.ceilingResolved).toBe(true));
  });

  it('reports loading false once the catalog fetch fails', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ error: 'boom' }, false, 500));
      return Promise.resolve(json({ data: CEILING }));
    });

    const { result } = renderHook(() => useAgentToolCatalog({ kind: 'triage', ownerScope: 'partner' }));

    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.loading).toBe(false);
  });

  it('a failed org ceiling fetch reports ceilingFailed with a null ceiling, and a kind switch drops the previous kind\'s ceiling while the new fetch is in flight (#5089 review)', async () => {
    let resolvePatch: (value: Response) => void = () => {};
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: CATALOG }));
      if (url === '/ai/agents/ceiling?kind=triage') return Promise.resolve(json({ data: CEILING }));
      if (url === '/ai/agents/ceiling?kind=patch') return new Promise<Response>((resolve) => { resolvePatch = resolve; });
      return Promise.resolve(json({ error: 'boom' }, false, 500));
    });
    const { result, rerender } = renderHook(
      ({ kind }: { kind: 'triage' | 'patch' | 'helpdesk' }) => useAgentToolCatalog({ kind, ownerScope: 'organization' }),
      { initialProps: { kind: 'triage' as 'triage' | 'patch' | 'helpdesk' } },
    );
    await waitFor(() => expect(result.current.ceiling).toEqual(CEILING));
    expect(result.current.ceilingFailed).toBe(false);

    // Switching kind must not leave triage's ceiling standing in for patch's.
    rerender({ kind: 'patch' });
    await waitFor(() => expect(result.current.ceilingResolved).toBe(false));
    expect(result.current.ceiling).toBeNull();
    resolvePatch(json({ data: null }));
    await waitFor(() => expect(result.current.ceilingResolved).toBe(true));
    expect(result.current.ceilingFailed).toBe(false);

    // A 500 settles the question as "unknown", never as "no ceiling".
    rerender({ kind: 'helpdesk' });
    await waitFor(() => expect(result.current.ceilingFailed).toBe(true));
    expect(result.current.ceilingResolved).toBe(true);
    expect(result.current.ceiling).toBeNull();
  });

  it('names the draft\'s own org on the ceiling request when given one, so a system session (or a drawer opened on another org\'s agent) gets THAT org\'s ceiling (#5089 review)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: CATALOG }));
      if (url === '/ai/agents/ceiling?kind=triage&orgId=org-9') return Promise.resolve(json({ data: CEILING }));
      return Promise.resolve(json({ error: 'wrong url' }, false, 500));
    });
    const { result } = renderHook(() => useAgentToolCatalog({ kind: 'triage', ownerScope: 'organization', orgId: 'org-9' }));
    await waitFor(() => expect(result.current.ceiling).toEqual(CEILING));
    expect(result.current.ceilingState).toBe('resolved');
  });

  it('exposes the ceiling question as one state: not_applicable / loading / resolved / failed', async () => {
    let resolveCeiling: (value: Response) => void = () => {};
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: CATALOG }));
      if (url === '/ai/agents/ceiling?kind=triage') return new Promise<Response>((resolve) => { resolveCeiling = resolve; });
      return Promise.resolve(json({ error: 'boom' }, false, 500));
    });
    const { result, rerender } = renderHook(
      ({ ownerScope, kind }: { ownerScope: 'organization' | 'partner'; kind: 'triage' | 'patch' }) => useAgentToolCatalog({ kind, ownerScope }),
      { initialProps: { ownerScope: 'partner' as 'organization' | 'partner', kind: 'triage' as 'triage' | 'patch' } },
    );
    await waitFor(() => expect(result.current.ceilingState).toBe('not_applicable'));

    rerender({ ownerScope: 'organization', kind: 'triage' });
    await waitFor(() => expect(result.current.ceilingState).toBe('loading'));
    resolveCeiling(json({ data: null }));
    await waitFor(() => expect(result.current.ceilingState).toBe('resolved'));

    rerender({ ownerScope: 'organization', kind: 'patch' });
    await waitFor(() => expect(result.current.ceilingState).toBe('failed'));
  });

  it('treats an unrecognised ceiling body as a failed fetch, and fills in the lists an older API build omits (#5089 review)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: CATALOG }));
      if (url === '/ai/agents/ceiling?kind=triage') return Promise.resolve(json({ data: [{ id: 'not-a-ceiling' }] }));
      if (url === '/ai/agents/ceiling?kind=patch') return Promise.resolve(json({ data: { toolAllowlist: ['run_script'] } }));
      return Promise.resolve(json({ data: null }));
    });
    const { result, rerender } = renderHook(
      ({ kind }: { kind: 'triage' | 'patch' }) => useAgentToolCatalog({ kind, ownerScope: 'organization' }),
      { initialProps: { kind: 'triage' as 'triage' | 'patch' } },
    );
    await waitFor(() => expect(result.current.ceilingResolved).toBe(true));
    expect(result.current.ceilingFailed).toBe(true);
    expect(result.current.ceiling).toBeNull();

    rerender({ kind: 'patch' });
    await waitFor(() => expect(result.current.ceiling).toEqual({ toolAllowlist: ['run_script'], supervisedActionKeys: [], scriptIds: [] }));
    expect(result.current.ceilingFailed).toBe(false);
  });
});
