import '../../lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceAlertHistory from './DeviceAlertHistory';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
let stored: { id: string; title: string; severity: string; status: string; createdAt: string }[];
const lastQuery = () => new URLSearchParams(String(fetchMock.mock.lastCall![0]).split('?')[1]);

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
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
    expect(lastQuery().get('status')).toBe('acknowledged');
    expect(lastQuery().get('startDate')).toBe('2026-02-01T05:00:00.000Z');
    expect(lastQuery().get('endDate')).toBe('2026-02-04T04:59:59.999Z');
    expect(screen.getByLabelText('From')).toHaveValue('2026-02-01');
  });
});
