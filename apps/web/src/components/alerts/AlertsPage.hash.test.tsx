import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { parseAlertsHash } from './alertsHash';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
vi.mock('@/lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgSwitch')>()),
  applyOrgSwitch: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      currentOrgId: 'org-1',
      allOrgs: false,
      error: null,
      organizationsLoaded: true,
      organizations: [{ id: 'org-1', name: 'Acme' }],
    }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown) =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const row = (id: string, severity: string, status = 'active') => ({
  id,
  title: `alert-${id}`,
  message: 'm',
  severity,
  status,
  deviceId: 'd1',
  deviceName: 'SRV-01',
  triggeredAt: new Date().toISOString(),
});
const ROWS = [
  row('c', 'critical'),
  row('h', 'high'),
  row('m', 'medium'),
  row('l', 'low'),
  row('c-ack', 'critical', 'acknowledged'),
];

function setUrl(url: string) {
  window.history.replaceState(null, '', url);
}

// Server-faithful fake of GET /alerts (#12324: status/severity are applied by
// the API now): filters ROWS by the query, and no status hides dismissed.
function serveAlerts(url: string): Response {
  if (url === '/alerts/summary') {
    return json({ openBySeverity: { critical: 2, high: 1, medium: 1, low: 1, info: 0 } });
  }
  const params = new URLSearchParams(url.split('?')[1] ?? '');
  const statuses = params.get('status')?.split(',');
  const severities = params.get('severity')?.split(',');
  const data = ROWS.filter((r) => (statuses ? statuses.includes(r.status) : r.status !== 'dismissed')
    && (!severities || severities.includes(r.severity)));
  return json({ data, pagination: { page: 1, limit: 25, total: data.length } });
}

beforeEach(() => {
  vi.clearAllMocks();
  setUrl('/alerts');
  fetchMock.mockImplementation((input) => Promise.resolve(serveAlerts(String(input))));
});
afterEach(() => setUrl('/'));

const filterNow = () => parseAlertsHash(window.location.hash);
const listCalls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/alerts?'));

describe('AlertsPage — #status=&severity= hash (#6721)', () => {
  it('#status=active&severity=critical,high filters the list and shows both chips', async () => {
    setUrl('/alerts#status=active&severity=critical,high');
    render(<AlertsPage />);
    await waitFor(() => expect(screen.getByText('alert-c')).toBeTruthy());
    expect(screen.getByText('alert-h')).toBeTruthy();
    expect(screen.queryByText('alert-m')).toBeNull();
    expect(screen.queryByText('alert-l')).toBeNull();
    expect(screen.queryByText('alert-c-ack')).toBeNull();
    expect(screen.getByTestId('alert-filter-chip-severity')).toHaveTextContent('Critical, High');
    // The link is rewritten in the one form, and read once.
    expect(window.location.hash).toMatch(/^#filters=/);
    expect(listCalls()).toHaveLength(1);
  });

  it('the API list fetch carries the hash status and severity (#12324: filtered server-side)', async () => {
    setUrl('/alerts#status=active&severity=critical,high');
    render(<AlertsPage />);
    await waitFor(() => expect(screen.getByText('alert-c')).toBeTruthy());
    const last = new URLSearchParams(listCalls().at(-1)!.split('?')[1]);
    expect(last.get('status')).toBe('active');
    expect(last.get('severity')).toBe('critical,high');
    expect(last.get('page')).toBe('1');
  });

  it('bare #hideAiNoise (today\'s bookmarks) still turns the filter on', async () => {
    setUrl('/alerts#hideAiNoise');
    render(<AlertsPage />);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('hideAiNoise=true'))).toBe(true),
    );
  });

  it('toggling the AI noise filter keeps severity in the hash', async () => {
    setUrl('/alerts#status=active&severity=critical');
    render(<AlertsPage />);
    await waitFor(() => expect(screen.getByText('alert-c')).toBeTruthy());
    fireEvent.click(screen.getByTestId('alert-filter-quick-ai-noise'));
    expect(filterNow()).toEqual(parseAlertsHash('#status=active&severity=critical&hideAiNoise=1'));
    fireEvent.click(screen.getByTestId('alert-filter-quick-ai-noise'));
    expect(filterNow()).toEqual(parseAlertsHash('#status=active&severity=critical'));
  });

  it('turning the AI noise filter off from the legacy bare token empties the hash', async () => {
    setUrl('/alerts#hideAiNoise');
    render(<AlertsPage />);
    await waitFor(() => expect(screen.getByText('alert-c')).toBeTruthy());
    fireEvent.click(screen.getByTestId('alert-filter-chip-aiNoise-remove'));
    expect(window.location.hash === '' || window.location.hash === '#').toBe(true);
  });

  it('a hashchange after mount re-seeds the list filter', async () => {
    render(<AlertsPage />);
    await waitFor(() => expect(screen.getByText('alert-l')).toBeTruthy());
    act(() => {
      window.location.hash = 'status=active&severity=medium';
    });
    await waitFor(() => expect(screen.queryByText('alert-l')).toBeNull());
    expect(screen.getByText('alert-m')).toBeTruthy();
  });
});

