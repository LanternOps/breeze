// Dozens of waiting commands must not push the rest of the record down.
import '@/lib/i18n';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import DeviceQueuedActions from './DeviceQueuedActions';
import { fetchWithAuth } from '@/stores/auth';

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { permissions: [{ resource: 'devices', action: 'execute' }] } }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const command = (id: string, type = 'software_install') => ({ id, type, createdAt: '2026-09-01T00:00:00.000Z', deliverBy: null, createdBy: null });
const many = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => command(`${prefix}-${i}`));
// The choice outlives the card, so each test has a device of its own.
let count = 0;
const show = (pending: unknown[], sent: unknown[] = []) => {
  const deviceId = `dev-${++count}`;
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(JSON.stringify(
    String(url).endsWith('/cancel') ? { success: true } : { data: String(url).includes('status=sent') ? sent : pending },
  ), { status: 200 }));
  render(<DeviceQueuedActions deviceId={deviceId} />);
  return deviceId;
};
const waiting = () => screen.queryAllByTestId('queued-action-row').length;
const running = () => screen.queryAllByTestId('power-hold-running-row').length;
const toggle = () => screen.queryByTestId('queued-actions-toggle');

describe('DeviceQueuedActions: the number of rows', () => {
  it('shows five and then all of them, and five again, with the focus left on the button', async () => {
    show(many(12, 'a'));
    await waitFor(() => expect(waiting()).toBe(5));
    expect(toggle()).toHaveTextContent('Show all (12)');
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle()!);
    expect(waiting()).toBe(12);
    expect(toggle()).toHaveTextContent('Show fewer');
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(toggle()).toHaveFocus();
    await userEvent.click(toggle()!);
    expect(waiting()).toBe(5);
  });

  it('has no button for five or fewer', async () => {
    show(many(5, 'a'));
    await waitFor(() => expect(waiting()).toBe(5));
    expect(toggle()).toBeNull();
  });

  it('gives the running ones the first of the five places', async () => {
    show([command('r', 'reboot'), ...many(4, 'a')], many(3, 's'));
    await waitFor(() => expect(running()).toBe(3));
    expect(waiting()).toBe(2);
    expect(toggle()).toHaveTextContent('Show all (8)');
    await userEvent.click(toggle()!);
    expect([running(), waiting()]).toEqual([3, 5]);
  });

  it('cuts the running ones too', async () => {
    show([command('r', 'reboot')], many(9, 's'));
    await waitFor(() => expect(running()).toBe(5));
    expect(waiting()).toBe(0);
    expect(screen.getByTestId('power-hold-banner')).toHaveTextContent('Reboot is waiting');
    expect(toggle()).toHaveTextContent('Show all (10)');
  });

  it.each([
    ['the waiting ones', many(50, 'a'), [], 'Show all (50 or more)'],
    ['the running ones', [command('r', 'reboot')], many(50, 's'), 'Show all (51 or more)'],
  ])('says "or more" when as many of %s came as were asked for', async (_what, pending, sent, text) => {
    show(pending, sent);
    await waitFor(() => expect(toggle()).toHaveTextContent(text));
  });

  it('keeps the choice for this device while the card is away, as on another tab, and not for another device', async () => {
    const deviceId = show(many(7, 'a'));
    await waitFor(() => expect(waiting()).toBe(5));
    await userEvent.click(toggle()!);
    cleanup();
    render(<DeviceQueuedActions deviceId={deviceId} />);
    await waitFor(() => expect(waiting()).toBe(7));
    cleanup();
    show(many(7, 'b'));
    await waitFor(() => expect(waiting()).toBe(5));
  });

  it('the next one moves up when a row is cancelled', async () => {
    show(many(7, 'a'));
    await waitFor(() => expect(waiting()).toBe(5));
    await userEvent.click(within(screen.getAllByTestId('queued-action-row')[0]!).getByTestId('queued-action-cancel'));
    await waitFor(() => expect(toggle()).toHaveTextContent('Show all (6)'));
    expect(waiting()).toBe(5);
  });

  it('reads again after a cancel when the answer was full, since more may wait on the server', async () => {
    show(many(50, 'a'));
    await waitFor(() => expect(waiting()).toBe(5));
    await userEvent.click(within(screen.getAllByTestId('queued-action-row')[0]!).getByTestId('queued-action-cancel'));
    const reads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => String(url).includes('status=pending')).length;
    await waitFor(() => expect(reads()).toBe(2));
  });

  it('only the heading of the running ones is a live region, so "Show all" is not read out row by row', async () => {
    show([command('r', 'reboot')], many(9, 's'));
    await waitFor(() => expect(running()).toBe(5));
    expect(screen.getByRole('status')).toHaveTextContent(/^Reboot is waiting for a running command$/);
  });
});
