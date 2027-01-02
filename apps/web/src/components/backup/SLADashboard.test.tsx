import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SLADashboard from './SLADashboard';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const EVENTS = '/backup/sla/events?';
/** A page of events; without a total, all there are. */
const eventPage = (data: unknown[] = [], total = data.length, state: string | null = null) =>
  makeJsonResponse({ data, pagination: { limit: 25, offset: 0, count: data.length, total }, ...(state && { state }) });

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

/** A list draws its rows a second time as cards for a phone. */
const configTable = async () => within(await screen.findByTestId('sla-configs-table'));
const eventTable = async () => within(await screen.findByTestId('sla-events-table'));

describe('SLADashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'organizations', action: '*' }] } as never });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/sla/dashboard') {
        return makeJsonResponse({ data: {} });
      }
      if (url === '/backup/sla/configs') return makeJsonResponse({ data: [] });
      if (url.startsWith(EVENTS)) return eventPage();
      return makeJsonResponse({});
    });
  });

  it('renders loading state', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));

    render(<SLADashboard />);

    expect(screen.getByText('Loading SLA data...')).toBeTruthy();
  });

  it('renders empty state when no configs exist', async () => {
    render(<SLADashboard />);

    await screen.findByText('No SLA configurations defined.');
    expect(screen.getByText('No breach events recorded.')).toBeTruthy();
  });

  it.each([
    ['the role may not write organizations', [{ resource: 'organizations', action: 'read' }], {}],
    ['the server refuses a user limited to sites', [{ resource: 'organizations', action: '*' }], { canWrite: false }],
  ])('offers no change of SLA rules when %s', async (_name, permissions, extra) => {
    useAuthStore.setState({ user: { id: 'u', permissions } as never });
    fetchMock.mockImplementation(async (input) => String(input).startsWith(EVENTS) ? eventPage() : makeJsonResponse(String(input) === '/backup/sla/configs'
      ? { data: [{ id: 'c-1', name: 'Gold', rpoTargetMinutes: 45, rtoTargetMinutes: 99, isActive: true, targetDevices: ['a'], targetGroups: [] }], ...extra }
      : { data: String(input).endsWith('dashboard') ? {} : [] }));
    render(<SLADashboard />);
    await (await configTable()).findByText('Gold');
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button', { name: /Edit|Add SLA Config/ })).toBeNull();
    expect((await configTable()).getByTestId('sla-config-active')).toHaveTextContent('Active');
  });

  it('says once that access is missing, without Retry, when the reads are refused', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'Forbidden' }, false, 403));
    render(<SLADashboard />);
    expect(await screen.findAllByText(/have permission/i)).toHaveLength(1);
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('renders alpha banner', async () => {
    render(<SLADashboard />);

    await screen.findByText('SLA Configurations');
    expect(screen.getByText(/Backup SLA monitoring is in early access/i)).toBeTruthy();
    expect(screen.getByTestId('maturity-badge-backup_sla').dataset.variant).toBe('banner');
  });

  it('renders targets and toggles active using the API field names', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'PATCH') return makeJsonResponse({ data: {} });
      if (url === '/backup/sla/configs') {
        return makeJsonResponse({ data: [{ id: 'c-1', name: 'Gold', rpoTargetMinutes: 45, rtoTargetMinutes: 99, isActive: true, targetDevices: ['a', 'b'], targetGroups: [] }] });
      }
      return makeJsonResponse({ data: url.endsWith('dashboard') ? {} : [] });
    });
    render(<SLADashboard />);
    await (await configTable()).findByText('Gold');
    expect((await configTable()).getByText(/45\s+min/)).toBeTruthy();
    expect((await configTable()).getByText(/99\s+min/)).toBeTruthy();
    expect((await configTable()).getByText('2 devices')).toBeTruthy();
    const toggle = (await configTable()).getByRole('switch', { name: 'Active: Gold' });
    fireEvent.click(toggle);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')!;
    expect(JSON.parse(String(patch[1]?.body))).toEqual({ isActive: false });
  });

  const mockDashboard = (data: Record<string, unknown>, configs: unknown[] = []) => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/sla/dashboard') return makeJsonResponse({ data });
      if (url === '/backup/sla/configs') return makeJsonResponse({ data: configs });
      return makeJsonResponse({ data: [] });
    });
  };

  it('shows Not measured, never 100% or 0 min, when the API reports null with no SLA configured (#12095)', async () => {
    mockDashboard({
      activeConfigs: 0, measuredConfigs: 0, unscopedConfigs: 0,
      compliancePercent: null, activeBreaches: 0, avgRpoMinutes: null, avgRtoMinutes: null,
    });
    render(<SLADashboard />);
    await screen.findByText('SLA Configurations');
    expect(screen.getByTestId('sla-compliance-value').textContent).toBe('Not measured');
    expect(screen.getByTestId('sla-avg-rpo-value').textContent).toBe('Not measured');
    expect(screen.getByTestId('sla-avg-rto-value').textContent).toBe('Not measured');
    expect(screen.getByTestId('sla-not-measured-prompt').textContent).toMatch(/No SLA configured/);
    expect(screen.queryByTestId('sla-unscoped-warning')).toBeNull();
    expect(screen.queryByText(/100\s*%/)).toBeNull();
    expect(screen.queryByText(/NaN|null/)).toBeNull();
  });

  it('warns when configs target nothing and still shows Not measured (#12335)', async () => {
    mockDashboard(
      {
        activeConfigs: 2, measuredConfigs: 0, unscopedConfigs: 2,
        compliancePercent: null, activeBreaches: 0, avgRpoMinutes: null, avgRtoMinutes: null,
      },
      [{ id: 'c-1', name: 'Hollow', rpoTargetMinutes: 60, rtoTargetMinutes: 120, isActive: true, targetDevices: [], targetGroups: [] }],
    );
    render(<SLADashboard />);
    const warning = await screen.findByTestId('sla-unscoped-warning');
    expect(warning.textContent).toMatch(/2 SLA config\(s\) target no devices or groups/);
    expect(screen.getByTestId('sla-compliance-value').textContent).toBe('Not measured');
    expect(screen.getByTestId('sla-not-measured-prompt').textContent).toMatch(/No active SLA config targets/);
    expect((await configTable()).getByText('No targets')).toBeTruthy();
  });

  it('renders real figures and no warning for a measured, fully targeted fleet', async () => {
    mockDashboard({
      activeConfigs: 3, measuredConfigs: 3, unscopedConfigs: 0,
      compliancePercent: 67, activeBreaches: 1, avgRpoMinutes: 15, avgRtoMinutes: 45,
    });
    render(<SLADashboard />);
    await screen.findByText('SLA Configurations');
    expect(screen.getByTestId('sla-compliance-value').textContent).toMatch(/67/);
    expect(screen.getByTestId('sla-avg-rpo-value').textContent).toMatch(/15\s+min/);
    expect(screen.getByTestId('sla-avg-rto-value').textContent).toMatch(/45\s+min/);
    expect(screen.queryByTestId('sla-unscoped-warning')).toBeNull();
    expect(screen.queryByTestId('sla-not-measured-prompt')).toBeNull();
  });

  it('does not claim "No SLA configured" when configs exist but the caller sees none measured (site ceiling)', async () => {
    mockDashboard(
      { activeConfigs: 0, measuredConfigs: 0, unscopedConfigs: 0, compliancePercent: null, activeBreaches: 0, avgRpoMinutes: null, avgRtoMinutes: null },
      [{ id: 'c-1', name: 'Gold', rpoTargetMinutes: 60, rtoTargetMinutes: 120, isActive: true, targetDevices: ['a'], targetGroups: [] }],
    );
    render(<SLADashboard />);
    await (await configTable()).findByText('Gold');
    expect(screen.getByTestId('sla-compliance-value').textContent).toBe('Not measured');
    expect(screen.queryByText(/No SLA configured/)).toBeNull();
  });

  it('shows Not measured, not 100%, for a targeted config the worker has not evaluated yet', async () => {
    mockDashboard(
      {
        activeConfigs: 1, measuredConfigs: 0, unscopedConfigs: 0, unevaluatedConfigs: 1,
        compliancePercent: null, activeBreaches: 0, avgRpoMinutes: null, avgRtoMinutes: null,
      },
      [{ id: 'c-1', name: 'Fresh', rpoTargetMinutes: 60, rtoTargetMinutes: 120, isActive: true, targetDevices: ['a'], targetGroups: [] }],
    );
    render(<SLADashboard />);
    await (await configTable()).findByText('Fresh');
    expect(screen.getByTestId('sla-compliance-value').textContent).toBe('Not measured');
    expect(screen.getByTestId('sla-avg-rpo-value').textContent).toBe('Not measured');
    expect(screen.queryByTestId('sla-unscoped-warning')).toBeNull();
    expect(screen.queryByText(/100\s*%/)).toBeNull();
  });
});

