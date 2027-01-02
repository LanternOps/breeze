import { i18n, loadLocale } from '../../lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceAlertHistory from './DeviceAlertHistory';
import { fetchAndApplyPreferences, fetchWithAuth, useAuthStore } from '../../stores/auth';
import { RecordOrgProvider } from '@/hooks/useRecordOrg';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  // Reads the permissions into the store; the default ends without a list.
  fetchAndApplyPreferences: vi.fn(async () => {}),
}));

const fetchMock = vi.mocked(fetchWithAuth);
let stored: { id: string; title: string; severity: string; status: string; createdAt: string }[];
const lastQuery = () => new URLSearchParams(String(fetchMock.mock.lastCall![0]).split('?')[1]);

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  useAuthStore.setState({ user: null });
  stored = Array.from({ length: 70 }, (_, i) => ({
    id: `a${i}`, title: `Alert ${i}`, severity: 'high', status: i === 0 ? 'active' : 'resolved', createdAt: '2026-02-09T09:00:00.000Z',
  }));
  fetchMock.mockImplementation(async (url) => {
    const query = new URLSearchParams(String(url).split('?')[1]);
    const status = query.get('status');
    return Response.json({ data: stored.filter((a) => !status || a.status === status).slice(0, Number(query.get('limit') ?? 50)) });
  });
});

describe('the Alerts tab of a device', () => {
  it('says that older alerts are left out, and shows them on request', async () => {
    render(<DeviceAlertHistory deviceId="d1" />);
    expect(await screen.findByText('The newest 50 alerts are shown. There are more.')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(50);
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(70));
    expect(screen.queryByText(/There are more/)).toBeNull();
  });

  it('keeps the alerts on the page when the older ones cannot be read, and tries again on request', async () => {
    render(<DeviceAlertHistory deviceId="d1" />);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async () => Response.json({}, { status: 500 }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch alert history');
    expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(50);

    fetchMock.mockImplementation(answer);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(70));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says so too when an action on an alert took the place of the read, and its own read fails', async () => {
    useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
    render(<DeviceAlertHistory deviceId="d1" />);
    const showMore = await screen.findByRole('button', { name: 'Show more' });
    fetchMock.mockImplementation((url) => String(url).includes('/acknowledge')
      ? Promise.resolve(Response.json({ data: {} }))
      : String(url).includes('limit=101') && fetchMock.mock.calls.filter(([u]) => String(u).includes('limit=101')).length === 1
        ? new Promise<Response>(() => {}) : Promise.resolve(Response.json({}, { status: 500 })));
    fireEvent.click(showMore);
    fireEvent.click(screen.getByTestId('device-alert-ack-a0'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch alert history');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(50);
  });

  it('"Show more" keeps the focus while it reads, and a second press asks nothing more', async () => {
    render(<DeviceAlertHistory deviceId="d1" />);
    const showMore = await screen.findByRole('button', { name: 'Show more' });
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    showMore.focus();
    fireEvent.click(showMore);
    await waitFor(() => expect(showMore).toHaveAttribute('aria-disabled', 'true'));
    expect(showMore).not.toBeDisabled();
    expect(showMore).toHaveFocus();
    const asked = fetchMock.mock.calls.length;
    fireEvent.click(showMore);
    fireEvent.click(showMore);
    expect(fetchMock.mock.calls).toHaveLength(asked);
    expect(window.location.hash).toBe('#alerts&alertRows=100');
    await act(async () => answer(Response.json({}, { status: 500 })));
    expect(showMore).not.toHaveAttribute('aria-disabled');
    expect(showMore).toHaveTextContent('Retry');
    expect(showMore).toHaveFocus();
  });

  it('shows the alerts of one status and keeps the choice in the address', async () => {
    render(<DeviceAlertHistory deviceId="d1" />);
    await screen.findByText('Alert 1');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'active' } });
    await waitFor(() => expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(1));
    expect(window.location.hash).toBe('#alerts&alertStatus=active');
  });

  it('opens with the filter of its address, with the whole last day in it', async () => {
    window.location.hash = '#alerts&alertStatus=acknowledged&alertFrom=2026-02-01&alertTo=2026-02-03';
    // The rows are written in the site's time, so its days are the filter's days.
    render(<DeviceAlertHistory deviceId="d1" timezone="America/New_York" />);
    expect(await screen.findByText('No alert of this device matches the filter.')).toBeInTheDocument();
    expect(screen.getByTestId('device-alert-status-filter').closest('.print\\:hidden')).not.toBeNull();
    expect(lastQuery().get('status')).toBe('acknowledged');
    expect(lastQuery().get('startDate')).toBe('2026-02-01T05:00:00.000Z');
    expect(lastQuery().get('endDate')).toBe('2026-02-04T04:59:59.999Z');
    expect(screen.getByLabelText('From')).toHaveValue('2026-02-01');
  });

  it('opens with as many alerts as the address says, and writes the number there', async () => {
    const { unmount } = render(<DeviceAlertHistory deviceId="d1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(70));
    expect(window.location.hash).toBe('#alerts&alertRows=100');
    unmount();
    render(<DeviceAlertHistory deviceId="d1" />);
    await waitFor(() => expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(70));
  });

  it('offers the last step again when it could not be read', async () => {
    stored = Array.from({ length: 1100 }, (_, i) => ({ id: `a${i}`, title: `Alert ${i}`, severity: 'high', status: 'resolved', createdAt: '2026-02-09T09:00:00.000Z' }));
    window.location.hash = '#alerts&alertRows=950';
    render(<DeviceAlertHistory deviceId="d1" />);
    const showMore = await screen.findByText('Show more', undefined, { timeout: 5000 });
    fetchMock.mockImplementation(async () => Response.json({}, { status: 500 }));
    fireEvent.click(showMore);
    expect(await screen.findByText('Retry', undefined, { timeout: 5000 })).toBeInTheDocument();
  }, 20_000);

  it('starts with the newest alerts again for another filter', async () => {
    window.location.hash = '#alerts&alertRows=100';
    render(<DeviceAlertHistory deviceId="d1" />);
    await waitFor(() => expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(70));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'resolved' } });
    await waitFor(() => expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(50));
    expect(window.location.hash).toBe('#alerts&alertStatus=resolved');
  });
});

