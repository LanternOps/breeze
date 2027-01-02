/** Overview leads with the device's state and its open alerts (#9029). */
import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceOverviewState from './DeviceOverviewState';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const jsonResponse = (body: unknown, ok = true) =>
  ({ ok, status: ok ? 200 : 500, json: async () => body }) as Response;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const signIn = (...resources: string[]) =>
  useAuthStore.setState({ user: { permissions: resources.map((resource) => ({ resource, action: 'read' })) } as never });

describe('DeviceOverviewState (#9029)', () => {
  it('names an alert without a link for a person without alerts:read', async () => {
    signIn('devices');
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({ data: [{ id: 'a1', title: 'Disk almost full', severity: 'critical', status: 'active' }] }));
    render(<DeviceOverviewState deviceId="dev-1" status="online" lastSeen={minutesAgo(1)} alertCount={1} ticketCount={0} onOpenTab={vi.fn()} />);
    const alert = await screen.findByTestId('device-overview-alert-a1');
    expect(alert).toHaveTextContent('Disk almost full');
    expect(within(alert).queryByRole('link')).toBeNull();
  });

  beforeEach(() => {
    signIn('devices', 'alerts');
    vi.mocked(fetchWithAuth).mockReset();
    window.location.hash = '';
  });

  it('leaves the offline line to the header pill and lists the open alerts with severity', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(
      jsonResponse({
        data: [
          { id: 'a1', title: 'Disk almost full', severity: 'critical', status: 'active' },
          { id: 'a2', title: 'Agent heartbeat missed', severity: 'high', status: 'active' },
        ],
      }),
    );
    const onOpenTab = vi.fn();
    render(
      <DeviceOverviewState
        deviceId="dev-1"
        status="offline"
        lastSeen={minutesAgo(25)}
        alertCount={2}
        ticketCount={1}
        onOpenTab={onOpenTab}
      />,
    );
    const block = screen.getByTestId('device-overview-state');
    // The header pill already says "Offline · last seen …"; the card must not echo it.
    expect(block).not.toHaveTextContent(/offline/i);
    expect(fetchWithAuth).toHaveBeenCalledWith('/devices/dev-1/alerts?status=active&limit=3');
    const alert = await screen.findByTestId('device-overview-alert-a1');
    expect(alert).toHaveTextContent('Disk almost full');
    expect(alert).toHaveTextContent(/critical/i);
    expect(within(alert).getByRole('link')).toHaveAttribute('href', '/alerts/a1');

    const alertsLink = screen.getByTestId('device-overview-open-alerts');
    expect(alertsLink).toHaveTextContent('2 open alerts');
    expect(alertsLink).toHaveAttribute('href', '#alerts');
    fireEvent.click(alertsLink);
    expect(onOpenTab).toHaveBeenCalledWith('alerts');

    const ticketsLink = screen.getByTestId('device-overview-open-tickets');
    expect(ticketsLink).toHaveTextContent('1 open ticket');
    expect(ticketsLink).toHaveAttribute('href', '#tickets&ticketStatus=group-open');
    fireEvent.click(ticketsLink);
    // The tickets that were counted, not the whole history.
    expect(window.location.hash).toBe('#tickets&ticketStatus=group-open');
    expect(onOpenTab).toHaveBeenCalledTimes(1);
  });

  it('never claims "No open alerts" when the read failed and no count is known', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({ error: 'down' }, false));
    render(<DeviceOverviewState deviceId="dev-1" status="online" lastSeen={minutesAgo(1)} onOpenTab={vi.fn()} />);
    const link = await screen.findByTestId('device-overview-open-alerts');
    expect(link).toHaveTextContent("Couldn't load open alerts");
    expect(link).toHaveAttribute('href', '#alerts');
    expect(screen.queryByText('No open alerts')).toBeNull();
  });

  it('keeps the authoritative count when the preview read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(fetchWithAuth).mockRejectedValue(new Error('network'));
    render(<DeviceOverviewState deviceId="dev-1" status="online" lastSeen={minutesAgo(1)} alertCount={2} onOpenTab={vi.fn()} />);
    expect(screen.getByTestId('device-overview-open-alerts')).toHaveTextContent('2 open alerts');
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
    expect(screen.queryByText('No open alerts')).toBeNull();
  });

  it('without a count, links to the tab instead of printing the capped preview length', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(
      jsonResponse({ data: [1, 2, 3].map((n) => ({ id: `a${n}`, title: `Alert ${n}`, severity: 'low' })) }),
    );
    render(<DeviceOverviewState deviceId="dev-1" status="online" lastSeen={minutesAgo(1)} onOpenTab={vi.fn()} />);
    await screen.findByTestId('device-overview-alert-a3');
    expect(screen.getByTestId('device-overview-open-alerts')).toHaveTextContent('View alerts');
  });

  it('collapses to one muted line when nothing is open', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({ data: [] }));
    render(
      <DeviceOverviewState
        deviceId="dev-1"
        status="online"
        lastSeen={minutesAgo(1)}
        alertCount={0}
        ticketCount={0}
        onOpenTab={vi.fn()}
      />,
    );
    const block = screen.getByTestId('device-overview-state');
    expect(await within(block).findByText('No open alerts')).toBeInTheDocument();
    expect(screen.queryByTestId('device-overview-open-tickets')).toBeNull();
  });
});
