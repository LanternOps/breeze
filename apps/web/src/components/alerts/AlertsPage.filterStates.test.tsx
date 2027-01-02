// What the Alerts page says and does while its filter fails, waits or changes (#14888).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { fetchWithAuth } from '../../stores/auth';
import type { FilterConditionGroup } from '@breeze/shared';
import '@/lib/i18n';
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

const h = vi.hoisted(() => ({ granted: null as string[] | null, known: true, readPermissions: null as (() => Promise<void>) | null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: h.known ? [] : undefined, can: (r: string, a: string) => h.known && (h.granted === null || h.granted.includes(`${r}:${a}`)) }),
  hasPermission: () => true,
}));

const HOST = { field: 'device.hostname', operator: 'equals', value: 'target-host' };
const link = (...conditions: unknown[]) => `#filters=${encodeListFilter({ operator: 'AND', conditions } as FilterConditionGroup)}`;
/** The URL as Back or a link moves it. */
const openHash = (hash: string) => act(() => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
/** Add filter → field → (value) → Apply, in the bar. */
const addFilter = (field: string) => {
  fireEvent.click(screen.getByTestId('alert-filter-add'));
  fireEvent.click(screen.getByTestId(`alert-filter-field-${field}`));
};

// All-organizations view by default (no current org, fleet toggle on); a test
// can pin one org instead.
let mockCurrentOrgId: string | null = null;
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ orgScope: mockCurrentOrgId ? 'current' : 'all', currentOrgId: mockCurrentOrgId, allOrgs: !mockCurrentOrgId, error: null, organizationsLoaded: true, organizations: [] }),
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
    if (url.startsWith('/monitor-definitions/coverage')) return json({ data: [{ orgId: 'org-a', watched: 'yes' }] });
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
  h.readPermissions = null;
});

const strip = (severity: string) => screen.getByTitle(`View ${severity} alerts`);
const filterNow = () => parseAlertsHash(window.location.hash).filter;
const OPEN_STATUS = { field: 'status', operator: 'in', value: ['active', 'acknowledged'] };
const severityIs = (value: string) => ({ field: 'severity', operator: 'equals', value });
const never = () => new Promise<Response>(() => {});
/** Answers GET /alerts by hand, in the order asked. */
function answerByHand() {
  const waiting: Array<{ params: URLSearchParams; answer(r: Response): void }> = [];
  const others = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input, init) => {
    const url = String(input);
    if (!url.startsWith('/alerts?')) return others(input, init);
    return new Promise<Response>((answer) => { waiting.push({ params: new URLSearchParams(url.slice(8)), answer }); });
  });
  return waiting;
}
const devicesAnswer = (answer: () => Response | Promise<Response>) => {
  const others = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input, init) => (String(input).startsWith('/devices/options') ? Promise.resolve(answer()) : others(input, init)));
};
const deviceCount = (total: number) => json({ data: [], page: { nextCursor: null, returned: 0, total, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } });
const listOf = (...rows: unknown[]) => json({ data: rows, pagination: { page: 1, limit: 25, total: rows.length } });
/** An alert about no device, so the page's rows say nothing about devices. */
const NO_DEVICE = alertRow('site-1', 'Link down', { deviceId: null, ownerKind: 'topology_site', subjectName: 'Core switch' });

describe('a filter that failed (#14888)', () => {
  it('"Try again" and a second visit show the loading state, not the old error', async () => {
    mockApi(() => json({ error: 'x' }, false));
    window.location.hash = link(severityIs('critical'));
    render(<AlertsPage />);
    const failed = await screen.findByTestId('alert-list-fetch-error');
    const waiting = answerByHand();
    fireEvent.click(within(failed).getByRole('button'));
    expect(screen.queryByTestId('alert-list-fetch-error')).toBeNull();
    expect(await screen.findByText('Loading alerts...')).toBeInTheDocument();
    await act(async () => waiting[0]!.answer(json({}, false)));
    expect(await screen.findByTestId('alert-list-fetch-error')).toBeInTheDocument();

    openHash(link(severityIs('high')));
    await waitFor(() => expect(waiting).toHaveLength(2));
    await act(async () => waiting[1]!.answer(listOf(TARGET)));
    expect(await screen.findByText('Disk almost full')).toBeInTheDocument();
    openHash(link(severityIs('critical')));
    await waitFor(() => expect(waiting).toHaveLength(3));
    expect(screen.queryByTestId('alert-list-fetch-error')).toBeNull();
    await act(async () => waiting[2]!.answer(listOf(TARGET)));
    expect(await screen.findByText('Disk almost full')).toBeInTheDocument();
  });

  it('a device filter that failed does so too', async () => {
    mockApi(() => json({ error: 'x' }, false));
    window.location.hash = link(HOST);
    render(<AlertsPage />);
    const failed = await screen.findByTestId('alert-device-filter-error');
    answerByHand();
    fireEvent.click(within(failed).getByRole('button'));
    expect(screen.queryByTestId('alert-device-filter-error')).toBeNull();
    expect(await screen.findByText('Loading alerts...')).toBeInTheDocument();
  });
});

