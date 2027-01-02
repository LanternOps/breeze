// #14905: the composer while it is not known whether a reply was sent.
import { beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/stores/auth', async (original) => ({
  ...await original<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn(),
}));
import TicketComposer from './TicketComposer';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '@/stores/ticketSessionStore';
import { clearTicketComposerDrafts, getTicketComposerDraft, setTicketComposerDraft } from '@/lib/ticketComposerDrafts';
import { secondLook } from '../../lib/outcomeCheck';

// The second look comes at once here; its wait has its own test (lib/outcomeCheck.test.ts).
secondLook.afterMs = 0;

const composer = (id: string) => (
  <TicketComposer draftKey={id} requesterName="Pat" onSend={(c, p) => useTicketSessionStore.getState().send(id, c, p)} />
);
const box = () => screen.getByTestId<HTMLTextAreaElement>('ticket-composer-input');
const button = () => screen.getByTestId('ticket-composer-send');
const posts = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'POST').length;
const found = (content: string) => Response.json({ data: { id: 'tk-1', comments: [{ id: 'c', userId: 'u1', commentType: 'comment', content, isPublic: true, createdAt: new Date().toISOString(), attachments: [] }] } });
let read: () => Promise<Response>;

beforeEach(() => {
  resetTicketSessionStoreForTests();
  clearTicketComposerDrafts();
  useAuthStore.setState({ user: { id: 'u1' } as never });
  read = () => Promise.reject(new TypeError('Failed to fetch'));
  vi.mocked(fetchWithAuth).mockReset().mockImplementation((_u, init) => (init?.method === 'POST' ? Promise.reject(new TypeError('Failed to fetch')) : read()));
});

it('says that it is not known, keeps the text in sight and waits; Retry finds it and the box is free', async () => {
  const user = userEvent.setup();
  render(composer('tk-1'));
  await user.type(box(), 'On my way');
  await user.click(button());
  const notice = await screen.findByTestId('ticket-composer-not-known');
  expect(notice).toHaveTextContent('No answer came back, so it is not known whether this was sent.');
  expect(notice).toHaveTextContent('On my way');
  // The button can be reached, says why it waits, and does nothing.
  await user.type(box(), 'Next');
  expect(button()).toHaveAttribute('aria-disabled', 'true');
  expect(button()).toHaveAccessibleDescription(/not known whether this was sent/);
  await user.click(button());
  expect(posts()).toBe(1);
  // A reload meanwhile does not lose it.
  expect(getTicketComposerDraft('tk-1')?.content).toBe('On my way\n\nNext');
  read = async () => found('On my way');
  await user.click(screen.getByTestId('ticket-composer-check-again'));
  expect(screen.queryByTestId('ticket-composer-not-known')).toBeNull();
  expect(box()).toHaveFocus();
  expect(box()).toHaveValue('Next');
  expect(getTicketComposerDraft('tk-1')?.content).toBe('Next');
});

it('not in the conversation: the text comes back and can be sent', async () => {
  const user = userEvent.setup();
  read = async () => Response.json({ data: { id: 'tk-1', comments: [] } });
  render(composer('tk-1'));
  await user.type(box(), 'On my way');
  await user.click(button());
  expect(await screen.findByText(/Not sent: The message is not in the conversation\./)).toBeInTheDocument();
  expect(box()).toHaveValue('On my way');
  expect(button()).not.toHaveAttribute('aria-disabled', 'true');
});

it('the draft of another ticket stays as it is when the answer comes there', async () => {
  const user = userEvent.setup();
  setTicketComposerDraft('tk-2', { content: 'Of the second', mode: 'internal' });
  const view = render(composer('tk-1'));
  await user.type(box(), 'On my way');
  await user.click(button());
  await screen.findByTestId('ticket-composer-not-known');
  view.rerender(composer('tk-2'));
  expect(box()).toHaveValue('Of the second');
  expect(screen.queryByTestId('ticket-composer-not-known')).toBeNull();
  read = async () => found('On my way');
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(box()).toHaveValue('Of the second');
  expect(getTicketComposerDraft('tk-2')).toEqual({ content: 'Of the second', mode: 'internal' });
  expect(getTicketComposerDraft('tk-1')).toBeUndefined();
});
