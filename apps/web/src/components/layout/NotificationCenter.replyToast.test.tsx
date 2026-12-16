import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { notifyCreated } from './notificationStreamTestKit';

vi.mock('../../stores/auth', async importOriginal => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn()
}));
vi.mock('../../hooks/useEventStream', () => import('./notificationStreamTestKit'));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/notificationChime', () => ({ playNotificationChime: vi.fn() }));

import NotificationCenter, { normalizeNotification } from './NotificationCenter';
import ToastContainer from '../shared/Toast';
import { fetchWithAuth } from '../../stores/auth';
import { useDockStore } from '../../stores/dockStore';
import { resetTicketSessionStoreForTests, useTicketSessionStore, type CarriedTicket } from '../../stores/ticketSessionStore';
import { navigateTo } from '@/lib/navigation';
import { NOTIFICATIONS_CHANGED_EVENT, onTicketRepliesArrived } from '@/lib/notificationsChanged';

const metadata = { reason: 'requester_reply', ticketId: 't1', commentId: 'c1' };
const row = { id: 'n1', type: 'ticket', title: 'Dana replied on T-2026-0042', message: null, metadata };

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockReset();
});

afterEach(() => {
  resetTicketSessionStoreForTests();
  useDockStore.setState({ active: null });
});

it('keeps string reply fields and links to the comment or ticket, respecting stored links', () => {
  expect(normalizeNotification(row, 0)).toMatchObject({ ...metadata, href: '/tickets#t1&comment=c1' });
  expect(normalizeNotification({ ...row, link: '/stored' }, 0).href).toBe('/stored');
  // The API stores `/tickets#<number>` on the bell row (W03); the anchor is added to it.
  expect(normalizeNotification({ ...row, link: '/tickets#T-2026-0042' }, 0).href)
    .toBe('/tickets#T-2026-0042&comment=c1');
  expect(normalizeNotification({ ...row, link: '/tickets#T-2026-0042&comment=c9' }, 0).href)
    .toBe('/tickets#T-2026-0042&comment=c9');
  expect(normalizeNotification({ ...row, link: '/tickets#T-2026-0042', metadata: { ...metadata, commentId: undefined } }, 0).href)
    .toBe('/tickets#T-2026-0042');
  expect(normalizeNotification({ ...row, metadata: { ...metadata, commentId: 3 } }, 0).href).toBe('/tickets#t1');
  const other = normalizeNotification({ ...row, metadata: { reason: 1, ticketId: {}, commentId: false } }, 0);
  expect(other.href).toBe('/tickets');
  expect([other.reason, other.ticketId, other.commentId]).toEqual([undefined, undefined, undefined]);
  expect(normalizeNotification({ ...row, metadata: { ...metadata, reason: 'assigned' } }, 0).href).toBe('/tickets');
});

it('toasts only the new reply after a stream nudge without moving focus or switching tools', async () => {
  const old = { ...row, id: 'old', title: 'Earlier reply', metadata: { ...metadata, ticketId: 'old' } };
  vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json([old])).mockResolvedValue(Response.json([row, old]));
  useDockStore.setState({ active: 'help' });
  const view = () => <><input /><NotificationCenter /><ToastContainer /></>;
  const { rerender } = await act(async () => render(view()));
  expect(screen.getByText('1')).toBeInTheDocument();
  expect(screen.queryByTestId('toast')).toBeNull();
  const input = screen.getByRole('textbox');
  input.focus();
  await notifyCreated(() => rerender(view()));
  expect(screen.getByText(row.title)).toBeInTheDocument();
  expect(screen.getAllByTestId('toast')).toHaveLength(1);
  expect(screen.getByTestId('toast')).toHaveAttribute('data-toast-type', 'info');
  expect(input).toHaveFocus();
  expect(useDockStore.getState().active).toBe('help');
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Open' }));
  expect(navigateTo).toHaveBeenCalledWith('/tickets#t1&comment=c1');
});

it.each(['page', 'dock'])('counts a reply to the ticket in the %s but only toasts another ticket', async surface => {
  const carried: CarriedTicket = {
    ticketId: 't1', orgId: 'o1', number: 'T-2026-0042', subject: 'Help',
    deviceId: null, deviceHostname: null, osAccount: null,
  };
  useTicketSessionStore.setState(surface === 'page' ? { pageTicketId: 't1' } : { carried });
  const old = { ...row, id: 'old', title: 'Earlier reply', metadata: { ...metadata, ticketId: 'old' } };
  const other = {
    ...row, id: 'n2', title: 'Sam replied on T-2026-0043', metadata: { ...metadata, ticketId: 't2', commentId: 'c2' },
  };
  vi.mocked(fetchWithAuth)
    .mockResolvedValueOnce(Response.json([old]))
    .mockResolvedValueOnce(Response.json([row, old]))
    .mockResolvedValueOnce(Response.json([other, row, old]));
  await act(async () => { render(<><NotificationCenter /><ToastContainer /></>); });
  expect(screen.getByText('1')).toBeInTheDocument();
  await notifyCreated();
  expect(screen.getByText('2')).toBeInTheDocument();
  expect(screen.queryByTestId('toast')).toBeNull();

  await notifyCreated();
  expect(screen.getByTestId('toast')).toContainElement(screen.getByText(other.title));
  expect(screen.getByText('3')).toBeInTheDocument();
});

it('refetches when a thread marks its replies read, so the count drops without waiting for the poll', async () => {
  vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json([row])).mockResolvedValue(Response.json([{ ...row, read: true }]));
  await act(async () => { render(<NotificationCenter />); });
  expect(screen.getByRole('button', { name: /1 unread/ })).toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED_EVENT)); });
  expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument();
  expect(fetchWithAuth).toHaveBeenCalledTimes(2);
});

it('tells the ticket list which tickets got new unread replies, never the backlog (#14032)', async () => {
  const old = { ...row, id: 'old', title: 'Earlier reply', metadata: { ...metadata, ticketId: 'old' } };
  const second = { ...row, id: 'n2', metadata: { ...metadata, commentId: 'c2' } };
  const approval = { id: 'a1', type: 'approval', title: 'Approve', message: null, metadata: {} };
  vi.mocked(fetchWithAuth)
    .mockResolvedValueOnce(Response.json([old]))
    .mockResolvedValue(Response.json([second, row, approval, old]));
  const heard: Record<string, number>[] = [];
  const stop = onTicketRepliesArrived((counts) => heard.push(counts));
  try {
    await act(async () => { render(<NotificationCenter />); });
    expect(heard).toEqual([]);
    await notifyCreated();
    expect(heard).toEqual([{ t1: 2 }]);
    await notifyCreated();
    expect(heard).toHaveLength(1);
  } finally {
    stop();
  }
});