describe('SLADashboard failed reads (F2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const serve = (failing: string[], reject = false) =>
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (failing.some((part) => url.split('?')[0]!.endsWith(part))) {
        if (reject) throw new Error('Failed to fetch');
        return makeJsonResponse({ error: 'boom' }, false, 500);
      }
      if (url.endsWith('dashboard')) return makeJsonResponse({ data: { activeConfigs: 1, compliancePercent: 99, activeBreaches: 0 } });
      if (url.endsWith('configs')) return makeJsonResponse({ data: [{ id: 'c-1', name: 'Gold', rpoTargetMinutes: 1, rtoTargetMinutes: 1, isActive: true, targetDevices: ['a'] }] });
      return url.startsWith(EVENTS) ? eventPage() : makeJsonResponse({ data: [] });
    });

  it.each([false, true])('shows no zeros, no green check and no empty lists when every read failed (rejects: %s)', async (reject) => {
    serve(['dashboard', 'configs', 'events'], reject);
    render(<SLADashboard />);
    expect(await screen.findByTestId('sla-figures-error')).toBeTruthy();
    expect(screen.getByTestId('sla-configs-error')).toBeTruthy();
    expect(screen.getByTestId('sla-events-state-error')).toBeTruthy();
    for (const id of ['sla-compliance-value', 'sla-active-breaches-value', 'sla-avg-rpo-value', 'sla-avg-rto-value']) {
      expect(screen.getByTestId(id).textContent).toBe('--');
    }
    expect(screen.queryByText('No breach events recorded.')).toBeNull();
    expect(screen.queryByText('No SLA configurations defined.')).toBeNull();
    expect(screen.queryByTestId('sla-not-measured-prompt')).toBeNull();
  });

  it('fails only the part that could not be read, and Retry reads it again', async () => {
    serve(['events']);
    render(<SLADashboard />);
    const error = await screen.findByTestId('sla-events-state-error');
    expect((await configTable()).getByText('Gold')).toBeTruthy();
    expect(screen.getByTestId('sla-compliance-value').textContent).toMatch(/99/);
    serve([]);
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No breach events recorded.')).toBeTruthy();
    expect(screen.queryByTestId('sla-events-state-error')).toBeNull();
  });
});

