import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

type StreamEvent = { type: string };
const stream = vi.hoisted(() => ({ onEvent: undefined as ((event: StreamEvent) => void) | undefined }));

vi.mock('../../stores/auth', async importOriginal => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn()
}));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: (options: { onEvent: (event: StreamEvent) => void }) => {
    stream.onEvent = options.onEvent;
    return { subscribe: vi.fn(), unsubscribe: vi.fn() };
  }
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/notificationChime', () => ({ playNotificationChime: vi.fn() }));

import NotificationCenter, { normalizeNotification } from './NotificationCenter';
import ToastContainer from '../shared/Toast';
import { fetchWithAuth } from '../../stores/auth';
import { useDockStore } from '../../stores/dockStore';
import { navigateTo } from '@/lib/navigation';

const metadata = { reason: 'requester_reply', ticketId: 't1', commentId: 'c1' };
const row = { id: 'n1', type: 'ticket', title: 'Dana replied on T-2026-0042', message: null, metadata };

it('keeps string reply fields and links to the comment or ticket, respecting stored links', () => {
  expect(normalizeNotification(row, 0)).toMatchObject({ ...metadata, href: '/tickets#t1&comment=c1' });
  expect(normalizeNotification({ ...row, link: '/stored' }, 0).href).toBe('/stored');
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
  render(<><input /><NotificationCenter /><ToastContainer /></>);
  await screen.findByText('1');
  expect(screen.queryByTestId('toast')).toBeNull();
  const input = screen.getByRole('textbox');
  input.focus();
  act(() => stream.onEvent?.({ type: 'notification.created' }));
  await screen.findByText(row.title, {}, { timeout: 3000 });
  expect(screen.getAllByTestId('toast')).toHaveLength(1);
  expect(screen.getByTestId('toast')).toHaveAttribute('data-toast-type', 'info');
  expect(input).toHaveFocus();
  expect(useDockStore.getState().active).toBe('help');
  await userEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(navigateTo).toHaveBeenCalledWith('/tickets#t1&comment=c1');
});
