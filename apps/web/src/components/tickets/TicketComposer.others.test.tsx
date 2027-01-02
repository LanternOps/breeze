// #14905: the line above the box when another person answered meanwhile.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/stores/auth', async (original) => ({
  ...await original<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn(),
}));
import TicketComposer from './TicketComposer';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '@/stores/ticketSessionStore';
import { clearTicketComposerDrafts } from '@/lib/ticketComposerDrafts';

const id = 'tk-1';
const composer = (key = id) => <TicketComposer draftKey={key} requesterName="Pat" onSend={(c, p) => useTicketSessionStore.getState().send(key, c, p)} />;
const box = () => screen.getByTestId<HTMLTextAreaElement>('ticket-composer-input');
const news = () => screen.getByTestId('ticket-composer-others');
const write = (value: string) => fireEvent.change(box(), { target: { value } });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const calls = (method?: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === method).length;
let comments: unknown[];
let status: string;
const answered = (authorName: string | null) => ({ id: 'c-2', userId: 'u-2', authorName, authorRole: 'technician', commentType: 'comment', isPublic: true, content: 'x', createdAt: new Date().toISOString() });

beforeEach(() => {
  vi.useFakeTimers();
  resetTicketSessionStoreForTests();
  clearTicketComposerDrafts();
  useAuthStore.setState({ user: { id: 'u-1' } as never });
  comments = [];
  status = 'open';
  useTicketSessionStore.getState().registerPage(id, vi.fn());
  useTicketSessionStore.getState().noteThreadShown(id, { id, status: 'open', statusName: null, comments: [] } as never);
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(async (_u, init) => (init?.method ? Response.json({ success: true }) : Response.json({ data: { id, status, statusName: null, comments } })));
});
afterEach(() => { vi.useRealTimers(); });

it('reads the ticket every 30 seconds while there is a reply in the box, and only then', async () => {
  render(composer());
  await pass(60_000);
  expect(calls()).toBe(0);
  write('Hello');
  await pass(60_000);
  expect(calls()).toBe(2);
  // Not for an internal note, and not for an empty box.
  fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
  await pass(60_000);
  expect(calls()).toBe(2);
  fireEvent.click(screen.getByTestId('ticket-composer-tab-reply'));
  write('');
  await pass(60_000);
  expect(calls()).toBe(2);
});

it('says who answered and when, in a region that is there before, and leaves the focus', async () => {
  render(composer());
  expect(news()).toHaveAttribute('role', 'status');
  expect(news()).toBeEmptyDOMElement();
  box().focus();
  write('Hello');
  comments = [answered('Sam')];
  await pass(30_000);
  expect(news()).toHaveTextContent(/^Sam answered at \d{1,2}:\d\d.*\.$/);
  expect(box()).toHaveFocus();
  // Above the box.
  expect(news().compareDocumentPosition(box()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  write('');
  expect(news()).toBeEmptyDOMElement();
});

it('without a name, and with a changed status', async () => {
  render(composer());
  write('Hello');
  comments = [answered(null), { ...answered('Sam'), id: 's', commentType: 'status_change', isPublic: false, newValue: 'pending' }];
  status = 'pending';
  await pass(30_000);
  expect(news()).toHaveTextContent(/Somebody answered at .*\. ?The status is now Pending\./);
});

it('says that the customer wrote, before the status', async () => {
  render(composer());
  write('Hello');
  comments = [{ ...answered('Pat'), userId: null, authorRole: 'requester' }, { ...answered(null), id: 's', userId: null, commentType: 'status_change', isPublic: false, newValue: 'pending' }];
  status = 'pending';
  await pass(30_000);
  expect(news()).toHaveTextContent(/^The customer wrote at \d{1,2}:\d\d.*\. The status is now Pending\.$/);
  expect(box()).toHaveValue('Hello');
});

it('found at Send: the reply stays in the box and is not sent; the next press sends it', async () => {
  render(composer());
  write('Hello');
  // A hidden window does not read.
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  await pass(45_000);
  hidden.mockRestore();
  expect(calls()).toBe(0);
  comments = [answered('Sam')];
  await act(async () => { fireEvent.click(screen.getByTestId('ticket-composer-send')); });
  await pass(0);
  expect(calls('POST')).toBe(0);
  expect(box()).toHaveValue('Hello');
  expect(news()).toHaveTextContent(/Sam answered at/);
  expect(screen.getByTestId('ticket-composer-send-status')).toHaveTextContent('The reply was not sent yet. Press Send again to send it.');
  await act(async () => { fireEvent.click(screen.getByTestId('ticket-composer-send')); });
  await pass(0);
  expect(calls('POST')).toBe(1);
  expect(box()).toHaveValue('');
  expect(news()).toBeEmptyDOMElement();
  expect(screen.getByTestId('ticket-composer-send-status')).toBeEmptyDOMElement();
});

it('another ticket shows nothing of it, and the first one still does when the person comes back', async () => {
  const view = render(composer());
  write('Hello');
  comments = [answered('Sam')];
  await pass(30_000);
  view.rerender(composer('tk-2'));
  expect(news()).toBeEmptyDOMElement();
  view.rerender(composer());
  expect(news()).toHaveTextContent(/Sam answered at/);
});
