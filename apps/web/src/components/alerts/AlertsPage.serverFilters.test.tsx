/**
 * #12324 — every Alerts-page filter goes to GET /alerts, and the page shows
 * what the server returned. The page used to fetch the newest 50 alerts and
 * filter them in the browser, so in the All-organizations view a device's
 * current alerts could sit behind newer alerts from other orgs and never show.
 *
 * These tests are fetch-mocked, so they prove the WIRE (which params go out,
 * which response fields are read). That the API applies them is proved in
 * apps/api/src/__tests__/integration/alertsListServerFilters.integration.test.ts.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { fetchWithAuth } from '../../stores/auth';
import type { FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { parseAlertsHash } from './alertsHash';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  fetchAndApplyPreferences: vi.fn(async () => h.readPermissions?.()),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const h = vi.hoisted(() => ({ granted: null as string[] | null, known: true, orgsLoaded: true, readPermissions: null as (() => Promise<void>) | null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: h.known ? [] : undefined, can: (r: string, a: string) => h.known && (h.granted === null || h.granted.includes(`${r}:${a}`)) }),
  hasPermission: () => true,
}));

const DEVICE_FILTER = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: 'target-host' }] };
const HOST = { field: 'device.hostname', operator: 'equals', value: 'target-host' };
const link = (...conditions: unknown[]) => `#filters=${encodeListFilter({ operator: 'AND', conditions } as FilterConditionGroup)}`;
/** The URL as Back or a link moves it. */
const openHash = (hash: string) => act(() => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
const applyDeviceFilter = () => openHash(link(HOST));
/** Add filter → field → (value) → Apply, in the bar. */
const addFilter = (field: string) => {
  fireEvent.click(screen.getByTestId('alert-filter-add'));
  fireEvent.click(screen.getByTestId(`alert-filter-field-${field}`));
};

// All-organizations view by default (no current org, fleet toggle on); a test
// can pin one org instead.
const ORG_A = 'aaaaaaaa-1111-4222-8333-444455556666';
const ORG_B = 'bbbbbbbb-1111-4222-8333-444455556666';
let mockCurrentOrgId: string | null = null;
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ orgScope: mockCurrentOrgId ? 'current' : 'all', currentOrgId: mockCurrentOrgId, allOrgs: !mockCurrentOrgId && h.orgsLoaded, error: null, organizationsLoaded: h.orgsLoaded, organizations: [{ id: ORG_B, name: 'Org B' }, { id: ORG_A, name: 'Org A' }] }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const alertRow = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, title, message: `${title} message`, severity: 'low', status: 'active',
  deviceId: `device-${id}`, deviceHostname: `host-${id}`, orgId: 'org-a', orgName: 'Org A',
  triggeredAt: new Date().toISOString(), ...extra,
});

const NOISE = Array.from({ length: 25 }, (_, i) => alertRow(`noise-${i}`, `Noise ${i}`));
const TARGET = alertRow('target', 'Disk almost full', {
  severity: 'critical', deviceId: 'target-device', deviceHostname: 'target-host', orgId: 'org-b', orgName: 'Org B',
  triggeredAt: new Date(Date.now() - 48 * 3600 * 1000).toISOString(),
});

function alertsCalls(): URLSearchParams[] {
  return fetchMock.mock.calls
    .map(([url, init]) => ({ url: String(url), method: (init as RequestInit | undefined)?.method ?? 'GET' }))
    .filter(({ url, method }) => method === 'GET' && url.startsWith('/alerts?'))
    .map(({ url }) => new URLSearchParams(url.slice('/alerts?'.length)));
}
const lastAlertsCall = () => alertsCalls().at(-1)!;

type Handler = (params: URLSearchParams) => { data: unknown[]; total: number } | Response;
function mockApi(handler: Handler, summary: unknown = { openBySeverity: { critical: 7, high: 0, medium: 2, low: 40, info: 0 } }) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url.startsWith('/alerts?')) {
      const params = new URLSearchParams(url.slice('/alerts?'.length));
      const result = handler(params);
      if (result instanceof Object && 'ok' in result) return result as Response;
      const { data, total } = result as { data: unknown[]; total: number };
      return json({ data, pagination: { page: Number(params.get('page') ?? 1), limit: Number(params.get('limit') ?? 50), total } });
    }
    if (method === 'GET' && url === '/alerts/summary') return json(summary);
    if (url === '/filters/preview') throw new Error('the page must not resolve the device filter itself any more');
    return json({ data: [] });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  mockCurrentOrgId = null;
  h.granted = null;
  h.known = true;
  h.orgsLoaded = true;
  h.readPermissions = null;
});

