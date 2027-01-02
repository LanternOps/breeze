// #14905: what the customer writes while a reply is being written comes into the conversation.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../../lib/ticketConfigApi', async (original) => ({
  ...(await original<typeof import('../../lib/ticketConfigApi')>()), fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock('./TicketPartsCard', () => ({ default: () => null }));
vi.mock('./TicketLinksCard', () => ({ default: () => null }));
vi.mock('./TicketChecklistCard', () => ({ default: () => null }));
vi.mock('./TicketTimeBilling', () => ({ default: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import TicketWorkbench from './TicketWorkbench';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { resetTicketSessionStoreForTests } from '../../stores/ticketSessionStore';
import { clearTicketComposerDrafts } from '../../lib/ticketComposerDrafts';
import { makeTicketDetail } from './ticketRecordTestHelpers';

const wrote = (id: string, content: string) => ({
  id, userId: null, portalUserId: 'p-1', authorName: 'Pat', authorType: 'portal', authorRole: 'requester', commentType: 'comment',
  content, isPublic: true, oldValue: null, newValue: null, createdAt: new Date().toISOString(),
});
let comments: unknown[];
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  resetTicketSessionStoreForTests();
  clearTicketComposerDrafts();
  useAuthStore.setState({ user: { id: 'u-1' } as never });
  comments = [wrote('c-1', 'It is broken')];
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => Response.json(url === '/tickets/tk-1'
    ? { data: makeTicketDetail({ id: 'tk-1', status: 'open', comments } as never) } : { success: true }));
});
afterEach(() => { resetTicketSessionStoreForTests(); vi.useRealTimers(); });

it('the message stands in the conversation, the rows above it, the text and the focus stay', async () => {
  render(<TicketWorkbench ticketId="tk-1" />);
  await pass(100);
  const earlier = screen.getByText('It is broken');
  const box = screen.getByTestId('ticket-composer-input');
  box.focus();
  fireEvent.change(box, { target: { value: 'Hello' } });
  const scrolled = vi.spyOn(Element.prototype, 'scrollTop', 'set');
  comments = [...comments, wrote('c-2', 'It works again')];
  await pass(30_100);
  expect(screen.getByText('It works again')).toBeInTheDocument();
  expect(screen.getByTestId('ticket-composer-others')).toHaveTextContent('The customer wrote at');
  expect(screen.getByText('It is broken')).toBe(earlier);
  expect(screen.getByTestId('ticket-composer-input')).toBe(box);
  expect(box).toHaveValue('Hello');
  expect(box).toHaveFocus();
  expect(scrolled).not.toHaveBeenCalled();
});