describe('SLADashboard breach event device cell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const serve = (event: Record<string, unknown>) =>
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith(EVENTS)) {
        return eventPage([{ id: 'e-1', eventType: 'missed', detectedAt: '2026-04-01T00:00:00Z', resolvedAt: null, ...event }]);
      }
      return makeJsonResponse({ data: url.endsWith('dashboard') ? {} : [] });
    });

  it.each([
    ['Lab Device', 'Lab Device'],
    [null, 'abcdef12'],
  ])('links the device of an event (name %s)', async (deviceName, text) => {
    serve({ deviceId: 'abcdef1234567890', deviceName });
    render(<SLADashboard />);
    expect(await (await eventTable()).findByRole('link', { name: text })).toHaveAttribute('href', '/devices/abcdef1234567890');
  });

  it('shows the hostname under the device name (#14760)', async () => {
    serve({ deviceId: 'device-1', deviceName: 'Lab Device', deviceHostname: 'lab-01' });
    render(<SLADashboard />);
    await (await eventTable()).findByRole('link', { name: 'Lab Device' });
    expect((await eventTable()).getByText('lab-01')).toHaveAttribute('title', 'lab-01');
  });

  it.each([
    ['rpo_breach', 'RPO Breach'],
    ['rto_breach', 'RTO Breach'],
    ['missed_backup', 'Missed Backup'],
  ])('labels a worker %s event', async (eventType, label) => {
    serve({ eventType });
    render(<SLADashboard />);
    expect(await (await eventTable()).findByText(label)).toHaveAttribute('data-testid', `sla-event-${eventType}`);
  });

  it('keeps a held RPO breach active while seeding', async () => {
    serve({ eventType: 'rpo_breach', notificationHeld: true });
    render(<SLADashboard />);
    const badge = await (await eventTable()).findByTestId('sla-seeding');
    expect(badge).toHaveTextContent('Seeding (recovery point target not met)');
    expect((await eventTable()).getByTestId('sla-notification-held')).toHaveTextContent('Notification on hold');
    expect(badge.closest('tr')).toHaveTextContent('Active');
  });

  it.each([
    { notificationHeld: false, resolvedAt: null },
    { notificationHeld: true, resolvedAt: '2026-04-02T00:00:00Z' },
  ])('does not infer seeding for a released or resolved RPO breach %j', async (event) => {
    serve({ eventType: 'rpo_breach', ...event });
    render(<SLADashboard />);
    expect(await (await eventTable()).findByText('RPO Breach')).toBeInTheDocument();
    expect(screen.queryByTestId('sla-seeding')).toBeNull();
    expect(screen.queryByTestId('sla-notification-held')).toBeNull();
  });

  it('keeps the placeholder as plain text when the event has no device', async () => {
    serve({ deviceId: null, deviceName: null });
    render(<SLADashboard />);
    expect(await (await eventTable()).findAllByText('Not reported')).not.toHaveLength(0);
    expect(screen.queryByTestId('device-record-link')).toBeNull();
  });

  it.each([
    [{ targetDevices: ['d1', 'd2'], targetGroups: ['g1'] }, ['2 devices', '1 device group']],
    [{ targetDevices: ['d1'], targetGroups: [] }, ['1 device']],
    [{ targetDevices: null, targetGroups: ['g1', 'g2'] }, ['2 device groups']],
  ])('says every device and group a target covers, also when they cannot be named (F47)', async (targets, texts) => {
    fetchMock.mockImplementation(async (input) => String(input).startsWith(EVENTS) ? eventPage() : makeJsonResponse(String(input) === '/backup/sla/configs'
      ? { data: [{ id: 'c1', name: 'Gold', rpoTargetMinutes: 60, rtoTargetMinutes: 120, isActive: true, ...targets }] }
      : { data: {} }));
    render(<SLADashboard />);
    const cell = await (await configTable()).findByTestId('sla-config-targets');
    expect([...cell.children].map((line) => line.textContent)).toEqual(texts);
  });

  it('names the first devices and groups of a target, and counts the rest (F47)', async () => {
    const ids = ['d1', 'd2', 'd3', 'd4', 'd5'];
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/sla/configs') {
        return makeJsonResponse({ data: [
          { id: 'c1', name: 'Gold', rpoTargetMinutes: 60, rtoTargetMinutes: 120, isActive: true, targetDevices: ids, targetGroups: ['g1'] },
          // One that this person cannot see is counted, not left out.
          { id: 'c2', name: 'Silver', rpoTargetMinutes: 60, rtoTargetMinutes: 120, isActive: true, targetDevices: ['d1', 'gone'], targetGroups: [] },
        ] });
      }
      if (url === '/device-groups') return makeJsonResponse({ data: [{ id: 'g1', name: 'Servers' }, { id: 'g2', name: 'Laptops' }] });
      if (url.startsWith('/devices/options?')) {
        const wanted = ids.filter((id) => decodeURIComponent(url).includes(id));
        return makeJsonResponse({
          data: ['other', ...wanted].map((id) => ({ id, hostname: `host-${id}`, displayName: id === 'd1' ? 'Accounts' : null, osType: 'windows', status: 'online', siteId: null, siteName: null })),
          page: { nextCursor: null, returned: 1, total: 6, hasMore: false, observedAt: '' },
        });
      }
      return url.startsWith(EVENTS) ? eventPage() : makeJsonResponse({ data: {} });
    });
    render(<SLADashboard />);
    const lines = () => within(screen.getByTestId('sla-configs-table')).getAllByTestId('sla-config-targets').map((cell) => [...cell.children].map((line) => line.textContent));
    await waitFor(() => expect(lines()).toEqual([
      ['Devices: Accounts, host-d2, host-d3 and 2 more', 'Device groups: Servers'],
      ['Devices: Accounts and 1 more'],
    ]));
  });
});