describe('AlertsPage server-side filters (#12324)', () => {
  it('sends the device filter to GET /alerts and shows the older alert the server returns', async () => {
    mockApi((params) => params.get('deviceFilter')
      ? { data: [TARGET], total: 1 }
      : { data: NOISE, total: 60 });
    render(<AlertsPage />);
    await screen.findByText('Noise 0');

    applyDeviceFilter();

    expect(await screen.findByText('Disk almost full')).toBeInTheDocument();
    expect(screen.queryByText('Noise 0')).not.toBeInTheDocument();
    expect(JSON.parse(lastAlertsCall().get('deviceFilter')!)).toEqual(DEVICE_FILTER);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/filters/preview')).toBe(false);
    expect(screen.getByTestId('alert-list-count')).toHaveAttribute('data-total', '1');
  });

  it('asks for one page of 25 and pages with the server total', async () => {
    mockApi((params) => ({
      data: params.get('page') === '2' ? [alertRow('p2', 'Second page row')] : NOISE,
      total: 26,
    }));
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    expect(lastAlertsCall().get('limit')).toBe('25');
    expect(lastAlertsCall().get('page')).toBe('1');
    // "All Status" leaves status to the server, whose default hides dismissed.
    expect(lastAlertsCall().has('status')).toBe(false);
    expect(screen.getByTestId('alert-list-count')).toHaveAttribute('data-total', '26');
    expect(screen.getByText(/1–25 of 26/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));

    expect(await screen.findByText('Second page row')).toBeInTheDocument();
    expect(lastAlertsCall().get('page')).toBe('2');
    expect(screen.getByText(/26–26 of 26/)).toBeInTheDocument();
  });

  it('sends status, severity, date range and a debounced search, resetting to page 1', async () => {
    window.location.hash = '#severity=critical,high';
    mockApi((params) => ({
      data: params.get('status') === 'resolved' ? [alertRow('r', 'Resolved row', { status: 'resolved' })] : NOISE,
      total: 30,
    }));
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    await waitFor(() => expect(lastAlertsCall().get('severity')).toBe('critical,high'));

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(lastAlertsCall().get('page')).toBe('2'));

    openHash('#severity=critical,high&status=resolved');
    expect(await screen.findByText('Resolved row')).toBeInTheDocument();
    expect(lastAlertsCall().get('status')).toBe('resolved');
    expect(lastAlertsCall().get('page')).toBe('1');

    const before = Date.now();
    addFilter('triggeredAt');
    await waitFor(() => expect(lastAlertsCall().has('startDate')).toBe(true));
    const startDate = Date.parse(lastAlertsCall().get('startDate')!);
    expect(Math.abs(before - 7 * 24 * 3600 * 1000 - startDate)).toBeLessThan(5000);

    const callsBeforeSearch = alertsCalls().length;
    fireEvent.change(screen.getByPlaceholderText('Search alerts'), { target: { value: 'disk' } });
    // Debounced: typing does not refetch on every keystroke.
    expect(alertsCalls().length).toBe(callsBeforeSearch);
    await waitFor(() => expect(lastAlertsCall().get('search')).toBe('disk'));
  });

  it('keeps the filters on screen when a filtered page is empty instead of claiming all clear', async () => {
    mockApi((params) => params.get('deviceFilter') ? { data: [], total: 0 } : { data: NOISE, total: 60 });
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    applyDeviceFilter();
    expect(await screen.findByText('No alerts match your filters.')).toBeInTheDocument();
    expect(screen.queryByText('All clear')).not.toBeInTheDocument();
    expect(screen.getByTestId('alert-filter-chip-device.hostname')).toBeInTheDocument();
  });

  it('a failed filtered fetch hides the previous rows, blocks actions and retries', async () => {
    let fail = true;
    mockApi((params) => {
      if (params.get('deviceFilter')) return fail ? json({ error: 'nope' }, false, 503) : { data: [TARGET], total: 1 };
      return { data: NOISE, total: 60 };
    });
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    applyDeviceFilter();
    await screen.findByTestId('alert-device-filter-error');
    expect(screen.queryByText('Noise 0')).not.toBeInTheDocument();
    fail = false;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(await screen.findByText('Disk almost full')).toBeInTheDocument();
  });

  it('a #<alertId> link to an alert that is not on the loaded page opens it by id', async () => {
    const OLD_ID = '9a8b7c6d-1111-4222-8333-444455556666';
    window.location.hash = OLD_ID;
    mockApi(() => ({ data: NOISE, total: 60 }));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === `/alerts/${OLD_ID}`) {
        return json({ ...alertRow(OLD_ID, 'Old linked alert'), id: OLD_ID, device: { hostname: 'old-host' }, notifications: [] });
      }
      return base(input, init);
    });
    render(<AlertsPage />);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Old linked alert');
  });

  it('with one org selected, a #<alertId> link to another org\'s alert does not open it', async () => {
    mockCurrentOrgId = 'org-a';
    const OTHER_ID = '7b6a5c4d-1111-4222-8333-444455556666';
    window.location.hash = OTHER_ID;
    mockApi(() => ({ data: NOISE, total: 60 }));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === `/alerts/${OTHER_ID}`) {
        return json({ ...alertRow(OTHER_ID, 'Other org alert'), id: OTHER_ID, orgId: 'org-b', notifications: [] });
      }
      return base(input, init);
    });
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === `/alerts/${OTHER_ID}`)).toBe(true));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a failed filtered fetch without a device filter offers a retry', async () => {
    let fail = true;
    mockApi((params) => {
      if (params.get('status') === 'resolved') {
        return fail ? json({ error: 'nope' }, false, 503) : { data: [alertRow('r', 'Resolved row', { status: 'resolved' })], total: 1 };
      }
      return { data: NOISE, total: 60 };
    });
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    openHash('#status=resolved');
    const retry = await screen.findByTestId('alert-list-fetch-error');
    expect(screen.queryByText('Noise 0')).not.toBeInTheDocument();
    fail = false;
    await act(async () => { fireEvent.click(within(retry).getByRole('button')); });
    expect(await screen.findByText('Resolved row')).toBeInTheDocument();
  });

  it('a page past the end (its rows were just closed) moves back to the last page', async () => {
    let shrunk = false;
    mockApi((params) => {
      if (params.get('page') === '2') return shrunk ? { data: [], total: 25 } : { data: [alertRow('p2', 'Second page row')], total: 26 };
      return { data: NOISE, total: shrunk ? 25 : 26 };
    });
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    shrunk = true;
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    // Page 2 came back empty with 25 total: the page settles on page 1.
    await waitFor(() => expect(lastAlertsCall().get('page')).toBe('1'));
    expect(await screen.findByText('Noise 0')).toBeInTheDocument();
    const pages = alertsCalls().map((p) => p.get('page'));
    expect(pages.filter((p) => p === '2')).toHaveLength(1);
  });

  it('keeps the page and the page size in the address, and reads them from it', async () => {
    window.location.hash = '#page=2&size=10';
    mockApi((params) => ({ data: [alertRow(`p${params.get('page')}`, `Page ${params.get('page')} row`)], total: 26 }));
    const { unmount } = render(<AlertsPage />);
    await screen.findByText('Page 2 row');
    expect(alertsCalls().map((p) => [p.get('page'), p.get('limit')])).toEqual([['2', '10']]);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('Page 3 row');
    expect(window.location.hash).toBe('#page=3&size=10');
    unmount(); // a reload, or Back from an alert
    render(<AlertsPage />);
    expect(await screen.findByText('Page 3 row')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Rows per page'), { target: { value: '50' } });
    await waitFor(() => expect(lastAlertsCall().get('limit')).toBe('50'));
    expect(lastAlertsCall().get('page')).toBe('1');
    expect(window.location.hash).toBe('#size=50');
  });

  it('a page named by a link survives the scope that is only found out on load, and a changed filter drops it', async () => {
    window.location.hash = '#page=2';
    h.orgsLoaded = false;
    mockApi(() => ({ data: [TARGET], total: 60 }));
    const { rerender } = render(<AlertsPage />);
    mockCurrentOrgId = 'org-a';
    h.orgsLoaded = true;
    rerender(<AlertsPage />);
    await screen.findByText('Disk almost full');
    expect(alertsCalls().map((p) => p.get('page'))).toEqual(['2']);
    fireEvent.click(screen.getByTestId('alert-filter-quick-critical'));
    await waitFor(() => expect(lastAlertsCall().get('severity')).toBe('critical'));
    expect(alertsCalls().filter((p) => p.has('severity')).every((p) => p.get('page') === '1')).toBe(true);
    expect(window.location.hash).not.toContain('page=');
  });

  it('says so when the numbers cannot be read, and reads them again', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }), { nothing: true });
    render(<AlertsPage />);
    const failed = await screen.findByTestId('alerts-summary-failed');
    expect(failed).toHaveTextContent('The number of alerts could not be read.');
    mockApi(() => ({ data: NOISE, total: 60 }));
    fireEvent.click(within(failed).getByRole('button'));
    expect(await screen.findByText('Active and acknowledged alerts')).toBeInTheDocument();
    expect(screen.queryByTestId('alerts-summary-failed')).toBeNull();
  });

  it('switching scope starts the list at page 1 without fetching the old page in the new scope', async () => {
    mockApi((params) => ({ data: params.get('page') === '2' ? [alertRow('p2', 'Second page row')] : NOISE, total: 26 }));
    const { rerender } = render(<AlertsPage />);
    await screen.findByText('Noise 0');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('Second page row');
    const before = alertsCalls().length;
    mockCurrentOrgId = 'org-a';
    rerender(<AlertsPage />);
    await screen.findByText('Noise 0');
    const after = alertsCalls().slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((p) => p.get('page') === '1')).toBe(true);
    expect(window.location.hash).not.toContain('page=');
  });

  it('reads the summary strip from /alerts/summary, not from the loaded page', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    // 25 low rows are loaded, but the strip shows the server's 40 open lows.
    expect(await screen.findByText('40')).toBeInTheDocument();
    expect(screen.getByText('7')).toBeInTheDocument();
  });

  it('search, status and time range survive a reload', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    const first = render(<AlertsPage />);
    await screen.findByText('Noise 0');
    fireEvent.click(screen.getByTestId('alert-filter-quick-active'));
    addFilter('triggeredAt');
    const box = screen.getByTestId('alert-filter-search');
    fireEvent.change(box, { target: { value: 'disk' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(lastAlertsCall().get('search')).toBe('disk'));
    first.unmount();

    const before = alertsCalls().length;
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    const again = alertsCalls().slice(before);
    // One request, with everything in it: the list is never read without the filter first.
    expect(again).toHaveLength(1);
    expect(again[0]!.get('status')).toBe('active');
    expect(again[0]!.has('startDate')).toBe(true);
    expect(again[0]!.get('search')).toBe('disk');
    expect(screen.getByTestId('alert-filter-search')).toHaveValue('disk');
  });

  it('hides AI-flagged noise with one click, and sends it as before', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    fireEvent.click(screen.getByTestId('alert-filter-quick-ai-noise'));
    await waitFor(() => expect(lastAlertsCall().get('hideAiNoise')).toBe('true'));
    expect(screen.getByTestId('alert-filter-chip-aiNoise')).toHaveTextContent('Hide AI-flagged noise');
    // From Add filter too: the picker's text is kept as the same value.
    fireEvent.click(screen.getByTestId('alert-filter-quick-ai-noise'));
    await waitFor(() => expect(lastAlertsCall().has('hideAiNoise')).toBe(false));
    addFilter('aiNoise');
    await waitFor(() => expect(lastAlertsCall().get('hideAiNoise')).toBe('true'));
    expect(parseAlertsHash(window.location.hash).filter?.conditions).toEqual([{ field: 'aiNoise', operator: 'equals', value: false }]);
  });

  it('says that dismissed alerts are hidden until a status is chosen', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    expect(screen.getByTestId('alert-filter-default-status')).toHaveTextContent('Dismissed alerts are hidden');
    fireEvent.click(screen.getByTestId('alert-filter-quick-active'));
    expect(screen.queryByTestId('alert-filter-default-status')).toBeNull();
    await waitFor(() => expect(lastAlertsCall().get('status')).toBe('active'));
  });

  it('offers no device field or Groups without devices.read', async () => {
    h.granted = ['alerts:read'];
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    expect(screen.queryByTestId('device-group-menu-button')).toBeNull();
    fireEvent.click(screen.getByTestId('alert-filter-add'));
    expect(screen.getByTestId('alert-filter-field-status')).toBeInTheDocument();
    expect(screen.queryByTestId('alert-filter-field-deviceId')).toBeNull();
    expect(document.querySelector('[data-testid^="alert-filter-field-device."]')).toBeNull();
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => /device-groups|custom-fields|\/filters/.test(url))).toEqual([]);
  });

  it('offers device fields and Groups with devices.read', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    expect(screen.getByTestId('device-group-menu-button')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('alert-filter-add'));
    expect(screen.getByTestId('alert-filter-field-deviceId')).toBeInTheDocument();
    expect(screen.getByTestId('alert-filter-field-device.hostname')).toBeInTheDocument();
  });

  it.each([
    ['a device condition', HOST],
    ['a device id', { field: 'deviceId', operator: 'equals', value: '9a8b7c6d-1111-4222-8333-444455556666' }],
  ])('a device link opened without devices.read holds the list: %s', async (_name, condition) => {
    h.granted = ['alerts:read'];
    window.location.hash = link(condition, { field: 'status', operator: 'equals', value: 'active' });
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    const held = await screen.findByTestId('alerts-filter-unreadable');
    expect(alertsCalls()).toHaveLength(0);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/alerts/summary'))).toBe(false);
    fireEvent.click(within(held).getByRole('button'));
    await screen.findByText('Noise 0');
    expect(alertsCalls().every((p) => !p.has('deviceFilter') && !p.has('deviceId'))).toBe(true);
  });

  it('a filter that cannot be read holds the list, and takes the open question with it', async () => {
    mockApi(() => ({ data: [TARGET], total: 1 }));
    render(<AlertsPage />);
    const row = await screen.findByTestId('alert-row-target');
    fireEvent.click(within(row).getByTestId('alert-menu-target'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Suppress' }));
    expect(await screen.findByTestId('suppress-confirm')).toBeInTheDocument();
    const before = alertsCalls().length;
    openHash('#status=bogus');
    expect(await screen.findByTestId('alerts-filter-unreadable')).toBeInTheDocument();
    expect(screen.queryByTestId('suppress-confirm')).toBeNull();
    expect(screen.queryByTestId('alert-row-target')).toBeNull();
    expect(screen.queryByTestId('alert-list-count')).toBeNull();
    expect(alertsCalls()).toHaveLength(before);
  });

  it('a device filter that is too long says so and is not sent', async () => {
    window.location.hash = link({ ...HOST, value: 'x'.repeat(8100) });
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    await screen.findByTestId('alerts-filter-unreadable');
    expect(alertsCalls()).toHaveLength(0);
  });

  it('an alert owned by no device leaves the list only when a device condition is set', async () => {
    const workload = alertRow('w', 'Mail backup failed', { deviceId: null, deviceHostname: null, ownerKind: 'backup_workload', subjectName: 'Mail backup' });
    mockApi((params) => (params.has('deviceFilter') ? { data: [TARGET], total: 1 } : { data: [workload, TARGET], total: 2 }));
    render(<AlertsPage />);
    await screen.findByText('Mail backup failed');
    fireEvent.click(screen.getByTestId('alert-filter-quick-critical'));
    await waitFor(() => expect(lastAlertsCall().get('severity')).toBe('critical'));
    expect(await screen.findByText('Mail backup failed')).toBeInTheDocument();
    applyDeviceFilter();
    await waitFor(() => expect(screen.queryByText('Mail backup failed')).toBeNull());
    expect(screen.getByText('Disk almost full')).toBeInTheDocument();
  });

  it('while a new filter loads nothing acts on the old rows, and an older answer does not replace the newer one', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    const base = fetchMock.getMockImplementation()!;
    const answers: Record<string, (r: Response) => void> = {};
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      if (!url.startsWith('/alerts?')) return base(input, init);
      return new Promise<Response>((resolve) => { answers[new URLSearchParams(url.split('?')[1]).get('severity')!] = resolve; });
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Noise 0' }));
    expect(screen.getByRole('button', { name: /bulk actions/i })).toBeEnabled();
    openHash('#severity=high');
    await waitFor(() => expect(answers.high).toBeDefined());
    expect(screen.queryByRole('button', { name: /bulk actions/i })).toBeNull();
    expect(screen.queryByTestId('alert-list-count')).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Select Noise 0' })).toBeDisabled();
    const oldRow = within(screen.getByRole('checkbox', { name: 'Select Noise 0' }).closest('tr')!);
    expect(oldRow.getByRole('button', { name: /^Acknowledge:/ })).toBeDisabled();
    fireEvent.click(oldRow.getByRole('button', { name: /^Acknowledge:/ }));
    fireEvent.click(oldRow.getByTestId('alert-menu-noise-0'));
    for (const name of ['Resolve', 'Suppress', 'Dismiss']) {
      const item = screen.getByRole('menuitem', { name });
      expect(item).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(item);
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    openHash('#severity=low');
    await waitFor(() => expect(answers.low).toBeDefined());
    const answer = (title: string) => json({ data: [alertRow(title, title)], pagination: { total: 1 } });
    await act(async () => answers.low!(answer('Newer')));
    await act(async () => answers.high!(answer('Older')));
    expect(screen.getByText('Newer')).toBeInTheDocument();
    expect(screen.queryByText('Older')).toBeNull();
    expect(screen.getByTestId('alert-list-count')).toHaveAttribute('data-total', '1');
  });

  it.each([
    ['the filter', () => fireEvent.click(screen.getByTestId('alert-filter-quick-critical'))],
    ['the page', () => fireEvent.click(screen.getByRole('button', { name: 'Next page' }))],
  ])('a selection does not survive a change of %s, also when the alert is still listed', async (_what, change) => {
    mockApi(() => ({ data: [TARGET, ...NOISE], total: 60 }));
    render(<AlertsPage />);
    await screen.findByText('Disk almost full');
    const box = () => within(screen.getByTestId('alert-row-target')).getByRole('checkbox');
    fireEvent.click(box());
    expect(screen.getByRole('button', { name: /bulk actions/i })).toBeInTheDocument();
    const before = alertsCalls().length;
    change();
    await waitFor(() => expect(alertsCalls().length).toBeGreaterThan(before));
    await waitFor(() => expect(box()).toBeEnabled());
    expect(box()).not.toBeChecked();
    expect(screen.queryByRole('button', { name: /bulk actions/i })).toBeNull();
  });

  it('a device link waits for the permissions, and says so when they cannot be read', async () => {
    h.known = false;
    window.location.hash = link(HOST);
    mockApi(() => ({ data: [TARGET], total: 1 }));
    render(<AlertsPage />);
    const failed = await screen.findByTestId('alerts-permissions-error');
    expect(alertsCalls()).toHaveLength(0);
    h.readPermissions = async () => { h.known = true; };
    fireEvent.click(within(failed).getByRole('button'));
    expect(await screen.findByText('Disk almost full')).toBeInTheDocument();
    expect(alertsCalls().every((p) => p.has('deviceFilter'))).toBe(true);
  });

  it('what is being typed stays when the permissions arrive', async () => {
    h.known = false;
    mockApi(() => ({ data: NOISE, total: 60 }));
    const { rerender } = render(<AlertsPage />);
    await screen.findByText('Noise 0');
    expect(screen.queryByTestId('device-group-menu-button')).toBeNull();
    const box = screen.getByTestId('alert-filter-search');
    fireEvent.change(box, { target: { value: 'dis' } });
    h.known = true;
    rerender(<AlertsPage />);
    expect(screen.getByTestId('device-group-menu-button')).toBeInTheDocument();
    expect(screen.getByTestId('alert-filter-search')).toBe(box);
    expect(box).toHaveValue('dis');
  });

  it('a search that is too long says so and is not sent', async () => {
    window.location.hash = `#q=${'x'.repeat(201)}`;
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    expect(await screen.findByTestId('alert-search-too-long')).toHaveTextContent('200');
    expect(alertsCalls()).toHaveLength(0);
    openHash('');
    expect(await screen.findByText('Noise 0')).toBeInTheDocument();
  });
});

