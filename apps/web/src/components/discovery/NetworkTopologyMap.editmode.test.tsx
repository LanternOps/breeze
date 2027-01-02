import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import NetworkTopologyMap, { type TopologyEditApi } from './NetworkTopologyMap';
import { i18n, loadLocale } from '../../lib/i18n';

// jsdom lacks ResizeObserver; Cytoscape (and the layout plugins) reference it.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver =
  (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver ?? ResizeObserverStub;

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args)
}));

const runAction = vi.fn(async (opts: { request: () => Promise<Response> }) => {
  const res = await opts.request();
  return res.json();
});
const handleActionError = vi.fn();
vi.mock('@/lib/runAction', () => ({
  runAction: (...args: unknown[]) => (runAction as (...a: unknown[]) => unknown)(...args),
  handleActionError: (...args: unknown[]) => handleActionError(...args),
  ActionError: class ActionError extends Error {}
}));

const canMock = vi.fn();
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (...a: unknown[]) => canMock(...a) })
}));

// Cytoscape needs a real factory; provide a no-op chainable so the component can
// mount in jsdom (mirrors the Phase 3 NetworkTopologyMap.test.tsx convention).
const { cyInstance, cytoscapeFactory, cyHandlers } = vi.hoisted(() => {
  // Capture registered cy event handlers by "<event>:<selector>" so tests can
  // fire a synthetic tap/dragfree on a chosen node element.
  const handlers: Record<string, (evt: unknown) => void> = {};
  const instance = {
    on: vi.fn((event: string, sel: string, handler: (evt: unknown) => void) => {
      handlers[`${event}:${sel}`] = handler;
    }),
    nodes: vi.fn(() => ({
      length: 0,
      positions: vi.fn(),
      filter: vi.fn(() => ({
        lock: vi.fn(),
        unlock: vi.fn(),
        layout: vi.fn(() => ({ run: vi.fn() }))
      }))
    })),
    layout: vi.fn(() => ({ run: vi.fn() })),
    destroy: vi.fn(),
    add: vi.fn(),
    getElementById: vi.fn((_id: string) => ({
      empty: () => true as boolean,
      data: (_key: string) => undefined as unknown,
      remove: vi.fn(),
      addClass: vi.fn(),
      closedNeighborhood: () => ({}),
      connectedNodes: () => ({}),
      union: () => ({})
    })),
    // Selection-highlight + hover effects use these; return chainable no-ops.
    container: vi.fn(() => null),
    batch: vi.fn((fn: () => void) => fn()),
    elements: vi.fn(() => ({
      remove: vi.fn(),
      nonempty: () => true,
      removeClass: vi.fn(),
      not: vi.fn(() => ({ addClass: vi.fn() }))
    })),
    fit: vi.fn(),
    resize: vi.fn(),
    zoom: vi.fn(() => 1),
    pan: vi.fn(() => ({ x: 0, y: 0 })),
    // Edit-only interactivity toggles (#1728): the component flips these when
    // edit mode changes; chainable no-ops are enough for jsdom.
    userPanningEnabled: vi.fn(),
    userZoomingEnabled: vi.fn(),
    autoungrabify: vi.fn(),
    // Theme-change stylesheet rebuild (#1728): no-op in jsdom.
    style: vi.fn()
  };
  const factory = vi.fn(() => instance) as ReturnType<typeof vi.fn> & {
    use: ReturnType<typeof vi.fn>;
  };
  factory.use = vi.fn();
  return { cyInstance: instance, cytoscapeFactory: factory, cyHandlers: handlers };
});
vi.mock('cytoscape', () => ({ default: cytoscapeFactory }));
vi.mock('cytoscape-fcose', () => ({ default: vi.fn() }));
// The arrangement needs the real library: topologyArrange.test.ts runs it.
vi.mock('./topologyArrange', () => ({ arrangeUnplaced: vi.fn() }));