describe('SLADashboard breach event pages (F34)', () => {
  const all = Array.from({ length: 130 }, (_, i) => ({
    id: `e-${i}`, deviceId: `d-${i}`, deviceName: `PC ${i}`, eventType: 'rpo_breach', detectedAt: '2026-04-01T00:00:00Z', resolvedAt: null,
  }));
  /** Offsets whose read fails. */
  let failing: number[];
  let events: typeof all;
  const eventReads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/backup/sla/events'));
  const list = () => within(screen.getByTestId('sla-events-table'));
  const shown = async (name: string) => expect(await screen.findByTestId('sla-events-table').then((table) => within(table).findByText(name))).toBeInTheDocument();
  const range = () => screen.getByTestId('sla-events-pager-range').textContent;

  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'organizations', action: '*' }] } as never });
    window.location.hash = '#sla';
    localStorage.clear();
    failing = [];
    events = all;
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://x');
      if (url.pathname === '/backup/sla/configs') {
        return makeJsonResponse({ data: [{ id: 'c-1', name: 'Gold', rpoTargetMinutes: 1, rtoTargetMinutes: 1, isActive: true, targetDevices: [], targetGroups: [] }] });
      }
      if (url.pathname !== '/backup/sla/events') return makeJsonResponse({ data: {} });
      const offset = Number(url.searchParams.get('offset'));
      if (failing.includes(offset)) return makeJsonResponse({ error: 'boom' }, false, 500);
      return eventPage(events.slice(offset, offset + Number(url.searchParams.get('limit'))), events.length, url.searchParams.get('state'));
    });
  });

  it('says how many events there are, reads the next ones on demand, and keeps the page for a reload', async () => {
    const { unmount } = render(<SLADashboard />);
    await shown('PC 0');
    expect(range()).toBe('1–50 of 130');
    expect(list().queryByText('PC 50')).toBeNull();

    fireEvent.click(screen.getByTestId('sla-events-pager-next'));
    await shown('PC 50');
    expect(range()).toBe('51–100 of 130');
    expect(list().queryByText('PC 0')).toBeNull();
    expect(eventReads()).toEqual(['/backup/sla/events?limit=50&offset=0', '/backup/sla/events?limit=50&offset=50']);
    unmount();

    render(<SLADashboard />);
    await shown('PC 50');
    expect(range()).toBe('51–100 of 130');
  });

  it('starts at the first page again when the page size changes', async () => {
    render(<SLADashboard />);
    await shown('PC 0');
    fireEvent.click(screen.getByTestId('sla-events-pager-next'));
    await shown('PC 50');
    fireEvent.change(screen.getByTestId('sla-events-pager-size'), { target: { value: '100' } });
    await shown('PC 0');
    expect(range()).toBe('1–100 of 130');
    expect(eventReads().at(-1)).toBe('/backup/sla/events?limit=100&offset=0');
  });

  it('says that a further page could not be read, leaves the rest of the tab, and Retry reads it', async () => {
    failing = [50];
    render(<SLADashboard />);
    await shown('PC 0');
    fireEvent.click(screen.getByTestId('sla-events-pager-next'));
    const retry = await screen.findByTestId('sla-events-state-retry');
    expect(screen.queryByText('PC 0')).toBeNull();
    expect(screen.queryByText('No breach events recorded.')).toBeNull();
    expect(within(screen.getByTestId('sla-configs-table')).getByText('Gold')).toBeTruthy();

    failing = [];
    fireEvent.click(retry);
    await shown('PC 50');
  });

  it('goes to the last page when the list became shorter, and never calls it empty', async () => {
    render(<SLADashboard />);
    await shown('PC 0');
    events = all.slice(0, 60);
    fireEvent.click(screen.getByTestId('sla-events-pager-last'));
    await shown('PC 59');
    expect(range()).toBe('51–60 of 60');
    expect(screen.queryByText('No breach events recorded.')).toBeNull();
  });

  describe('the events behind "Active Breaches"', () => {
    const resolvedAt = '2026-04-02T00:00:00Z';
    beforeEach(() => {
      // Every third of 130 is resolved: 44, which leaves 86.
      const stored = all.map((event, i) => (i % 3 === 0 ? { ...event, resolvedAt } : event));
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const url = new URL(String(input), 'http://x');
        if (url.pathname === '/backup/sla/dashboard') return makeJsonResponse({ data: { activeBreaches: stored.filter((e) => !e.resolvedAt).length } });
        const state = url.searchParams.get('state');
        events = stored.filter((e) => !state || (state === 'open') === !e.resolvedAt) as typeof all;
        return answer(input, init);
      });
    });

    it('the number opens the list with as many rows as it says, and a reload keeps them', async () => {
      const { unmount } = render(<SLADashboard />);
      await shown('PC 0');
      const link = screen.getByRole('link', { name: '86 active breaches: show them' });
      expect(link).toHaveTextContent(/^86$/);
      fireEvent.click(link);
      await waitFor(() => expect(range()).toBe('1–50 of 86'));
      expect(list().queryByText('PC 0')).toBeNull();
      expect(screen.getByTestId('sla-events-filter-active')).toHaveTextContent(/Active/);
      expect(window.location.hash).toMatch(/^#sla&.*events\.filters=/);
      unmount();

      render(<SLADashboard />);
      await waitFor(() => expect(range()).toBe('1–50 of 86'));
      expect(eventReads().at(-1)).toBe('/backup/sla/events?limit=50&offset=0&state=open');
    });

    it('the number leaves the list of configurations as it was, and starts at the first page of the events', async () => {
      window.location.hash = '#sla&slas.sort=name.desc&events.page=3&events.size=25';
      render(<SLADashboard />);
      fireEvent.click(await screen.findByRole('link', { name: '86 active breaches: show them' }));
      await waitFor(() => expect(range()).toBe('1–25 of 86'));
      expect(window.location.hash).toMatch(/^#sla&/);
      for (const kept of ['slas.sort=name.desc', 'events.size=25', 'events.filters=']) expect(window.location.hash).toContain(kept);
      expect(window.location.hash).not.toContain('events.page');
    });

    it('the number moves the focus to the heading of the events', async () => {
      render(<SLADashboard />);
      const link = await screen.findByRole('link', { name: '86 active breaches: show them' });
      fireEvent.click(link);
      expect(screen.getByRole('heading', { name: 'Breach Events' })).toHaveFocus();
      // A second click changes nothing in the address, and still leads there.
      link.focus();
      fireEvent.click(link);
      expect(screen.getByRole('heading', { name: 'Breach Events' })).toHaveFocus();
    });

    it('leaves a click for another tab to the browser', async () => {
      render(<SLADashboard />);
      const link = await screen.findByRole('link', { name: '86 active breaches: show them' });
      // The test browser would follow the link in place.
      window.addEventListener('click', (event) => event.preventDefault(), { once: true });
      fireEvent.click(link, { ctrlKey: true });
      expect(window.location.hash).not.toContain('events.filters');
      expect(screen.getByRole('heading', { name: 'Breach Events' })).not.toHaveFocus();
    });

    it('asks an older server for no state until somebody filters by it', async () => {
      render(<SLADashboard />);
      await shown('PC 0');
      expect(eventReads().some((url) => url.includes('state'))).toBe(false);
      fireEvent.click(within(screen.getByTestId('sla-events-filter')).getByRole('button', { name: 'Resolved' }));
      await waitFor(() => expect(range()).toBe('1–44 of 44'));
    });

    it('shows an error, and not every event as an active one, when an older server leaves the filter out', async () => {
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((input, init) => answer(String(input).replace(/&state=\w+/, ''), init));
      render(<SLADashboard />);
      await shown('PC 0');
      fireEvent.click(screen.getByRole('link', { name: '86 active breaches: show them' }));
      expect(await screen.findByTestId('sla-events-state-error')).toBeInTheDocument();
      expect(screen.queryByText('PC 0')).toBeNull();
    });

    it('shows that error, and no wrong total, also when every event on the page is of the state that was asked for', async () => {
      // 130 events, 110 of them active: the newest page holds active ones only, and the older server counts all.
      const active = all.map((event, i) => (i < 110 ? event : { ...event, resolvedAt }));
      fetchMock.mockImplementation(async (input) => {
        const url = new URL(String(input), 'http://x');
        if (url.pathname === '/backup/sla/dashboard') return makeJsonResponse({ data: { activeBreaches: 110 } });
        if (url.pathname === '/backup/sla/configs') return makeJsonResponse({ data: [] });
        return eventPage(active.slice(0, 50), active.length);
      });
      render(<SLADashboard />);
      await shown('PC 0');
      fireEvent.click(screen.getByRole('link', { name: '110 active breaches: show them' }));
      expect(await screen.findByTestId('sla-events-state-error')).toBeInTheDocument();
      expect(screen.queryByText('PC 0')).toBeNull();
      expect(screen.queryByText(/of 130/)).toBeNull();
    });

    it('does not say that nothing was ever recorded when only the filter finds nothing', async () => {
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (String(input).includes('state=') ? eventPage([], 0, 'resolved') : answer(input, init)));
      render(<SLADashboard />);
      await shown('PC 0');
      fireEvent.click(within(screen.getByTestId('sla-events-filter')).getByRole('button', { name: 'Resolved' }));
      await waitFor(() => expect(list).toThrow());
      expect(screen.queryByText('No breach events recorded.')).toBeNull();
      expect(screen.getByTestId('sla-events')).toHaveTextContent(/filter/i);
    });
  });

  it('links no number that is 0 or unknown', async () => {
    render(<SLADashboard />);
    await shown('PC 0');
    expect(screen.getByTestId('sla-active-breaches-value')).toHaveTextContent('0');
    expect(within(screen.getByTestId('sla-active-breaches-value')).queryByRole('link')).toBeNull();
  });

  it('calls an answer without a total a failed read, not the whole list', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith(EVENTS) ? makeJsonResponse({ data: all.slice(0, 5) }) : answer(input, init)));
    render(<SLADashboard />);
    expect(await screen.findByTestId('sla-events-state-error')).toBeInTheDocument();
    expect(screen.queryByText('PC 0')).toBeNull();
  });

  it('reads the page on screen again after an SLA configuration was switched, and says what happened', async () => {
    render(<SLADashboard />);
    await shown('PC 0');
    fireEvent.click(screen.getByTestId('sla-events-pager-next'));
    await shown('PC 50');
    fireEvent.click(within(screen.getByTestId('sla-configs-table')).getByRole('switch', { name: 'Active: Gold' }));
    await waitFor(() => expect(eventReads()).toHaveLength(3));
    expect(eventReads().at(-1)).toBe('/backup/sla/events?limit=50&offset=50');
    await shown('PC 50');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'SLA configuration "Gold" is inactive. It is no longer measured.' }));
  });
});