describe('AlertsPage: the organization of the alert (#14905)', () => {
  const inOrg = (value: string) => link({ field: 'orgId', operator: 'equals', value });

  it('shows the alerts of one organization, also those that are about no device, and counts that organization', async () => {
    const vault = alertRow('vault', 'Backup vault full', { deviceId: null, ownerKind: 'backup_workload', ownerLabel: 'Vault', orgId: ORG_B, orgName: 'Org B' });
    mockApi((params) => (params.get('orgId') === ORG_B ? { data: [vault], total: 1 } : { data: NOISE, total: 60 }));
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    addFilter('orgId');
    // Nothing is taken for the person: it waits for a choice.
    expect(lastAlertsCall().has('orgId')).toBe(false);
    const choice = within(screen.getByTestId('alert-filter-chip-orgId-editor')).getAllByRole('combobox').at(-1)!;
    expect(within(choice).getAllByRole('option').map((option) => option.textContent)).toEqual(expect.arrayContaining(['Org A', 'Org B']));
    fireEvent.change(choice, { target: { value: ORG_B } });
    fireEvent.click(screen.getByTestId('alert-filter-chip-orgId-apply'));
    expect(await screen.findByText('Backup vault full')).toBeInTheDocument();
    expect(lastAlertsCall().get('orgId')).toBe(ORG_B);
    expect(lastAlertsCall().get('deviceFilter')).toBeNull();
    expect(screen.getByTestId('alert-filter-chip-orgId')).toHaveTextContent('Org B');
    // The strip opens the alerts it counts: with this filter those are of the organization too.
    await waitFor(() => expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(`/alerts/summary?orgId=${ORG_B}`));
  });

  it('drops the counts of all organizations while those of the chosen one are read', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    expect(await screen.findByText('40')).toBeInTheDocument();
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => (String(input).startsWith('/alerts/summary') ? new Promise<Response>(() => {}) : answer(input, init)));
    openHash(inOrg(ORG_B));
    await waitFor(() => expect(lastAlertsCall().get('orgId')).toBe(ORG_B));
    expect(screen.queryByText('40')).toBeNull();
  });

  it('is not offered while one organization is selected, and never shows another one for a link', async () => {
    mockCurrentOrgId = ORG_A;
    mockApi(() => ({ data: NOISE, total: 60 }));
    window.location.hash = inOrg(ORG_B);
    render(<AlertsPage />);
    expect(await screen.findByTestId('alerts-filter-unreadable')).toBeInTheDocument();
    expect(alertsCalls()).toEqual([]);
    fireEvent.click(screen.getByTestId('alert-filter-add'));
    expect(screen.queryByTestId('alert-filter-field-orgId')).toBeNull();
  });

  it('takes a link that names the organization which is selected', async () => {
    mockCurrentOrgId = ORG_A;
    mockApi(() => ({ data: NOISE, total: 60 }));
    window.location.hash = inOrg(ORG_A);
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    expect(lastAlertsCall().get('orgId')).toBe(ORG_A);
  });

  it('names an organization of a link that is not in the list, without its id', async () => {
    mockApi(() => ({ data: [], total: 0 }));
    const gone = 'cccccccc-1111-4222-8333-444455556666';
    window.location.hash = inOrg(gone);
    render(<AlertsPage />);
    const chip = await screen.findByTestId('alert-filter-chip-orgId');
    expect(chip).toHaveTextContent('Unknown organization');
    expect(chip).not.toHaveTextContent(gone);
  });
});