describe('a list that could not be read, or was refused', () => {
  const FAILED = "Couldn't load alerts";
  it.each([
    ['a 500', () => json({}, false)],
    ['a network error', () => { throw new TypeError('Failed to fetch'); }],
  ])('%s: Retry reads the list again; "All clear" is never claimed', async (_name, fault) => {
    mockApi(fault as () => Response);
    render(<AlertsPage />);
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    expect(screen.queryByText('All clear')).toBeNull();
    mockApi(() => listOf(TARGET));
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    expect(await screen.findByText('Disk almost full')).toBeInTheDocument();
    expect(screen.queryByText(FAILED)).toBeNull();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it.each([
    ['without a filter', ''],
    ['with a filter', link(severityIs('critical'))],
    ['with a device filter', link(HOST)],
  ])('a refusal %s says that access is missing, with no Retry; the filter bar stays', async (_name, hash) => {
    mockApi(() => json({ error: 'Forbidden' }, false, 403));
    window.location.hash = hash;
    render(<AlertsPage />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(screen.queryByText('All clear')).toBeNull();
    expect(screen.queryByRole('button', { name: /Retry|Try again/ })).toBeNull();
    expect(screen.getByTestId('alert-filter')).toBeInTheDocument();
  });
});

describe('a refresh of the list', () => {
  it('that fails keeps the rows under a notice; a refusal after it takes them away', async () => {
    mockApi(() => listOf(TARGET));
    render(<AlertsPage />);
    await screen.findByText('Disk almost full');
    mockApi(() => json({}, false));
    fireEvent.click(screen.getByRole('button', { name: /cknowledge.*Disk almost full/ }));
    const retry = await screen.findByTestId('alerts-refresh-retry');
    expect(screen.getByText('Disk almost full')).toBeInTheDocument();
    mockApi(() => json({ error: 'Forbidden' }, false, 403));
    fireEvent.click(retry);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByText('Disk almost full')).toBeNull();
  });
});

describe('permissions that arrive late, or not at all (#14888)', () => {
  const pathsAsked = () => fetchMock.mock.calls.map(([u]) => String(u));

  it('typed text stays when they arrive without devices.read, and nothing is read for the device parts', async () => {
    h.known = false;
    h.granted = [];
    mockApi(() => ({ data: NOISE, total: 60 }));
    const { rerender } = render(<AlertsPage />);
    await screen.findByText('Noise 0');
    const box = screen.getByTestId('alert-filter-search');
    fireEvent.change(box, { target: { value: 'dis' } });
    h.known = true;
    rerender(<AlertsPage />);
    expect(screen.getByTestId('alert-filter-search')).toBe(box);
    expect(box).toHaveValue('dis');
    await act(async () => {});
    for (const path of ['/device-groups', '/filters', '/custom-fields', '/orgs/sites']) {
      expect(pathsAsked().filter((u) => u.startsWith(path))).toEqual([]);
    }
  });

  it('the groups and saved filters are read once they arrive with devices.read', async () => {
    h.known = false;
    mockApi(() => ({ data: NOISE, total: 60 }));
    const { rerender } = render(<AlertsPage />);
    await screen.findByText('Noise 0');
    expect(pathsAsked().filter((u) => /^\/(device-groups|filters)/.test(u))).toEqual([]);
    h.known = true;
    rerender(<AlertsPage />);
    await waitFor(() => expect(pathsAsked().filter((u) => /^\/(device-groups|filters)/.test(u)).sort()).toEqual(['/device-groups?ownerScope=all', '/filters']));
  });

  it('a linked alert opens when they cannot be read', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    h.known = false;
    window.location.hash = `#${id}&${link(HOST).slice(1)}`;
    mockApi(() => ({ data: [], total: 0 }));
    const others = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => (String(input) === `/alerts/${id}` ? Promise.resolve(json(alertRow(id, 'Linked alert'))) : others(input, init)));
    render(<AlertsPage />);
    expect(await screen.findByTestId('alerts-permissions-error')).toBeInTheDocument();
    expect(await screen.findByRole('dialog')).toHaveTextContent('Linked alert');
    expect(alertsCalls()).toHaveLength(0);
  });
});