describe('SLADashboard configurations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '#sla';
    useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'organizations', action: '*' }, { resource: 'devices', action: 'read' }] } as never });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/sla/configs') return makeJsonResponse({ data: [
        { id: 'c1', name: 'Gold', rpoTargetMinutes: 60, rtoTargetMinutes: 120, isActive: true, targetDevices: ['d1', 'd2'], targetGroups: [] },
        { id: 'c2', name: 'Bronze', rpoTargetMinutes: 15, rtoTargetMinutes: 30, isActive: false, targetDevices: [], targetGroups: [] },
      ] });
      if (url.startsWith('/devices/options?')) return makeJsonResponse({
        data: [{ id: 'd1', hostname: 'srv-1', displayName: 'Accounts', osType: 'windows', status: 'online', siteId: null, siteName: null }],
        page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' },
      });
      return url.startsWith(EVENTS) ? eventPage() : makeJsonResponse({ data: {} });
    });
  });
  it('leads from a target to its device', async () => {
    render(<SLADashboard />);
    const link = await (await configTable()).findByRole('link', { name: 'Accounts' });
    expect(link).toHaveAttribute('href', '/devices/d1');
    expect(link.closest('p')).toHaveTextContent('Devices: Accounts and 1 more');
  });

  it('sorts by a target', async () => {
    render(<SLADashboard />);
    fireEvent.click((await configTable()).getByRole('button', { name: /RPO Target/ }));
    const names = (await configTable()).getAllByTestId('sla-config-active').map((cell) => within(cell).getByRole('switch').getAttribute('aria-label'));
    expect(names).toEqual(['Active: Bronze', 'Active: Gold']);
  });

  it('opens the form of the configuration whose Edit was pressed', async () => {
    render(<SLADashboard />);
    fireEvent.click((await configTable()).getByRole('button', { name: 'Edit: Bronze' }));
    expect(await screen.findByDisplayValue('Bronze')).toBeInTheDocument();
  });

  it('opens the same form again after a reload, and forgets it when it is closed', async () => {
    const { unmount } = render(<SLADashboard />);
    fireEvent.click((await configTable()).getByRole('button', { name: 'Edit: Bronze' }));
    await waitFor(() => expect(window.location.hash).toContain('sla=c2'));
    unmount();
    render(<SLADashboard />);
    expect(await screen.findByDisplayValue('Bronze')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!);
    await waitFor(() => expect(screen.queryByDisplayValue('Bronze')).toBeNull());
    expect(window.location.hash).not.toContain('sla=');
  });

  it('says that the configuration of a link is not there', async () => {
    window.location.hash = '#sla&sla=gone';
    render(<SLADashboard />);
    expect(await screen.findByTestId('sla-linked-config-not-found')).toHaveTextContent('The SLA configuration of this link was not found');
    expect(window.location.hash).not.toContain('gone');
  });

  it('opens no form from a link for a person who may not change it', async () => {
    useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'organizations', action: 'read' }] } as never });
    window.location.hash = '#sla&sla=c2';
    render(<SLADashboard />);
    await (await configTable()).findByText('Bronze');
    expect(screen.queryByDisplayValue('Bronze')).toBeNull();
  });
});