describe('AlertsPage — legacy /alerts?severity= (RF4, Gate B #5)', () => {
  it('translates the query form: once, into the hash, converts to the hash, strips the query without a reload or new entry', async () => {
    setUrl('/alerts?severity=high');
    const before = window.history.length;
    const pushSpy = vi.spyOn(window.history, 'pushState');
    render(<AlertsPage />);
    await waitFor(() => expect(filterNow()).toEqual(parseAlertsHash('#severity=high')));
    expect(window.location.hash).toMatch(/^#filters=/);
    expect(window.location.search).toBe('');
    expect(window.location.pathname).toBe('/alerts');
    expect(window.history.length).toBe(before);
    expect(pushSpy).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('alert-h')).toBeTruthy());
    expect(screen.queryByText('alert-c')).toBeNull();
    pushSpy.mockRestore();
  });

  it('a case-variant legacy value (?severity=Critical) still converts', async () => {
    setUrl('/alerts?severity=Critical');
    render(<AlertsPage />);
    await waitFor(() => expect(filterNow()).toEqual(parseAlertsHash('#severity=critical')));
    expect(window.location.search).toBe('');
  });

  it('keeps unrelated query params and an existing hash key', async () => {
    setUrl('/alerts?severity=critical&foo=bar#status=active');
    render(<AlertsPage />);
    await waitFor(() => expect(window.location.search).toBe('?foo=bar'));
    expect(filterNow()).toEqual(parseAlertsHash('#status=active&severity=critical'));
  });

  it('an unknown value holds the list instead of opening all of it', async () => {
    setUrl('/alerts?severity=bogus');
    render(<AlertsPage />);
    expect(await screen.findByTestId('alerts-filter-unreadable')).toBeInTheDocument();
    expect(window.location.search).toBe('');
    expect(filterNow().unreadable).toBe(true);
    expect(listCalls()).toEqual([]);
  });

  it('clicking a summary severity writes the hash instead of navigating to ?severity=', async () => {
    render(<AlertsPage />);
    await waitFor(() => expect(screen.getByText('alert-c')).toBeTruthy());
    const trigger = screen.getAllByText(/critical/i).map((el) => el.closest('button')).find(Boolean);
    expect(trigger).toBeTruthy();
    fireEvent.click(trigger!);
    await waitFor(() => expect(filterNow().filter!.conditions).toEqual([
      { field: 'severity', operator: 'equals', value: 'critical' },
      { field: 'status', operator: 'in', value: ['active', 'acknowledged'] },
    ]));
    expect(navigateTo).not.toHaveBeenCalledWith(expect.stringContaining('?severity='));
  });
});