describe('no devices yet (#14905)', () => {
  const noDevices = () => {
    mockApi(() => ({ data: [], total: 0 }));
    devicesAnswer(() => deviceCount(0));
  };
  const addDevice = () => screen.queryByRole('link', { name: /Install your first device/ });
  const ASK = 'No devices that you can see yet. Ask an administrator to add one.';

  it('offers to add one to a person who may', async () => {
    h.granted = ['devices:read', 'organizations:write'];
    noDevices();
    render(<AlertsPage />);
    expect(await screen.findByTestId('alerts-empty-no-devices')).not.toHaveTextContent(ASK);
    expect(addDevice()).toHaveAttribute('href', '/devices#add-device');
  });

  it('sends a person who may not to an administrator', async () => {
    h.granted = ['devices:read'];
    noDevices();
    render(<AlertsPage />);
    const empty = await screen.findByTestId('alerts-empty-no-devices');
    expect(empty).toHaveTextContent(ASK);
    expect(empty).not.toHaveTextContent(/install/i);
    expect(addDevice()).toBeNull();
  });

  it('says neither until the permissions are known', async () => {
    h.known = false;
    noDevices();
    render(<AlertsPage />);
    const empty = await screen.findByTestId('alerts-empty-no-devices');
    expect(empty).not.toHaveTextContent(ASK);
    expect(addDevice()).toBeNull();
  });
});

describe('Groups and device fields (#14888)', () => {
  it.each([
    ['could not be read', () => json({ error: 'x' }, false)],
    ['is not known yet', never],
  ] as const)('stay when the number of devices %s', async (_name, answer) => {
    mockApi(() => ({ data: [NO_DEVICE], total: 1 }));
    devicesAnswer(answer);
    render(<AlertsPage />);
    await screen.findByText('Link down');
    await act(async () => {});
    expect(screen.getByTestId('device-group-menu-button')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('alert-filter-add'));
    expect(screen.getByTestId('alert-filter-field-device.hostname')).toBeInTheDocument();
  });

  it('go when there is none', async () => {
    mockApi(() => ({ data: [NO_DEVICE], total: 1 }));
    devicesAnswer(() => deviceCount(0));
    render(<AlertsPage />);
    await screen.findByText('Link down');
    await waitFor(() => expect(screen.queryByTestId('device-group-menu-button')).toBeNull());
  });

  it('count the devices only when no alert shown has one', async () => {
    const asked = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/devices/options')).length;
    mockApi(() => ({ data: NOISE, total: 60 }));
    const first = render(<AlertsPage />);
    await screen.findByText('Noise 0');
    await act(async () => {});
    expect(asked()).toBe(0);
    first.unmount();
    mockApi(() => ({ data: [NO_DEVICE], total: 1 }));
    render(<AlertsPage />);
    await screen.findByText('Link down');
    await waitFor(() => expect(asked()).toBe(1));
  });

  it('Save as group waits while the rows are not those of the filter', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    window.location.hash = link(HOST);
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    const waiting = answerByHand();
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    expect(await screen.findByTestId('device-group-menu-save-as-group')).toBeEnabled();
    openHash(link(HOST, severityIs('high')));
    await waitFor(() => expect(waiting).toHaveLength(1));
    if (!screen.queryByTestId('device-group-menu')) fireEvent.click(screen.getByTestId('device-group-menu-button'));
    expect(screen.getByTestId('device-group-menu-save-as-group')).toBeDisabled();
    await act(async () => waiting[0]!.answer(listOf(TARGET)));
    await waitFor(() => expect(screen.getByTestId('device-group-menu-save-as-group')).toBeEnabled());
  });
});