describe('the severity filter of the Alerts tab', () => {
  const signIn = (...permissions: { resource: string; action: string }[]) =>
    useAuthStore.setState({ user: { permissions } as never });
  // GET /alerts: at most 100 rows a page, the time of an alert is `triggeredAt`.
  const listOf = (rows: { id: string; title: string; severity: string; status: string }[]) => async (url: RequestInfo | URL) => {
    const text = String(url);
    if (!text.startsWith('/alerts?')) return Response.json({ data: stored.slice(0, 50) });
    const query = new URLSearchParams(text.split('?')[1]);
    const limit = Number(query.get('limit'));
    const page = Number(query.get('page'));
    const hits = rows.filter((a) => a.severity === query.get('severity'));
    return Response.json({
      data: hits.slice((page - 1) * limit, page * limit).map((a) => ({ ...a, triggeredAt: '2026-02-09T09:00:00.000Z', createdAt: '2026-02-10T09:00:00.000Z' })),
      pagination: { page, limit, total: hits.length },
    });
  };
  const many = Array.from({ length: 170 }, (_, i) => ({ id: `c${i}`, title: `Disk ${i}`, severity: i < 160 ? 'critical' : 'low', status: 'active' }));

  it('shows the alerts of one severity of this device and keeps it in the address', async () => {
    signIn({ resource: 'alerts', action: 'read' });
    render(<DeviceAlertHistory deviceId="d1" timezone="UTC" />);
    await screen.findByText('Alert 1');
    fetchMock.mockImplementation(listOf(many));
    fireEvent.change(screen.getByLabelText('Severity'), { target: { value: 'low' } });
    await waitFor(() => expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(10));
    expect(window.location.hash).toBe('#alerts&alertSeverity=low');
    expect(lastQuery().get('deviceId')).toBe('d1');
    expect(screen.getByTestId('device-alert-row-c160')).toHaveTextContent('2/9/2026');
    expect(screen.queryByText(/There are more/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await screen.findByText('Alert 1');
    expect(window.location.hash).toBe('#alerts');
  });

  it('sends the status and the days together with the severity', async () => {
    signIn({ resource: 'alerts', action: 'read' });
    window.location.hash = '#alerts&alertStatus=resolved&alertFrom=2026-02-01&alertTo=2026-02-03&alertSeverity=critical';
    fetchMock.mockImplementation(listOf(many));
    render(<DeviceAlertHistory deviceId="d1" timezone="UTC" />);
    await screen.findByText('Disk 0');
    expect(Object.fromEntries(lastQuery())).toEqual({
      deviceId: 'd1', severity: 'critical', status: 'resolved', startDate: '2026-02-01T00:00:00.000Z', endDate: '2026-02-03T23:59:59.999Z', page: '1', limit: '50',
    });
  });

  it('reads more than one page of the list for "Show more"', async () => {
    signIn({ resource: 'alerts', action: 'read' });
    window.location.hash = '#alerts&alertSeverity=critical&alertRows=100';
    fetchMock.mockImplementation(listOf(many));
    render(<DeviceAlertHistory deviceId="d1" />);
    expect(await screen.findByText('The newest 100 alerts are shown. There are more.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(150));
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(160));
    expect(screen.queryByText(/There are more/)).toBeNull();
  });

  it('shows the suppressed alerts, which only the list of all alerts can be asked for', async () => {
    signIn({ resource: 'alerts', action: 'read' });
    render(<DeviceAlertHistory deviceId="d1" />);
    await screen.findByText('Alert 1');
    fetchMock.mockImplementation(async (url) => String(url).startsWith('/alerts?')
      ? Response.json({ data: [{ id: 's1', title: 'Muted disk', severity: 'low', status: 'suppressed' }], pagination: { total: 1 } })
      : Response.json({ error: 'refused' }, { status: 400 }));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'suppressed' } });
    expect(await screen.findByText('Muted disk')).toBeInTheDocument();
    expect(window.location.hash).toBe('#alerts&alertStatus=suppressed');
    expect(Object.fromEntries(lastQuery())).toEqual({ deviceId: 'd1', status: 'suppressed', page: '1', limit: '50' });
  });

  it('does not offer the suppressed alerts without the permission to read alerts, and says that the link asks for them', async () => {
    signIn({ resource: 'devices', action: 'read' });
    window.location.hash = '#alerts&alertStatus=suppressed';
    render(<DeviceAlertHistory deviceId="d1" />);
    await screen.findByText('Alert 1');
    expect(screen.queryByRole('option', { name: 'Suppressed' })).toBeNull();
    expect(screen.getByLabelText('Status')).toHaveValue('');
    expect(fetchMock.mock.calls.every(([url]) => String(url).startsWith('/devices/d1/alerts') && !String(url).includes('status='))).toBe(true);
    expect(screen.getByText('The link asks for suppressed alerts. Your role cannot filter by this status, so every status except dismissed is shown.')).toBeInTheDocument();
  });

  it('is not offered without the permission to read alerts, and says that the link names one', async () => {
    signIn({ resource: 'devices', action: 'read' });
    window.location.hash = '#alerts&alertSeverity=critical';
    render(<DeviceAlertHistory deviceId="d1" />);
    await screen.findByText('Alert 1');
    expect(screen.queryByLabelText('Severity')).toBeNull();
    expect(fetchMock.mock.calls.every(([url]) => String(url).startsWith('/devices/d1/alerts'))).toBe(true);
    expect(screen.getByText('The link asks for one severity. Your role cannot filter by severity, so all of them are shown.')).toBeInTheDocument();
  });

  it('shows nothing until it is known whether the severity of the link may be asked for', async () => {
    window.location.hash = '#alerts&alertSeverity=critical';
    vi.mocked(fetchAndApplyPreferences).mockReturnValueOnce(new Promise(() => {}));
    fetchMock.mockImplementation(listOf(many));
    render(<DeviceAlertHistory deviceId="d1" />);
    await act(async () => {});
    expect(screen.queryAllByTestId(/^device-alert-row-/)).toHaveLength(0);
    expect(screen.getByText('Loading alert history...')).toBeInTheDocument();
    act(() => signIn({ resource: 'alerts', action: 'read' }));
    expect(await screen.findByText('Disk 0')).toBeInTheDocument();
    expect(lastQuery().get('severity')).toBe('critical');
  });

  it('shows all alerts with the note when the read of the permissions ended without a list', async () => {
    window.location.hash = '#alerts&alertSeverity=critical';
    render(<DeviceAlertHistory deviceId="d1" />);
    expect(await screen.findByText('Alert 1')).toBeInTheDocument();
    expect(fetchAndApplyPreferences).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Your role cannot filter by severity/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Severity')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/alerts?'))).toBe(false);
  });

  it('filters after all when the permissions arrive later', async () => {
    window.location.hash = '#alerts&alertSeverity=critical';
    fetchMock.mockImplementation(listOf(many));
    render(<DeviceAlertHistory deviceId="d1" />);
    await screen.findByText('Alert 1');
    act(() => signIn({ resource: 'alerts', action: 'read' }));
    expect(await screen.findByText('Disk 0')).toBeInTheDocument();
    expect(screen.queryByText(/Your role cannot filter by severity/)).toBeNull();
  });

  it('asks the organization of the device, not the one of the header', async () => {
    signIn({ resource: 'alerts', action: 'read' });
    window.location.hash = '#alerts&alertSeverity=critical';
    fetchMock.mockImplementation(listOf(many));
    render(<RecordOrgProvider value="org-of-device"><DeviceAlertHistory deviceId="d1" /></RecordOrgProvider>);
    await screen.findByText('Disk 0');
    const reads = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/alerts?'));
    expect(reads.length).toBeGreaterThan(0);
    for (const [, init] of reads) expect(init).toMatchObject({ orgIdOverride: 'org-of-device' });
  });

  it('starts with the newest alerts again for another severity', async () => {
    signIn({ resource: 'alerts', action: 'read' });
    window.location.hash = '#alerts&alertRows=100';
    fetchMock.mockImplementation(listOf(many));
    render(<DeviceAlertHistory deviceId="d1" />);
    await screen.findByText('Alert 1');
    fireEvent.change(screen.getByLabelText('Severity'), { target: { value: 'critical' } });
    await screen.findByText('Disk 0');
    expect(window.location.hash).toBe('#alerts&alertSeverity=critical');
    expect(screen.getAllByTestId(/^device-alert-row-/)).toHaveLength(50);
  });

  it('says in the language of the page that the alerts could not be read', async () => {
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    fetchMock.mockImplementation(async () => Response.json({}, { status: 500 }));
    render(<DeviceAlertHistory deviceId="d1" />);
    expect(await screen.findByText('Der Alarmverlauf konnte nicht abgerufen werden')).toBeInTheDocument();
    await act(async () => { await i18n.changeLanguage('en'); });
  });
});