function mockTopologyResponse(body: unknown) {
  fetchWithAuth.mockResolvedValue({
    ok: true,
    json: async () => body
  } as unknown as Response);
}

describe('NetworkTopologyMap edit mode (#1728 phase 4)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    fetchWithAuth.mockReset();
    runAction.mockClear();
    handleActionError.mockClear();
    canMock.mockReset();
    cytoscapeFactory.mockClear();
    cyInstance.on.mockClear();
    cyInstance.add.mockClear();
    for (const k of Object.keys(cyHandlers)) delete cyHandlers[k];
    mockTopologyResponse({
      subnets: ['10.0.2.0/24'],
      edges: [],
      layout: [],
      nodes: [
        {
          id: 'a',
          label: 'host-a',
          type: 'workstation',
          status: 'online',
          ipAddress: '10.0.2.5',
          siteId: 'site-1'
        }
      ]
    });
  });

  it('shows the edit-mode toggle when the user has topology:write', async () => {
    canMock.mockReturnValue(true);

    render(<NetworkTopologyMap />);

    expect(await screen.findByTestId('topology-edit-toggle')).toBeInTheDocument();
    expect(canMock).toHaveBeenCalledWith('topology', 'write');
  });

  it('hides the edit-mode toggle when the user lacks topology:write', async () => {
    canMock.mockReturnValue(false);

    render(<NetworkTopologyMap />);

    // Canvas still mounts, but the toggle is absent.
    expect(await screen.findByTestId('topology-cytoscape')).toBeInTheDocument();
    await waitFor(() => expect(cytoscapeFactory).toHaveBeenCalled());
    expect(screen.queryByTestId('topology-edit-toggle')).toBeNull();
  });

  // jsdom has no layout: in a browser of 360 px "Done editing" reached from 316 to 410 px.
  it('wraps the buttons of its head while it is edited', async () => {
    canMock.mockReturnValue(true);
    render(<NetworkTopologyMap />);
    const edit = await screen.findByTestId('topology-edit-toggle');
    await userEvent.setup().click(edit);
    expect(screen.getByTestId('topology-auto-arrange').parentElement).toBe(edit.parentElement);
    expect(edit.parentElement).toHaveClass('flex-wrap');
  });

  it('add-node palette posts a manual node via runAction and adds it to the canvas', async () => {
    canMock.mockReturnValue(true);
    const user = userEvent.setup();

    render(<NetworkTopologyMap />);

    // Enter edit mode to reveal the palette.
    await user.click(await screen.findByTestId('topology-edit-toggle'));

    // The POST resolves with the created node.
    fetchWithAuth.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'n1', role: 'switch', label: 'Switch', kind: 'manual' })
    } as unknown as Response);

    await user.click(await screen.findByTestId('topology-add-node-switch'));

    await waitFor(() => {
      const postCall = fetchWithAuth.mock.calls.find(
        ([url]) => url === '/discovery/topology/manual-node'
      );
      expect(postCall).toBeTruthy();
      const opts = postCall![1] as { method?: string; body?: string };
      expect(opts.method).toBe('POST');
      const body = JSON.parse(opts.body ?? '{}');
      expect(body.role).toBe('switch');
      expect(body.siteId).toBe('site-1');
    });

    // runAction's success path ran, and the returned node was added to the graph.
    expect(runAction).toHaveBeenCalled();
    await waitFor(() => {
      expect(cyInstance.add).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ id: 'n1', kind: 'manual', role: 'switch' })
        })
      );
    });
    expect(handleActionError).not.toHaveBeenCalled();
  });

  it('#14564: with a site, a manual node is created in that site, not guessed from the nodes on screen', async () => {
    canMock.mockReturnValue(true);
    const user = userEvent.setup();

    // Every loaded node belongs to site-1; the map is opened for site-2, which has none yet.
    render(<NetworkTopologyMap siteId="site-2" />);

    await user.click(await screen.findByTestId('topology-edit-toggle'));
    fetchWithAuth.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'n2', role: 'switch', label: 'Switch', kind: 'manual' })
    } as unknown as Response);

    const add = await screen.findByTestId('topology-add-node-switch');
    expect(add).toBeEnabled();
    await user.click(add);

    await waitFor(() => {
      const postCall = fetchWithAuth.mock.calls.find(([url]) => url === '/discovery/topology/manual-node');
      expect(postCall).toBeTruthy();
      expect(JSON.parse((postCall![1] as { body?: string }).body ?? '{}').siteId).toBe('site-2');
    });
  });

  it('keeps the manual-node API label canonical when the UI is in pt-BR', async () => {
    canMock.mockReturnValue(true);
    await loadLocale('pt-BR');
    await i18n.changeLanguage('pt-BR');
    const user = userEvent.setup();

    render(<NetworkTopologyMap />);
    await user.click(await screen.findByTestId('topology-edit-toggle'));

    fetchWithAuth.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'n1', role: 'patch_panel', label: 'Patch Panel', kind: 'manual' })
    } as unknown as Response);

    const addButton = await screen.findByTestId('topology-add-node-patch_panel');
    expect(addButton).toHaveTextContent('Painel de conexão');
    await user.click(addButton);

    await waitFor(() => {
      const postCall = fetchWithAuth.mock.calls.find(
        ([url]) => url === '/discovery/topology/manual-node'
      );
      expect(postCall).toBeTruthy();
      const body = JSON.parse((postCall![1] as { body?: string }).body ?? '{}');
      expect(body).toMatchObject({
        siteId: 'site-1',
        role: 'patch_panel',
        label: 'Patch Panel'
      });
    });

    // The API value stays canonical, but the node dropped onto the current
    // pt-BR canvas must use the localized default label immediately.
    await waitFor(() => {
      expect(cyInstance.add).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ id: 'n1', label: 'Painel de conexão' })
        })
      );
    });
  });

  it('connectNodes posts a manual edge via runAction and adds it to the canvas', async () => {
    canMock.mockReturnValue(true);

    // Make the two endpoints resolvable on the (mocked) cy instance:
    // n1 is a manual placeholder, a1 is a discovered asset.
    const kindById: Record<string, string> = { n1: 'manual', a1: 'discovered' };
    cyInstance.getElementById.mockImplementation((id: string) => ({
      empty: () => !(id in kindById),
      data: (key: string) => (key === 'kind' ? kindById[id] : id),
      remove: vi.fn(),
      addClass: vi.fn(),
      closedNeighborhood: () => ({}),
      connectedNodes: () => ({}),
      union: () => ({})
    }));

    // Capture the edit API the component publishes (used by both the connect
    // gesture and the test).
    let connectNodes: ((sourceId: string, targetId: string) => Promise<void>) | undefined;

    render(<NetworkTopologyMap onEditApiReady={(api) => (connectNodes = api.connectNodes)} />);

    await waitFor(() => expect(cytoscapeFactory).toHaveBeenCalled());
    await waitFor(() => expect(connectNodes).toBeDefined());

    // The POST resolves with the created edge.
    fetchWithAuth.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'e1', method: 'manual', confidence: 'asserted' })
    } as unknown as Response);

    await connectNodes!('n1', 'a1');

    const postCall = fetchWithAuth.mock.calls.find(
      ([url]) => url === '/discovery/topology/manual-edge'
    );
    expect(postCall).toBeTruthy();
    const opts = postCall![1] as { method?: string; body?: string };
    expect(opts.method).toBe('POST');
    const body = JSON.parse(opts.body ?? '{}');
    expect(body.siteId).toBe('site-1');
    expect(body.source).toEqual({ type: 'manual_node', id: 'n1' });
    expect(body.target).toEqual({ type: 'discovered_asset', id: 'a1' });

    // The returned manual edge is added to the graph (dashed-orange style keyed
    // on method:'manual').
    expect(runAction).toHaveBeenCalled();
    await waitFor(() => {
      expect(cyInstance.add).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            id: 'e1',
            source: 'n1',
            target: 'a1',
            method: 'manual',
            confidence: 'asserted'
          })
        })
      );
    });
    expect(handleActionError).not.toHaveBeenCalled();
  });

  it('#14564: with a site, connectNodes posts the manual edge in that site', async () => {
    canMock.mockReturnValue(true);
    const kindById: Record<string, string> = { n1: 'manual', a1: 'discovered' };
    cyInstance.getElementById.mockImplementation((id: string) => ({
      empty: () => !(id in kindById),
      data: (key: string) => (key === 'kind' ? kindById[id] : id),
      remove: vi.fn(),
      addClass: vi.fn(),
      closedNeighborhood: () => ({}),
      connectedNodes: () => ({}),
      union: () => ({})
    }));
    let connectNodes: ((sourceId: string, targetId: string) => Promise<void>) | undefined;

    // Every loaded node belongs to site-1; the map is drawn for site-2.
    render(<NetworkTopologyMap siteId="site-2" onEditApiReady={(api) => (connectNodes = api.connectNodes)} />);
    await waitFor(() => expect(cytoscapeFactory).toHaveBeenCalled());
    await waitFor(() => expect(connectNodes).toBeDefined());
    fetchWithAuth.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'e2', method: 'manual', confidence: 'asserted' })
    } as unknown as Response);

    await connectNodes!('n1', 'a1');

    const postCall = fetchWithAuth.mock.calls.find(([url]) => url === '/discovery/topology/manual-edge');
    expect(postCall).toBeTruthy();
    expect(JSON.parse((postCall![1] as { body?: string }).body ?? '{}').siteId).toBe('site-2');
  });

  it('connectNodes refuses a self-connect (no POST)', async () => {
    canMock.mockReturnValue(true);
    const kindById: Record<string, string> = { n1: 'manual' };
    cyInstance.getElementById.mockImplementation((id: string) => ({
      empty: () => !(id in kindById),
      data: (key: string) => (key === 'kind' ? kindById[id] : id),
      remove: vi.fn(),
      addClass: vi.fn(),
      closedNeighborhood: () => ({}),
      connectedNodes: () => ({}),
      union: () => ({})
    }));

    let connectNodes: ((sourceId: string, targetId: string) => Promise<void>) | undefined;
    render(<NetworkTopologyMap onEditApiReady={(api) => (connectNodes = api.connectNodes)} />);
    await waitFor(() => expect(connectNodes).toBeDefined());

    await connectNodes!('n1', 'n1');

    expect(
      fetchWithAuth.mock.calls.find(([url]) => url === '/discovery/topology/manual-edge')
    ).toBeUndefined();
    expect(cyInstance.add).not.toHaveBeenCalled();
  });

  it('selecting a manual edge in edit mode deletes it via runAction', async () => {
    canMock.mockReturnValue(true);
    const removeSpy = vi.fn();
    cyInstance.getElementById.mockImplementation((_id: string) => ({
      empty: () => false,
      data: (_key: string) => undefined,
      remove: removeSpy,
      addClass: vi.fn(),
      closedNeighborhood: () => ({}),
      connectedNodes: () => ({}),
      union: () => ({})
    }));

    let api: TopologyEditApi | undefined;
    render(<NetworkTopologyMap onEditApiReady={(a) => (api = a)} />);
    await waitFor(() => expect(api).toBeDefined());

    const user = userEvent.setup();
    await user.click(await screen.findByTestId('topology-edit-toggle'));

    // Select a manual edge through the exposed selection API.
    api!.selectElement({ id: 'e1', group: 'edges', method: 'manual', confidence: 'asserted' });

    fetchWithAuth.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true })
    } as unknown as Response);

    // Two-step delete (#1728 critique): the first click only arms the confirm; the
    // second click performs the irreversible delete.
    await user.click(await screen.findByTestId('topology-delete-edge'));
    expect(await screen.findByTestId('topology-delete-edge')).toHaveTextContent('Confirm delete?');
    await user.click(screen.getByTestId('topology-delete-edge'));

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        ([url]) => url === '/discovery/topology/manual-edge/e1'
      );
      expect(call).toBeTruthy();
      const opts = call![1] as { method?: string };
      expect(opts.method).toBe('DELETE');
    });
    expect(runAction).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalled();
    expect(handleActionError).not.toHaveBeenCalled();
  });

  it('selecting a measured edge shows read-only provenance and no delete button', async () => {
    canMock.mockReturnValue(true);

    let api: TopologyEditApi | undefined;
    render(<NetworkTopologyMap onEditApiReady={(a) => (api = a)} />);
    await waitFor(() => expect(api).toBeDefined());

    const user = userEvent.setup();
    await user.click(await screen.findByTestId('topology-edit-toggle'));

    api!.selectElement({
      id: 'm1',
      group: 'edges',
      method: 'fdb',
      confidence: 'medium',
      interfaceName: 'Gi0/1',
      vlan: 10
    });

    // The method is shown as a labelled chip in the inspector; the provenance row
    // carries confidence / interface / VLAN.
    const inspector = await screen.findByTestId('topology-inspector');
    expect(inspector).toHaveTextContent(/bridge fdb/i);
    const provenance = await screen.findByTestId('topology-edge-provenance');
    expect(provenance).toHaveTextContent('Gi0/1');
    expect(provenance).toHaveTextContent(/VLAN 10/i);
    expect(screen.queryByTestId('topology-delete-edge')).toBeNull();
  });

  it('selecting a manual node in edit mode deletes it via runAction', async () => {
    canMock.mockReturnValue(true);
    const removeSpy = vi.fn();
    const connectedRemoveSpy = vi.fn();
    cyInstance.getElementById.mockImplementation((_id: string) => ({
      empty: () => false,
      data: (_key: string) => undefined,
      remove: removeSpy,
      connectedEdges: () => ({ remove: connectedRemoveSpy }),
      addClass: vi.fn(),
      closedNeighborhood: () => ({}),
      connectedNodes: () => ({}),
      union: () => ({})
    }));

    let api: TopologyEditApi | undefined;
    render(<NetworkTopologyMap onEditApiReady={(a) => (api = a)} />);
    await waitFor(() => expect(api).toBeDefined());

    const user = userEvent.setup();
    await user.click(await screen.findByTestId('topology-edit-toggle'));

    api!.selectElement({ id: 'n1', group: 'nodes', kind: 'manual' });

    fetchWithAuth.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true })
    } as unknown as Response);

    // Two-step delete (#1728 critique): first click arms, second confirms.
    await user.click(await screen.findByTestId('topology-delete-node'));
    expect(await screen.findByTestId('topology-delete-node')).toHaveTextContent('Confirm delete?');
    await user.click(screen.getByTestId('topology-delete-node'));

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        ([url]) => url === '/discovery/topology/manual-node/n1'
      );
      expect(call).toBeTruthy();
      const opts = call![1] as { method?: string };
      expect(opts.method).toBe('DELETE');
    });
    expect(runAction).toHaveBeenCalled();
    expect(connectedRemoveSpy).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalled();
    expect(handleActionError).not.toHaveBeenCalled();
  });

  // Helper: a fake tap event whose target.id()/data('kind') drive the handler.
  function tapEvent(id: string, kind?: string) {
    return { target: { id: () => id, data: (key: string) => (key === 'kind' ? kind : undefined) } };
  }

  it('opens asset detail in two steps: tap selects, View-details fires onNodeClick', async () => {
    canMock.mockReturnValue(false);
    const user = userEvent.setup();
    const onNodeClick = vi.fn();
    render(<NetworkTopologyMap onNodeClick={onNodeClick} />);
    await waitFor(() => expect(cyHandlers['tap:node']).toBeDefined());

    // Step 1: a tap only selects the node (opens the inspector) — it must NOT
    // navigate to asset detail on its own (#1728).
    cyHandlers['tap:node'](tapEvent('asset-1', 'discovered'));
    await screen.findByTestId('topology-inspector');
    expect(onNodeClick).not.toHaveBeenCalled();

    // Step 2: the inspector's "View details" button opens the asset detail.
    await user.click(await screen.findByTestId('topology-inspector-view-details'));
    expect(onNodeClick).toHaveBeenCalledWith('asset-1');
  });

  it('onNodeClick is SKIPPED for a synthetic subnet-group compound node', async () => {
    canMock.mockReturnValue(false);
    const onNodeClick = vi.fn();
    render(<NetworkTopologyMap onNodeClick={onNodeClick} />);
    await waitFor(() => expect(cyHandlers['tap:node']).toBeDefined());

    // A 'group:...' parent has no /discovery/assets/:id record — clicking it must
    // not fire the asset-detail fetch (avoids the live-console 404).
    cyHandlers['tap:node'](tapEvent('group:10.0.2.0/24'));
    expect(onNodeClick).not.toHaveBeenCalled();
  });

  it('onNodeClick is SKIPPED for a manual placeholder node', async () => {
    canMock.mockReturnValue(false);
    const onNodeClick = vi.fn();
    render(<NetworkTopologyMap onNodeClick={onNodeClick} />);
    await waitFor(() => expect(cyHandlers['tap:node']).toBeDefined());

    // A manual node has no discovered-asset detail record either.
    cyHandlers['tap:node'](tapEvent('manual-1', 'manual'));
    expect(onNodeClick).not.toHaveBeenCalled();
  });

  it('a manual node loaded from the server keeps kind:manual on its cy element', async () => {
    canMock.mockReturnValue(true);
    // GET payload includes a server-side manual node (kind:'manual').
    mockTopologyResponse({
      subnets: ['10.0.2.0/24'],
      edges: [],
      layout: [],
      nodes: [
        { id: 'm1', label: 'Core SW', type: 'switch', status: 'online', siteId: 'site-1', kind: 'manual' },
        { id: 'a1', label: 'host-a', type: 'workstation', status: 'online', ipAddress: '10.0.2.5', siteId: 'site-1', kind: 'discovered' }
      ]
    });

    render(<NetworkTopologyMap />);
    await waitFor(() => expect(cytoscapeFactory).toHaveBeenCalled());

    const cfg = cytoscapeFactory.mock.calls[cytoscapeFactory.mock.calls.length - 1][0] as {
      elements: Array<{ data: Record<string, unknown> }>;
    };
    const m1 = cfg.elements.find((el) => el.data.id === 'm1');
    const a1 = cfg.elements.find((el) => el.data.id === 'a1');
    // The manual node survived the reload with kind:'manual' so it is still
    // connect/delete-able; the discovered node carries kind:'discovered'.
    expect(m1?.data.kind).toBe('manual');
    expect(a1?.data.kind).toBe('discovered');
  });

  it('localizes persisted default manual-node labels in pt-BR but preserves custom labels', async () => {
    canMock.mockReturnValue(true);
    await loadLocale('pt-BR');
    await i18n.changeLanguage('pt-BR');
    mockTopologyResponse({
      subnets: [],
      edges: [],
      layout: [],
      nodes: [
        {
          id: 'default-panel',
          label: 'Patch Panel',
          type: 'patch_panel',
          status: 'online',
          siteId: 'site-1',
          kind: 'manual'
        },
        {
          id: 'custom-switch',
          label: 'Core SW',
          type: 'switch',
          status: 'online',
          siteId: 'site-1',
          kind: 'manual'
        }
      ]
    });

    render(<NetworkTopologyMap />);
    await waitFor(() => expect(cytoscapeFactory).toHaveBeenCalled());

    const cfg = cytoscapeFactory.mock.calls[cytoscapeFactory.mock.calls.length - 1][0] as {
      elements: Array<{ data: Record<string, unknown> }>;
    };
    expect(cfg.elements.find((el) => el.data.id === 'default-panel')?.data.label).toBe(
      'Painel de conexão'
    );
    expect(cfg.elements.find((el) => el.data.id === 'custom-switch')?.data.label).toBe('Core SW');

    expect(await screen.findByTestId('topology-device-row-default-panel')).toHaveTextContent(
      'Painel de conexão'
    );
    expect(screen.getByTestId('topology-device-row-custom-switch')).toHaveTextContent('Core SW');
  });

  it('persistDrag sends the dragged node ACTUAL nodeType (manual_node vs discovered_asset)', async () => {
    canMock.mockReturnValue(true);
    mockTopologyResponse({
      subnets: ['10.0.2.0/24'],
      edges: [],
      layout: [],
      nodes: [
        { id: 'm1', label: 'Core SW', type: 'switch', status: 'online', siteId: 'site-1', kind: 'manual' },
        { id: 'a1', label: 'host-a', type: 'workstation', status: 'online', ipAddress: '10.0.2.5', siteId: 'site-1', kind: 'discovered' }
      ]
    });

    render(<NetworkTopologyMap />);
    await waitFor(() => expect(cyHandlers['dragfree:node']).toBeDefined());

    const dragEnd = (id: string, kind: string) =>
      cyHandlers['dragfree:node']({
        target: {
          id: () => id,
          data: (key: string) => (key === 'kind' ? kind : undefined),
          position: () => ({ x: 10, y: 20 })
        }
      });

    // Drag the manual node → PATCH must say manual_node.
    fetchWithAuth.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ upserted: 1 }) } as unknown as Response);
    await dragEnd('m1', 'manual');
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(([url]) => url === '/discovery/topology/layout');
      expect(call).toBeTruthy();
    });
    let patch = fetchWithAuth.mock.calls.find(([url]) => url === '/discovery/topology/layout')!;
    let body = JSON.parse((patch[1] as RequestInit).body as string);
    expect(body.positions[0].nodeType).toBe('manual_node');
    expect(body.positions[0].nodeId).toBe('m1');
    expect(body.siteId).toBe('site-1');

    fetchWithAuth.mock.calls.length = 0;
    // Drag the discovered asset → PATCH must say discovered_asset.
    fetchWithAuth.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ upserted: 1 }) } as unknown as Response);
    await dragEnd('a1', 'discovered');
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(([url]) => url === '/discovery/topology/layout');
      expect(call).toBeTruthy();
    });
    patch = fetchWithAuth.mock.calls.find(([url]) => url === '/discovery/topology/layout')!;
    body = JSON.parse((patch[1] as RequestInit).body as string);
    expect(body.positions[0].nodeType).toBe('discovered_asset');
    expect(body.positions[0].nodeId).toBe('a1');
  });

  it('does NOT persist a drag of a synthetic subnet-group node (no layout PATCH)', async () => {
    canMock.mockReturnValue(true);
    render(<NetworkTopologyMap />);
    await waitFor(() => expect(cyHandlers['dragfree:node']).toBeDefined());

    fetchWithAuth.mock.calls.length = 0;
    // A 'group:' parent has no site and is not a persistable node.
    await cyHandlers['dragfree:node']({
      target: {
        id: () => 'group:10.0.2.0/24',
        data: () => undefined,
        position: () => ({ x: 5, y: 5 })
      }
    });

    const patch = fetchWithAuth.mock.calls.find(([url]) => url === '/discovery/topology/layout');
    expect(patch).toBeUndefined();
  });
});
import '@/lib/i18n';