describe('the severity strip (#14888)', () => {
  it('adds the severity and the status it counts to the filter, and keeps the rest', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    window.location.hash = `${link(HOST, { field: 'aiNoise', operator: 'equals', value: false })}&q=disk`;
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    fireEvent.click(strip('critical'));
    expect(filterNow()!.conditions).toEqual([HOST, { field: 'aiNoise', operator: 'equals', value: false }, severityIs('critical'), OPEN_STATUS]);
    await waitFor(() => expect(lastAlertsCall().get('severity')).toBe('critical'));
    expect(lastAlertsCall().get('status')).toBe('active,acknowledged');
    expect(lastAlertsCall().get('search')).toBe('disk');
    expect(JSON.parse(lastAlertsCall().get('deviceFilter')!).conditions).toHaveLength(1);
  });

  it('takes both away again, and moves to another severity in one press', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    window.location.hash = link(HOST);
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    expect(strip('critical')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(strip('critical'));
    expect(strip('critical')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(strip('high'));
    expect(filterNow()!.conditions).toEqual([HOST, severityIs('high'), OPEN_STATUS]);
    expect(strip('critical')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(strip('high'));
    expect(filterNow()!.conditions).toEqual([HOST]);
  });

  it.each([
    ['any status', [severityIs('critical')]],
    ['two severities', [{ field: 'severity', operator: 'in', value: ['critical', 'high'] }, OPEN_STATUS]],
  ])('is not pressed for a filter that shows other alerts than it counts: %s', async (_name, conditions) => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    window.location.hash = link(...conditions);
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    expect(strip('critical')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(strip('critical'));
    expect(filterNow()!.conditions).toEqual([severityIs('critical'), OPEN_STATUS]);
  });
});

describe('what the page says of its rows (#14888)', () => {
  it('the body of an older answer that arrives late does not replace newer rows', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    render(<AlertsPage />);
    await screen.findByText('Noise 0');
    const waiting = answerByHand();
    openHash(link(severityIs('critical')));
    await waitFor(() => expect(waiting).toHaveLength(1));
    // The older answer's head is there in time; its body is not.
    let olderBody!: (body: unknown) => void;
    await act(async () => waiting[0]!.answer({ ok: true, status: 200, json: () => new Promise((resolve) => { olderBody = resolve; }) } as unknown as Response));
    openHash(link(severityIs('high')));
    await waitFor(() => expect(waiting).toHaveLength(2));
    await act(async () => waiting[1]!.answer(listOf(alertRow('newer', 'Newer row'))));
    await screen.findByText('Newer row');
    await act(async () => olderBody({ data: [alertRow('older', 'Older row')], pagination: { total: 1 } }));
    expect(screen.getByText('Newer row')).toBeInTheDocument();
    expect(screen.queryByText('Older row')).toBeNull();
  });

  it('nothing says that dismissed alerts are hidden beside a filter that cannot be read', async () => {
    mockApi(() => ({ data: NOISE, total: 60 }));
    window.location.hash = '#filters=not-a-filter';
    render(<AlertsPage />);
    expect(await screen.findByTestId('alerts-filter-unreadable')).toBeInTheDocument();
    expect(screen.getByTestId('alert-filter')).toBeInTheDocument();
    expect(screen.queryByTestId('alert-filter-default-status')).toBeNull();
  });

  it('a search without a result is not "All clear"', async () => {
    // Also where the scope holds no alert at all.
    mockApi(() => ({ data: [], total: 0 }), { total: 0, openBySeverity: {} });
    devicesAnswer(() => deviceCount(3));
    window.location.hash = '#q=nothing';
    render(<AlertsPage />);
    await waitFor(() => expect(lastAlertsCall()?.get('search')).toBe('nothing'));
    await act(async () => {});
    expect(screen.queryByText('All clear')).toBeNull();
    expect(screen.getByTestId('alert-filter')).toBeInTheDocument();
    openHash('');
    expect(await screen.findByText('All clear')).toBeInTheDocument();
  });
});

describe('an answer without a list', () => {
  it('is a failure, never "All clear"', async () => {
    mockApi(() => json({ success: true }));
    render(<AlertsPage />);
    expect(await screen.findByTestId('alert-list-fetch-error')).toHaveTextContent("Couldn't load alerts");
    expect(screen.queryByText('All clear')).toBeNull();
  });
});
