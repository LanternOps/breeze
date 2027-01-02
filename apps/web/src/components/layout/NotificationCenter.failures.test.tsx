import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyCreated } from './notificationStreamTestKit';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../hooks/useEventStream', () => import('./notificationStreamTestKit'));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import NotificationCenter from './NotificationCenter';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (status: number, payload: unknown = {}): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;
const row = (id: string, read = false) => ({
  id, type: 'device', title: `Title ${id}`, message: 'Message', createdAt: '2026-11-15T00:00:00.000Z', read,
});
const list = (...rows: unknown[]) => answer(200, { notifications: rows });
const pending = () => {
  let settle!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => { settle = resolve; });
  return { promise, settle };
};

const bell = () => screen.getByRole('button', { name: /notifications/i, expanded: true });
async function openWith(first: Response) {
  fetchMock.mockResolvedValueOnce(first);
  await act(async () => { render(<NotificationCenter />); });
  await userEvent.click(screen.getByRole('button', { name: /notifications/i }));
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('the bell when the server does not answer', () => {
  it.each([403, 500, 503])('keeps the rows and the unread number after a %i and says that they may be old', async (status) => {
    await openWith(list(row('a')));
    fetchMock.mockResolvedValue(answer(status));
    await notifyCreated();

    expect(screen.getByText('Title a')).toBeInTheDocument();
    expect(bell()).toHaveAccessibleName('Notifications, 1 unread');
    expect(screen.getByText(/could not be refreshed/i)).toBeInTheDocument();
    expect(screen.queryByText('No notifications yet.')).toBeNull();
  });

  it('keeps the rows when the request itself fails, and a later answer takes the notice away', async () => {
    await openWith(list(row('a')));
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await notifyCreated();
    expect(screen.getByText('Title a')).toBeInTheDocument();
    expect(screen.getByText(/could not be refreshed/i)).toBeInTheDocument();
    expect(screen.queryByText('Failed to fetch')).toBeNull();

    fetchMock.mockResolvedValueOnce(list(row('b')));
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Title b')).toBeInTheDocument();
    expect(screen.queryByText(/could not be refreshed/i)).toBeNull();
  });

  it('offers no Retry over the old rows when the server refused', async () => {
    await openWith(list(row('a')));
    fetchMock.mockResolvedValue(answer(403));
    await notifyCreated();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('never calls an inbox empty that was not read, and reads it again on Retry', async () => {
    await openWith(answer(503));
    expect(screen.queryByText('No notifications yet.')).toBeNull();
    expect(screen.queryByText('0 unread')).toBeNull();
    expect(bell()).toHaveAccessibleName('Could not check for notifications');
    expect(screen.getByText('The notifications could not be loaded')).toBeInTheDocument();

    fetchMock.mockResolvedValueOnce(list(row('a')));
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Title a')).toBeInTheDocument();
    expect(bell()).toHaveAccessibleName('Notifications, 1 unread');
  });

  it('says that access is missing when the first read is refused', async () => {
    await openWith(answer(403));
    expect(screen.getByTestId('notifications-error')).toHaveTextContent(/permission|access/i);
    expect(screen.queryByText('No notifications yet.')).toBeNull();
  });

  it('still says that an inbox is empty when it is', async () => {
    await openWith(list());
    expect(screen.getByText('No notifications yet.')).toBeInTheDocument();
  });
});

describe('the open panel while it is read again', () => {
  it('leaves the rows where they are', async () => {
    await openWith(list(row('a')));
    const next = pending();
    fetchMock.mockReturnValueOnce(next.promise);
    await notifyCreated();
    expect(screen.getByText('Title a')).toBeInTheDocument();
    expect(screen.queryByText(/loading/i)).toBeNull();
    await act(async () => { next.settle(list(row('b'))); });
    expect(screen.getByText('Title b')).toBeInTheDocument();
  });

  it('drops an older answer that arrives after a newer one', async () => {
    await openWith(list(row('a')));
    const older = pending();
    fetchMock.mockReturnValueOnce(older.promise).mockResolvedValueOnce(list(row('new')));
    await notifyCreated();
    await notifyCreated();
    expect(screen.getByText('Title new')).toBeInTheDocument();
    await act(async () => { older.settle(answer(503)); });
    expect(screen.queryByText(/could not be refreshed/i)).toBeNull();
    expect(screen.getByText('Title new')).toBeInTheDocument();
  });
});

it.each([
  ['Mark read', 'The notifications could not be changed'],
  ['Mark all read', 'The notifications could not be changed'],
  ['Clear all', 'The notifications could not be cleared'],
])('keeps the rows when "%s" fails, and says so', async (action, message) => {
  await openWith(list(row('a')));
  fetchMock.mockResolvedValueOnce(answer(500)).mockResolvedValueOnce(list(row('a')));
  await userEvent.click(screen.getByRole('button', { name: action }));
  if (action === 'Clear all') await userEvent.click(screen.getByRole('button', { name: /confirm|clear/i }));
  await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message })));
  expect(screen.getByText('Title a')).toBeInTheDocument();
  expect(bell()).toHaveAccessibleName('Notifications, 1 unread');
});

it('does not show a row as unread again because an answer from before the click comes late', async () => {
  await openWith(list(row('a')));
  const before = pending();
  fetchMock.mockReturnValueOnce(before.promise);
  await notifyCreated();
  fetchMock.mockResolvedValueOnce(answer(200)).mockResolvedValueOnce(list(row('a', true), row('b', true)));
  await userEvent.click(screen.getByRole('button', { name: 'Mark read' }));
  await act(async () => { before.settle(list(row('a'))); });
  expect(bell()).toHaveAccessibleName('Notifications');
  // The read that was dropped is made up for.
  expect(screen.getByText('Title b')).toBeInTheDocument();
});

it('takes back only the change that failed when two are under way', async () => {
  await openWith(list(row('a'), row('b')));
  const first = pending();
  fetchMock.mockReturnValueOnce(first.promise).mockResolvedValueOnce(answer(200));
  await userEvent.click(screen.getAllByRole('button', { name: 'Mark read' })[0]!);
  await userEvent.click(screen.getByRole('button', { name: 'Mark read' }));
  expect(bell()).toHaveAccessibleName('Notifications');
  // The read after the failure is still on its way.
  fetchMock.mockReturnValueOnce(pending().promise);
  await act(async () => { first.settle(answer(500)); });
  expect(bell()).toHaveAccessibleName('Notifications, 1 unread');
});

it('asks the server how the rows stand after a change that failed', async () => {
  await openWith(list(row('a')));
  // The server may have saved it all the same.
  fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(list(row('a', true)));
  await userEvent.click(screen.getByRole('button', { name: 'Mark read' }));
  await vi.waitFor(() => expect(bell()).toHaveAccessibleName('Notifications'));
  expect(fetchMock).toHaveBeenCalledTimes(3);
});
