import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('@/lib/permissions', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), usePermissions: () => ({ permissions: [], can: () => false }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../layout/usePageItemName', () => ({ usePageItemName: () => undefined }));
import IncidentDetailPage from './IncidentDetailPage';

const incident = {
  id: 'inc-1', title: 'War room', severity: 'p1', status: 'analyzing', classification: null,
  summary: null, detectedAt: '2026-06-20T00:00:00Z', containedAt: null, resolvedAt: null, closedAt: null,
};

/** Opens the record on one of its tabs. */
function renderTab(tab: 'timeline' | 'actions') {
  window.history.replaceState(null, '', `/incidents/inc-1#${tab}`);
  render(<IncidentDetailPage incidentId="inc-1" />);
}

function mockDetail(timeline: unknown[], actions: unknown[] = []) {
  fetchWithAuth.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ incident, timeline, actions, evidence: [] }),
  } as Response);
}

beforeEach(() => {
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  window.history.replaceState(null, '', '/incidents/inc-1');
  fetchWithAuth.mockReset();
});

describe('IncidentDetailPage actor labels (#9663)', () => {
  it('shows human labels for timeline actors instead of the raw enum', async () => {
    mockDetail([
      { at: '2026-06-20T01:00:00Z', type: 'a', actor: 'brain', summary: 'Isolated host' },
      { at: '2026-06-20T02:00:00Z', type: 'b', actor: 'user', summary: 'Closed ticket' },
      { at: '2026-06-20T03:00:00Z', type: 'c', actor: 'system', summary: 'Escalated' },
    ]);
    renderTab('timeline');
    expect(await screen.findByText('Breeze AI')).toBeInTheDocument();
    expect(screen.getByText('Technician')).toBeInTheDocument();
    expect(screen.getByText('System')).toBeInTheDocument();
    expect(screen.queryByText('brain')).toBeNull();
  });

  it('labels the incident title with the security_incidents Beta badge', async () => {
    mockDetail([]);
    render(<IncidentDetailPage incidentId="inc-1" />);
    const heading = await screen.findByTestId('incident-title');
    expect(within(heading.parentElement!).getByTestId('maturity-badge-security_incidents')).toBeInTheDocument();
  });

  it('shows human labels for action executors', async () => {
    mockDetail([], [
      { id: 'a1', actionType: 'isolate', description: 'Isolate', executedBy: 'brain', status: 'completed', executedAt: '2026-06-20T01:00:00Z' },
    ]);
    renderTab('actions');
    expect(await screen.findByText('Breeze AI')).toBeInTheDocument();
    expect(screen.queryByText('brain')).toBeNull();
  });

  it('passes unknown actors through and tolerates null actor / executedBy', async () => {
    mockDetail(
      [
        { at: '2026-06-20T01:00:00Z', type: 'a', actor: 'ai-assistant', summary: 'Unknown actor step' },
        { at: '2026-06-20T02:00:00Z', type: 'b', actor: null, summary: 'No actor step' },
      ],
      [{ id: 'a1', actionType: 'x', description: 'X', executedBy: null, status: 'completed', executedAt: '2026-06-20T01:00:00Z' }],
    );
    renderTab('timeline');
    expect(await screen.findByText('ai-assistant')).toBeInTheDocument();
    expect(screen.getByText('No actor step')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /actions/i }));
    expect(await screen.findByText('Not reported')).toBeInTheDocument();
  });

  it('only hides the exact legacy enricher entry', async () => {
    mockDetail([
      { at: '2026-06-20T01:00:00Z', type: 'timeline_enriched', actor: 'system', summary: 'Added real context' },
      { at: '2026-06-20T02:00:00Z', type: 'a', actor: 'user', summary: 'Added baseline timeline context for open incident' },
    ]);
    renderTab('timeline');
    expect(await screen.findByText('Added real context')).toBeInTheDocument();
    expect(screen.getByText(/baseline timeline context/)).toBeInTheDocument();
  });

  it('hides legacy empty enricher entries', async () => {
    mockDetail([
      { at: '2026-06-20T01:00:00Z', type: 'timeline_enriched', actor: 'system', summary: 'Added baseline timeline context for open incident' },
      { at: '2026-06-20T02:00:00Z', type: 'a', actor: 'user', summary: 'Real step' },
    ]);
    renderTab('timeline');
    expect(await screen.findByText('Real step')).toBeInTheDocument();
    expect(screen.queryByText(/baseline timeline context/)).toBeNull();
  });
});

