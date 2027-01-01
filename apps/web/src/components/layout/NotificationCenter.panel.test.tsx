import '@/lib/i18n';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import NotificationCenter from './NotificationCenter';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';

const fetchMock = vi.mocked(fetchWithAuth);
const navigateMock = vi.mocked(navigateTo);

const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const reply = {
  id: 'n1', type: 'ticket', title: 'Dana replied on T-1', message: 'Thanks',
  createdAt: '2026-12-10T00:00:00.000Z', read: true, link: '/tickets#T-1',
};

beforeEach(() => {
  fetchMock.mockReset();
  navigateMock.mockReset();
  fetchMock.mockResolvedValue(json({ notifications: [reply] }));
});

async function openPanel() {
  render(<NotificationCenter />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: /notifications/i }));
  return user;
}

describe('the number on the bell', () => {
  const unread = (n: number) => Array.from({ length: n }, (_, i) => ({ ...reply, id: `u${i}`, read: false }));
  const bell = () => screen.getByRole('button', { name: /notifications/i });

  it('is the count of the server, also for rows that were not loaded, and Mark all read clears it', async () => {
    fetchMock.mockResolvedValue(json({ notifications: unread(50), total: 80, unreadCount: 73 }));
    const user = await openPanel();
    await waitFor(() => expect(bell()).toHaveTextContent('73'));
    await user.click(screen.getByRole('button', { name: /mark all read/i }));
    expect(bell()).toHaveTextContent('');
  });

  it('Mark all read reaches unread rows that were not loaded', async () => {
    fetchMock.mockResolvedValue(json({ notifications: [reply], total: 60, unreadCount: 3 }));
    const user = await openPanel();
    await waitFor(() => expect(bell()).toHaveTextContent('3'));
    await user.click(screen.getByRole('button', { name: /mark all read/i }));
    expect(fetchMock).toHaveBeenCalledWith('/notifications/read', expect.objectContaining({ method: 'PATCH' }));
    expect(bell()).toHaveTextContent('');
  });

  it('says "50+" for a full page that nobody counted', async () => {
    fetchMock.mockResolvedValue(json({ notifications: unread(50) }));
    render(<NotificationCenter />);
    await waitFor(() => expect(bell()).toHaveTextContent('50+'));
  });
});

describe('NotificationCenter panel (#14038)', () => {
  // The header is transition:persist, so the bell survives the page change and
  // its panel stayed open over the page it had just opened.
  it('closes the panel when a notification is opened', async () => {
    const user = await openPanel();
    await user.click(await screen.findByText('Dana replied on T-1'));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/tickets#T-1'));
    expect(screen.queryByText('Dana replied on T-1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /notifications/i })).toHaveAttribute('aria-expanded', 'false');
  });

  // Anchored to the bell's right edge, the 380px panel started 76px left of
  // the screen at 390 wide: the bell is not the rightmost header control.
  it('spans the viewport below sm and anchors to the bell from sm up', async () => {
    await openPanel();
    const panel = screen.getByTestId('notification-panel');
    const classes = panel.className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(['fixed', 'inset-x-3', 'sm:absolute', 'sm:inset-x-auto', 'sm:right-0', 'sm:w-[380px]']));
    expect(classes).not.toContain('w-[380px]');
  });
});
