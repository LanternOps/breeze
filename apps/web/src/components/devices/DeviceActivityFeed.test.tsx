import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceActivityFeed from './DeviceActivityFeed';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

// Route the events call vs the number of the Alerts tab by URL.
function mockFeed(events: unknown[], openAlerts = 0) {
  fetchWithAuthMock.mockImplementation((url: string) =>
    Promise.resolve(
      url.includes('/events')
        ? jsonResponse({ data: events, pagination: { page: 1, limit: 10, total: null } })
        : jsonResponse({ data: { alerts: openAlerts } })
    )
  );
}

describe('DeviceActivityFeed', () => {
  beforeEach(() => vi.clearAllMocks());

  it('requests automated activity but never sends agent.command.* as plain action prefixes', async () => {
    mockFeed([]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const eventsCall = fetchWithAuthMock.mock.calls.find(([url]) => String(url).includes('/events'));
    expect(eventsCall).toBeDefined();
    const url = String(eventsCall![0]);
    expect(url).toContain('includeAutomated=true');
    // agent.command.* rows must arrive only via the actor-scoped includeAutomated
    // predicate, never as plain action prefixes — otherwise the manual
    // (actor_type='user') twins would be re-admitted and double-listed.
    expect(url).not.toContain('agent.command');
  });

  it('says that an action was denied, and that one failed', async () => {
    const event = (id: string, result: string) => ({ id, action: 'device.reboot', message: `Reboot ${id}`, result, timestamp: '2026-02-09T09:00:00.000Z', actor: { type: 'user', name: 'Jane Doe' } });
    mockFeed([event('one', 'denied'), event('two', 'failure')]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    const [denied, failed] = await screen.findAllByRole('listitem');
    expect(denied).toHaveTextContent('· Denied');
    expect(denied).not.toHaveTextContent('Failed');
    expect(failed).toHaveTextContent('· Failed');
  });

  it('requests device.reliability baseline events in the server-side action filter (#5876)', async () => {
    mockFeed([]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const eventsCall = fetchWithAuthMock.mock.calls.find(([url]) => String(url).includes('/events'));
    const actions = new URL(String(eventsCall![0]), 'http://x').searchParams.get('actions') ?? '';
    expect(actions.split(',')).toContain('device.reliability');
  });

  it('requests device.reinstall events in the server-side action filter (#8318)', async () => {
    mockFeed([]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const eventsCall = fetchWithAuthMock.mock.calls.find(([url]) => String(url).includes('/events'));
    const actions = new URL(String(eventsCall![0]), 'http://x').searchParams.get('actions') ?? '';
    // One prefix covers device.reinstall_suspected and device.reinstall.*.
    expect(actions.split(',')).toContain('device.reinstall');
  });

  it('requests device.tpm_baseline events in the server-side action filter (#8318 wave T2)', async () => {
    mockFeed([]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const eventsCall = fetchWithAuthMock.mock.calls.find(([url]) => String(url).includes('/events'));
    const actions = new URL(String(eventsCall![0]), 'http://x').searchParams.get('actions') ?? '';
    expect(actions.split(',')).toContain('device.tpm_baseline');
  });

  it('shows an Automated chip for an automated row and drops the redundant "System" label', async () => {
    mockFeed([
      {
        id: 'e1',
        action: 'agent.command.install_patches',
        // #4225: dispatch-time row — dispatch-tense copy, neutral result.
        message: 'Patch install command sent — host-1',
        result: 'dispatched',
        initiatedBy: null,
        timestamp: new Date().toISOString(),
        actor: { type: 'system', name: 'System' },
      },
    ]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    expect(await screen.findByText('Queued command: Install patches')).toBeInTheDocument();
    expect(screen.getByText('Automated')).toBeInTheDocument();
    // The "Automated" chip conveys the actor; the generic "System" must not also show.
    expect(screen.queryByText('System')).toBeNull();
  });

  it('does NOT tag a non-automated system-actor row as Automated', async () => {
    // A system-actor row whose action is not agent.command.* (e.g. a route audit)
    // must not be mislabeled — the chip is keyed on the action, not actor.type.
    mockFeed([
      {
        id: 'e1',
        action: 'device.maintenance.enable',
        message: 'Maintenance mode enabled',
        result: 'success',
        initiatedBy: null,
        timestamp: new Date().toISOString(),
        actor: { type: 'system', name: 'System' },
      },
    ]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    expect(await screen.findByText('Turned on maintenance mode')).toBeInTheDocument();
    expect(screen.queryByText('Automated')).toBeNull();
  });

  it('reports no content when the feed is empty', async () => {
    mockFeed([]);
    const onHasContentChange = vi.fn();
    render(<DeviceActivityFeed deviceId="dev-1" onHasContentChange={onHasContentChange} />);
    await waitFor(() => expect(onHasContentChange).toHaveBeenLastCalledWith(false));
  });

  it('reports content when there are events', async () => {
    mockFeed([
      {
        id: 'e1',
        action: 'agent.command.script',
        // #4225: dispatch-time row — dispatch-tense copy, neutral result.
        message: 'Script run command sent',
        result: 'dispatched',
        initiatedBy: null,
        timestamp: new Date().toISOString(),
        actor: { type: 'system', name: 'System' },
      },
    ]);
    const onHasContentChange = vi.fn();
    render(<DeviceActivityFeed deviceId="dev-1" onHasContentChange={onHasContentChange} />);
    await waitFor(() => expect(onHasContentChange).toHaveBeenLastCalledWith(true));
  });

  it('reports no content when there are active alerts but no events', async () => {
    // Open alerts live in the Overview state card beside the rail; on their own
    // they must not hold a near-empty Activity column open.
    mockFeed([], 1);
    const onHasContentChange = vi.fn();
    render(<DeviceActivityFeed deviceId="dev-1" onHasContentChange={onHasContentChange} />);
    await waitFor(() => expect(onHasContentChange).toHaveBeenLastCalledWith(false));
  });

  const evt = (id: string) => ({
    id,
    action: 'script.run',
    message: `Script ${id}`,
    result: 'success' as const,
    initiatedBy: null,
    timestamp: new Date().toISOString(),
    actor: { type: 'user', name: 'Ada' },
  });

  it('collapsed: shows a count badge of events plus active alerts', async () => {
    mockFeed([evt('e1'), evt('e2')], 1);
    render(<DeviceActivityFeed deviceId="dev-1" collapsed onToggleCollapse={() => {}} />);
    const bar = await screen.findByTestId('activity-rail-collapsed');
    // 2 events + 1 active alert = 3 noteworthy items.
    expect(within(bar).getByText('3')).toBeInTheDocument();
  });

  it('shows the number of the Alerts tab, acknowledged alerts included and not cut at 50', async () => {
    mockFeed([evt('e1')], 73);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    expect(await screen.findByRole('link', { name: /^73 open alerts/ })).toHaveAttribute('href', '#alerts');
    const asked = fetchWithAuthMock.mock.calls.map(([url]) => String(url));
    expect(asked).toContain('/devices/dev-1/tab-counts');
    expect(asked.some((url) => url.includes('/alerts'))).toBe(false);
  });

  it('keeps the feed when the number of open alerts cannot be reached', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url.includes('/tab-counts')) throw new TypeError('network');
      return jsonResponse({ data: [evt('e1')] });
    });
    render(<DeviceActivityFeed deviceId="dev-1" />);
    expect(await screen.findByText('Ran script')).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load activity/)).toBeNull();
  });

  it('shows no alerts of the device before when the number of the next one cannot be read', async () => {
    mockFeed([evt('e1')], 4);
    const { rerender } = render(<DeviceActivityFeed deviceId="dev-1" />);
    await screen.findByRole('link', { name: /^4 open alerts/ });
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      url.includes('/events') ? jsonResponse({ data: [evt('e2')] }) : jsonResponse({}, false));
    rerender(<DeviceActivityFeed deviceId="dev-2" />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/dev-2/tab-counts', expect.anything()));
    await screen.findByText('Ran script');
    expect(screen.queryByRole('link', { name: /open alert/ })).toBeNull();
  });

  it('collapsed: clicking the bar fires onToggleCollapse to expand', async () => {
    mockFeed([evt('e1')]);
    const onToggleCollapse = vi.fn();
    render(<DeviceActivityFeed deviceId="dev-1" collapsed onToggleCollapse={onToggleCollapse} />);
    const bar = await screen.findByTestId('activity-rail-collapsed');
    await userEvent.click(bar);
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);
  });

  it('collapsed: shows a "0" count badge and appends the empty-state copy to aria-label when there is nothing to show (#3452)', async () => {
    // Without this, an empty device rendered a bare "Activity" rail —
    // indistinguishable from still-loading.
    mockFeed([]);
    render(<DeviceActivityFeed deviceId="dev-1" collapsed onToggleCollapse={() => {}} />);
    const bar = await screen.findByTestId('activity-rail-collapsed');

    await waitFor(() => expect(within(bar).getByTestId('activity-rail-count')).toBeInTheDocument());
    expect(within(bar).getByTestId('activity-rail-count')).toHaveTextContent('0');
    expect(bar).toHaveAttribute('aria-label', 'Activity, No recent actions on this device.');
  });

  it('collapsed: does NOT claim "no recent actions" when the load failed', async () => {
    // A failed first load leaves loading=false, itemCount=0 — identical to a
    // genuinely empty device unless `error` is checked. Announcing the empty
    // state there tells the tech something untrue about the endpoint, and the
    // expanded card carrying "Couldn't load / Retry" is lg:hidden while
    // collapsed (DeviceDetails defaults collapsed=true), so the rail is the
    // only thing they see.
    fetchWithAuthMock.mockImplementation(() => Promise.reject(new Error('network')));
    render(<DeviceActivityFeed deviceId="dev-1" collapsed onToggleCollapse={() => {}} />);
    const bar = await screen.findByTestId('activity-rail-collapsed');

    await waitFor(() =>
      expect(bar).toHaveAttribute('aria-label', "Activity, Couldn't load activity.")
    );
    expect(bar.getAttribute('aria-label')).not.toContain('No recent actions');
    // and no misleading muted "0"
    expect(within(bar).queryByTestId('activity-rail-count')).toBeNull();
  });

  it('collapsed: announces the item count when there are events but no active alerts (#3452)', async () => {
    // The badge is aria-hidden and an aria-label suppresses descendant text,
    // so without the count in the label this everyday state announced a bare
    // "Activity" and dropped the number entirely.
    mockFeed([evt('e1'), evt('e2')]);
    render(<DeviceActivityFeed deviceId="dev-1" collapsed onToggleCollapse={() => {}} />);
    const bar = await screen.findByTestId('activity-rail-collapsed');

    await waitFor(() =>
      expect(bar).toHaveAttribute('aria-label', 'Activity, 2 recent actions'),
    );
  });

  it('collapsed: uses the singular form for a single item (#3452)', async () => {
    mockFeed([evt('e1')]);
    render(<DeviceActivityFeed deviceId="dev-1" collapsed onToggleCollapse={() => {}} />);
    const bar = await screen.findByTestId('activity-rail-collapsed');

    await waitFor(() => expect(bar).toHaveAttribute('aria-label', 'Activity, 1 recent action'));
  });

  it('expanded: the header chevron fires onToggleCollapse to collapse', async () => {
    mockFeed([evt('e1')]);
    const onToggleCollapse = vi.fn();
    render(<DeviceActivityFeed deviceId="dev-1" onToggleCollapse={onToggleCollapse} />);
    expect(await screen.findByText('Ran script')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Collapse activity' }));
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);
  });

  it('shows an AI chip and a proposal link for an AI-authored script run', async () => {
    mockFeed([
      {
        id: 'e-ai-1',
        action: 'ai.script.executed',
        message: 'AI script run sent — host-1',
        result: 'dispatched',
        initiatedBy: 'ai',
        timestamp: '2026-09-11T00:00:00Z',
        actor: { type: 'user', name: 'Jane Tech', email: 'jane@example.com' },
        details: { proposalId: 'proposal-1' },
      },
    ]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    await waitFor(() => expect(screen.getByText('Requested a script run (with AI or a flow)')).toBeTruthy());

    expect(screen.getByText('AI')).toBeTruthy();
    const link = screen.getByRole('link', { name: /view proposal/i });
    expect(link.getAttribute('href')).toBe('/ai-script-proposals/proposal-1');
  });

  it('requests the ai.command. prefix so AI commands reach the Overview feed (#5022 W02)', async () => {
    mockFeed([]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const eventsCall = fetchWithAuthMock.mock.calls.find(([url]) => String(url).includes('/events'));
    expect(eventsCall).toBeDefined();
    const url = decodeURIComponent(String(eventsCall![0]));
    expect(url).toContain('ai.command.');
  });

  it('renders an ai.command.executed row with the AI initiator chip (#5022 W02)', async () => {
    mockFeed([
      {
        id: 'a1',
        action: 'ai.command.executed',
        message: 'AI command sent — host-1',
        result: 'dispatched',
        initiatedBy: 'ai',
        timestamp: new Date().toISOString(),
        actor: { type: 'ai_agent', name: 'AI Agent' },
      },
    ]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    expect(await screen.findByText('AI')).toBeInTheDocument();
  });

  it('renders no proposal link when details.proposalId is absent', async () => {
    mockFeed([
      {
        id: 'e-ai-2',
        action: 'ai.script.executed',
        message: 'AI script run sent — host-1',
        result: 'dispatched',
        initiatedBy: 'ai',
        timestamp: '2026-09-11T00:00:00Z',
      },
    ]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    await waitFor(() => expect(screen.getByText('Requested a script run (with AI or a flow)')).toBeTruthy());

    expect(screen.queryByRole('link', { name: /view proposal/i })).toBeNull();
  });
});
