import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDateTime } from '@/lib/dateTimeFormat';
import DevicePerformanceGraphs from './DevicePerformanceGraphs';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth, registerOrgIdProvider: vi.fn() }));
// The live listing needs devices:execute; the recorded processes do not.
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => false }) }));
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()), ResponsiveContainer: () => null,
}));

const json = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;
const T = ['2026-06-13T10:00:00.000Z', '2026-06-13T11:00:00.000Z', '2026-06-13T12:00:00.000Z'];
let moments: string[];
const samples = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/process-samples'));

beforeEach(() => {
  moments = T;
  window.location.hash = '';
  fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    String(url).includes('/metrics') ? json({ data: moments.map((timestamp) => ({ timestamp, cpu: 1, ram: 2, disk: 3 })) }) : json({ data: [] }));
});

const field = () => screen.findByRole('combobox', { name: 'Processes at' });

describe('Processes at', () => {
  it('offers the moments of the chart, the newest first', async () => {
    moments = ['', ...T];
    render(<DevicePerformanceGraphs deviceId="dev-1" />);
    const options = within(await field()).getAllByRole('option') as HTMLOptionElement[];
    expect(options.map((o) => o.value)).toEqual([...T].reverse());
    expect(options.map((o) => o.textContent)).toEqual([...T].reverse().map((at) => formatDateTime(at)));
    expect(await field()).toHaveValue(T[2]);
  });

  it('shows the processes of the chosen moment by keyboard, and gives the focus back', async () => {
    const user = userEvent.setup();
    render(<DevicePerformanceGraphs deviceId="dev-1" />);
    await user.selectOptions(await field(), T[0]!);
    expect(samples()).toEqual([]);
    (await field()).focus();
    await user.tab();
    const show = screen.getByRole('button', { name: 'Show processes' });
    expect(show).toHaveFocus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    await waitFor(() => expect(samples()).toHaveLength(1));
    expect(decodeURIComponent(samples()[0]!)).toContain(T[0]);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(show).toHaveFocus());
  });

  it('a moment that the new range does not have gives way to the newest one', async () => {
    const user = userEvent.setup();
    render(<DevicePerformanceGraphs deviceId="dev-1" />);
    await user.selectOptions(await field(), T[0]!);
    moments = T.slice(1);
    await act(async () => { await user.click(screen.getByRole('button', { name: '7d' })); });
    await waitFor(async () => expect(await field()).toHaveValue(T[2]));
  });

  it('is not there without a chart, nor on the small chart of the Overview', async () => {
    const { unmount } = render(<DevicePerformanceGraphs deviceId="dev-1" compact />);
    await waitFor(() => expect(screen.queryByText('Loading performance graphs...')).toBeNull());
    expect(screen.queryByLabelText('Processes at')).toBeNull();
    unmount();
    moments = [];
    render(<DevicePerformanceGraphs deviceId="dev-1" />);
    await screen.findByTestId('device-performance-empty');
    expect(screen.queryByLabelText('Processes at')).toBeNull();
  });
});