describe('IncidentDetailPage lists the affected devices (F1)', () => {
  const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const ids = (n: number) => Array.from({ length: n }, (_, i) => uuid(i + 1));
  function route(affectedDevices: string[] | undefined) {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/devices/options')) {
        const asked = new URL(url, 'http://x').searchParams.get('includeIds')!.split(',');
        return { ok: true, status: 200, json: async () => ({ data: asked.map((id) => ({ id, hostname: `WS-${Number(id.slice(0, 8))}`, displayName: null })) }) };
      }
      if (url.startsWith('/incidents/')) {
        return { ok: true, status: 200, json: async () => ({ incident: { ...incident, orgId: 'org-b', affectedDevices }, timeline: [], actions: [], evidence: [] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
  }
  const section = () => screen.findByTestId('incident-affected-devices');

  it('links every affected device by name, whether or not it was isolated', async () => {
    route(ids(2));
    render(<IncidentDetailPage incidentId="inc-1" />);
    const el = within(await section());
    expect(await el.findByRole('link', { name: 'WS-1' })).toHaveAttribute('href', `/devices/${uuid(1)}`);
    expect(el.getByRole('link', { name: 'WS-2' })).toHaveAttribute('href', `/devices/${uuid(2)}`);
    expect(await section()).toHaveTextContent('Affected devices you can see (2)');
    expect(el.queryByRole('button')).toBeNull();
  });

  it("asks for the names in the incident's own organization, whichever is selected", async () => {
    route(ids(1));
    render(<IncidentDetailPage incidentId="inc-1" />);
    await within(await section()).findByRole('link', { name: 'WS-1' });
    const call = fetchWithAuth.mock.calls.find(([url]) => String(url).startsWith('/devices/options'))!;
    expect(call[1]).toEqual({ orgIdOverride: 'org-b' });
  });

  it('shows a long list in parts, says how many there are, and asks only for the names on screen', async () => {
    route(ids(75));
    render(<IncidentDetailPage incidentId="inc-1" />);
    const el = within(await section());
    await el.findByRole('link', { name: 'WS-10' });
    expect(el.getAllByRole('link')).toHaveLength(10);
    expect(await section()).toHaveTextContent('Affected devices you can see (75)');
    expect(await section()).toHaveTextContent('Showing 10 of 75');
    fireEvent.click(el.getByRole('button', { name: 'Show more' }));
    await el.findByRole('link', { name: 'WS-60' });
    expect(el.getAllByRole('link')).toHaveLength(60);
    fireEvent.click(el.getByRole('button', { name: 'Show more' }));
    await el.findByRole('link', { name: 'WS-75' });
    expect(el.queryByRole('button', { name: 'Show more' })).toBeNull();
    const asked = fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/devices/options'))
      .map((url) => new URL(url, 'http://x').searchParams.get('includeIds')!.split(',').length);
    expect(asked).toEqual([10, 50, 15]);
  });

  it('says that none is recorded when the answer has an empty list, and nothing when it has no list', async () => {
    route([]);
    const { unmount } = render(<IncidentDetailPage incidentId="inc-1" />);
    expect(await section()).toHaveTextContent('There is no affected device that you can see for this incident.');
    unmount();
    route(undefined);
    render(<IncidentDetailPage incidentId="inc-1" />);
    await screen.findByTestId('incident-title');
    expect(screen.queryByTestId('incident-affected-devices')).toBeNull();
  });
});
