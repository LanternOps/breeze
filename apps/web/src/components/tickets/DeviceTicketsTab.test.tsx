import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceTicketsTab from './DeviceTicketsTab';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));
vi.mock('../../lib/ticketConfigApi', async (orig) => ({
  ...(await orig<object>()),
  fetchTicketConfig: vi.fn(async () => ({ statuses: [], priorities: { urgent: { label: 'P1' } } })),
}));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));

const ticket = (n: number, over: object = {}) => ({
  id: `t${n}`, internalNumber: `T-${n}`, subject: `Printer ${n}`, status: 'open', priority: 'normal', source: 'portal',
  orgId: 'org-device', orgName: 'Contoso', deviceId: 'dev-1', deviceHostname: 'WS-01', assignedTo: null, assigneeName: null,
  categoryId: null, dueDate: null, slaBreachedAt: null, firstResponseAt: null,
  createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
});
const answer = (data: unknown[], total = data.length) => ({ ok: true, json: async () => ({ data, pagination: { total } }) });
const urls = () => fetchWithAuth.mock.calls.map(([url]) => String(url));

describe('DeviceTicketsTab', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/devices/dev-1#tickets');
    navigateTo.mockReset();
    fetchWithAuth.mockReset();
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ data: [] }) });
  });

  // #11644: the tab is pinned to one device, so its request must carry the
  // device's own org — not the org switcher's ambient org, which would AND to
  // zero rows for a device in a different org.
  it('pins the tickets request to the device org, not the ambient switcher org', async () => {
    render(<DeviceTicketsTab deviceId="dev-1" orgId="org-device" />);
    await waitFor(() => expect(screen.getByTestId('device-tickets-empty')).toBeInTheDocument());

    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    const [url, options] = fetchWithAuth.mock.calls[0]!;
    expect(url).toBe('/tickets?deviceId=dev-1&sort=newest&limit=50&page=1');
    expect(options).toMatchObject({ orgIdOverride: 'org-device' });
  });

  it('does not pin an org when the device org is unknown', async () => {
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await waitFor(() => expect(screen.getByTestId('device-tickets-empty')).toBeInTheDocument());
    const [, options] = fetchWithAuth.mock.calls[0]!;
    expect(options?.orgIdOverride).toBeUndefined();
  });

  it('shows what the ticket queue shows: owner, requester, the partner\'s own names, and unread replies', async () => {
    fetchWithAuth.mockResolvedValue(answer([ticket(1, { priority: 'urgent', assignedTo: 'u-1', assigneeName: 'Dana Fox', submitterName: 'Kim', unreadReplies: 2, status: 'pending', statusName: 'Waiting for parts' })]));
    render(<DeviceTicketsTab deviceId="dev-1" orgId="org-device" />);
    const row = await screen.findByTestId('ticket-row-t1');
    for (const text of ['T-1', 'Printer 1', 'Dana Fox', 'Kim', 'Waiting for parts']) expect(row).toHaveTextContent(text);
    await waitFor(() => expect(screen.getByTestId('ticket-priority-chip-t1')).toHaveTextContent('P1'));
    expect(screen.getByTestId('ticket-row-unread-t1')).toHaveTextContent('2');
    // The record names the device and its organization already.
    expect(row).not.toHaveTextContent('WS-01');
    expect(row).not.toHaveTextContent('Contoso');
  });

  it('a row opens its ticket, by click and by Enter', async () => {
    fetchWithAuth.mockResolvedValue(answer([ticket(1), ticket(2)]));
    render(<DeviceTicketsTab deviceId="dev-1" />);
    fireEvent.click(await screen.findByTestId('ticket-row-t2'));
    expect(navigateTo).toHaveBeenLastCalledWith('/tickets/t2');
    fireEvent.keyDown(screen.getByTestId('ticket-row-t1'), { key: 'Enter' });
    expect(navigateTo).toHaveBeenLastCalledWith('/tickets/t1');
  });

  it('older tickets are on the next page', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => answer([ticket(url.includes('page=2') ? 51 : 1)], 63));
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await screen.findByTestId('ticket-row-t1');
    fireEvent.click(screen.getByTestId('device-tickets-pager-next'));
    expect(await screen.findByTestId('ticket-row-t51')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-row-t1')).toBeNull();
    expect(urls().at(-1)).toContain('page=2');
  });

  it('the late answer for another device is dropped', async () => {
    let release!: () => void;
    fetchWithAuth.mockImplementation((url: string) => (url.includes('dev-1')
      ? new Promise((resolve) => { release = () => resolve(answer([ticket(1)])); })
      : Promise.resolve(answer([ticket(2)]))));
    const { rerender } = render(<DeviceTicketsTab deviceId="dev-1" />);
    rerender(<DeviceTicketsTab deviceId="dev-2" />);
    await screen.findByTestId('ticket-row-t2');
    await act(async () => { release(); });
    expect(screen.getByTestId('ticket-row-t2')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-row-t1')).toBeNull();
  });

  it('the page is in the address, beside the open tab, and a reload shows it again', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => answer([ticket(url.includes('page=2') ? 51 : 1)], 63));
    const { unmount } = render(<DeviceTicketsTab deviceId="dev-1" />);
    await screen.findByTestId('ticket-row-t1');
    fireEvent.click(screen.getByTestId('device-tickets-pager-next'));
    await screen.findByTestId('ticket-row-t51');
    expect(window.location.hash).toBe('#tickets&tickets.page=2');
    unmount();
    fetchWithAuth.mockClear();
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await screen.findByTestId('ticket-row-t51');
    expect(urls()).toEqual(['/tickets?deviceId=dev-1&sort=newest&limit=50&page=2']);
  });

  it('a device that moved to another organization is read there; the former read is stopped and its answer dropped', async () => {
    let release!: () => void;
    fetchWithAuth.mockImplementation((_url: string, options: { orgIdOverride?: string }) => (options.orgIdOverride === 'org-a'
      ? new Promise((resolve) => { release = () => resolve(answer([ticket(1)])); })
      : Promise.resolve(answer([ticket(2)]))));
    const { rerender } = render(<DeviceTicketsTab deviceId="dev-1" orgId="org-a" />);
    await waitFor(() => expect(release).toBeDefined());
    const { signal } = fetchWithAuth.mock.calls[0]![1] as { signal: AbortSignal };
    expect(signal.aborted).toBe(false);
    rerender(<DeviceTicketsTab deviceId="dev-1" orgId="org-b" />);
    expect(signal.aborted).toBe(true);
    await screen.findByTestId('ticket-row-t2');
    await act(async () => { release(); });
    expect(screen.queryByTestId('ticket-row-t1')).toBeNull();
  });

  it('the subject is a link to the ticket, and the row stays one tab stop', async () => {
    fetchWithAuth.mockResolvedValue(answer([ticket(1)]));
    render(<DeviceTicketsTab deviceId="dev-1" />);
    const link = await screen.findByTestId('ticket-subject-link-t1');
    expect(link).toHaveTextContent('Printer 1');
    expect(link).toHaveAttribute('href', '/tickets/t1');
    expect(link).toHaveAttribute('tabindex', '-1');
    // A new tab is the browser's: the page stays where it is.
    fireEvent.click(link, { ctrlKey: true });
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(navigateTo.mock.calls).toEqual([['/tickets/t1']]);
  });

  it('a failed read offers Retry; a refusal does not', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    const { unmount } = render(<DeviceTicketsTab deviceId="dev-1" />);
    fetchWithAuth.mockResolvedValue(answer([ticket(1)]));
    fireEvent.click(await screen.findByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('ticket-row-t1')).toBeInTheDocument();
    unmount();
    fetchWithAuth.mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });
    render(<DeviceTicketsTab deviceId="dev-1" />);
    expect(await screen.findByTestId('device-tickets-error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });
});
