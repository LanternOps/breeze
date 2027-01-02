import { applyLocale, i18n } from '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyCreated } from './notificationStreamTestKit';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn()
}));
vi.mock('../../hooks/useEventStream', () => import('./notificationStreamTestKit'));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/notificationChime', () => ({ playNotificationChime: vi.fn() }));

import NotificationCenter from './NotificationCenter';
import { fetchWithAuth } from '../../stores/auth';
import { playNotificationChime } from '@/lib/notificationChime';

const fetchMock = vi.mocked(fetchWithAuth);
const chimeMock = vi.mocked(playNotificationChime);

const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const row = (id: string, type: string, read = false, metadata?: Record<string, unknown>) => ({
  id,
  type,
  ...(metadata ? { metadata } : {}),
  title: `Title ${id}`,
  message: 'Message',
  createdAt: '2026-11-15T00:00:00.000Z',
  read
});

const bell = () => screen.getByRole('button', { name: /notifications/i });

// Serve `first` on mount, then `second` on the live-nudge refetch.
const arrive = async (first: unknown[], second: unknown[]) => {
  fetchMock.mockResolvedValueOnce(json({ notifications: first }));
  fetchMock.mockResolvedValue(json({ notifications: second }));
  await act(async () => { render(<NotificationCenter />); });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await notifyCreated();
  expect(fetchMock).toHaveBeenCalledTimes(2);
};

beforeEach(() => {
  fetchMock.mockReset();
  chimeMock.mockReset();
  window.localStorage.clear();
});

describe('NotificationCenter and the language of the page', () => {
  afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

  it('reads once while the page opens, also when the texts arrive later; a live nudge still reads', async () => {
    fetchMock.mockResolvedValue(json({ notifications: [] }));
    await act(async () => { render(<NotificationCenter />); });
    await act(async () => { await applyLocale('de-DE'); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await notifyCreated();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('NotificationCenter ring on new notifications', () => {
  it('stays quiet for unread rows that were already there on first load', async () => {
    fetchMock.mockResolvedValue(json({ notifications: [row('a1', 'approval')] }));
    await act(async () => { render(<NotificationCenter />); });

    const trigger = bell();
    expect(screen.getByText('1')).toBeInTheDocument();

    expect(trigger).not.toHaveAttribute('data-ringing');
    expect(chimeMock).not.toHaveBeenCalled();
  });

  it('rings the bell and chimes when a new unread approval arrives', async () => {
    await arrive([row('a1', 'approval')], [row('a2', 'approval'), row('a1', 'approval')]);

    expect(bell()).toHaveAttribute('data-ringing', 'true');
    expect(chimeMock).toHaveBeenCalledTimes(1);
  });

  // "Approval granted", "denied", "expired" share the approval type, but nobody
  // is waiting on this person: the bell swings, the chime stays for requests.
  it('rings without a chime for an approval OUTCOME notice', async () => {
    await arrive([], [row('o1', 'approval', false, { intentId: 'i-1', outcome: 'ai.intent.completed', status: 'completed' })]);

    expect(bell()).toHaveAttribute('data-ringing', 'true');
    expect(chimeMock).not.toHaveBeenCalled();
  });

  it('stays muted after a reload when the sound was switched off earlier', async () => {
    window.localStorage.setItem('breeze-notification-sound', 'off');
    await arrive([], [row('a1', 'approval')]);

    expect(bell()).toHaveAttribute('data-ringing', 'true');
    expect(chimeMock).not.toHaveBeenCalled();
  });

  it('rings without a chime for a new unread non-approval row', async () => {
    await arrive([], [row('d1', 'device')]);

    expect(bell()).toHaveAttribute('data-ringing', 'true');
    expect(chimeMock).not.toHaveBeenCalled();
  });

  it('does not ring for a new row that is already read', async () => {
    await arrive([], [row('a1', 'approval', true)]);

    expect(bell()).not.toHaveAttribute('data-ringing');
    expect(chimeMock).not.toHaveBeenCalled();
  });

  it('does not chime once the sound is switched off, and remembers the choice', async () => {
    fetchMock.mockResolvedValueOnce(json({ notifications: [] }));
    fetchMock.mockResolvedValue(json({ notifications: [row('a1', 'approval')] }));
    await act(async () => { render(<NotificationCenter />); });

    const user = userEvent.setup();
    await user.click(bell());
    const toggle = screen.getByRole('button', { name: /mute approval sound/i });
    await user.click(toggle);
    expect(window.localStorage.getItem('breeze-notification-sound')).toBe('off');

    await notifyCreated();
    expect(bell()).toHaveAttribute('data-ringing', 'true');
    expect(chimeMock).not.toHaveBeenCalled();
  });

  // Some notifications have no live event, so only the poll brings them to a hidden tab.
  it('chimes in a hidden tab for an approval that only the poll finds', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      fetchMock.mockResolvedValueOnce(json({ notifications: [] }));
      fetchMock.mockResolvedValue(json({ notifications: [row('a1', 'approval')] }));
      await act(async () => { render(<NotificationCenter />); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(chimeMock).toHaveBeenCalledTimes(1);
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });
});
