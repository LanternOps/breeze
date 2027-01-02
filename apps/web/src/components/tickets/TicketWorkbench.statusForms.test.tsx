// #14905: the resolve and pending forms with a slow answer, a lost answer, and
// another person who was faster.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../stores/auth', async (importOriginal) => {
  const { create } = await import('zustand');
  const grants = [{ resource: 'tickets', action: 'write' }, { resource: 'tickets', action: 'read' }];
  return {
    ...(await importOriginal<typeof import('../../stores/auth')>()),
    fetchWithAuth: vi.fn(),
    useAuthStore: create(() => ({ user: { id: 'u-1', permissions: grants }, tokens: null, sessionGeneration: 1 })),
  };
});
vi.mock('../../lib/ticketConfigApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ticketConfigApi')>()), fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock('./TicketPartsCard', () => ({ default: () => null }));
vi.mock('./TicketLinksCard', () => ({ default: () => null }));
vi.mock('./TicketChecklistCard', () => ({ default: () => null }));
vi.mock('./TicketTimeBilling', () => ({ default: () => null }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import TicketWorkbench from './TicketWorkbench';
import { fetchWithAuth } from '../../stores/auth';
import { resetTicketSessionStoreForTests } from '../../stores/ticketSessionStore';
import { clearTicketComposerDrafts } from '../../lib/ticketComposerDrafts';
import { makeTicketDetail } from './ticketRecordTestHelpers';
import type { TicketDetail } from './ticketConfig';
import { secondLook } from '../../lib/outcomeCheck';

// The second look comes at once here; its wait has its own test (lib/outcomeCheck.test.ts).
secondLook.afterMs = 0;

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const lost = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));
const ticket = (id: string, over: Partial<TicketDetail> = {}) => makeTicketDetail({ id, internalNumber: `N-${id}`, status: 'open', ...over });
let post: () => Promise<Response>;
let read: (id: string) => Promise<Response>;

const sent = (path: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([url, init]) => url === path && init?.method === 'POST');
const note = () => screen.getByTestId('ticket-workbench-resolve-note');
const submit = () => screen.getByTestId('ticket-workbench-resolve-submit');
const messages = () => showToast.mock.calls.map(([t]) => `${(t as { type: string }).type}: ${(t as { message: string }).message}`);
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  vi.clearAllMocks();
  resetTicketSessionStoreForTests();
  clearTicketComposerDrafts();
  post = async () => json({ data: ticket('tk-1', { status: 'resolved', resolutionNote: 'My note' }) });
  read = async (id) => json({ data: ticket(id) });
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    const id = /^\/tickets\/(tk-\d)$/.exec(String(url))?.[1];
    if (init?.method === 'POST') return String(url).endsWith('/status') ? post() : json({ success: true });
    return id ? read(id) : json({ success: true });
  });
});

async function openForm(status = 'resolved', props = {}) {
  const view = render(<TicketWorkbench ticketId="tk-1" {...props} />);
  await screen.findByTestId('ticket-workbench-status');
  fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: status } });
  return view;
}
async function resolve(text = 'My note', props = {}) {
  const view = await openForm('resolved', props);
  fireEvent.change(note(), { target: { value: text } });
  fireEvent.click(submit());
  return view;
}

describe('a slow answer', () => {
  it.each([
    ['resolved', 'ticket-workbench-resolve-submit', 'Resolve ticket'],
    ['pending', 'ticket-workbench-pending-submit', 'Set pending'],
  ])('%s is sent once, and the button says that it works and keeps the focus', async (status, id, label) => {
    let answer!: (r: Response) => void;
    post = () => new Promise((resolvePost) => { answer = resolvePost; });
    await openForm(status);
    if (status === 'resolved') fireEvent.change(note(), { target: { value: 'My note' } });
    const button = screen.getByTestId(id);
    expect(button).toHaveTextContent(label);
    button.focus();
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toHaveTextContent('Saving…');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    expect(sent('/tickets/tk-1/status')).toHaveLength(1);
    await act(async () => answer(json({ error: 'No' }, 409)));
    // Refused: as it was, and it can be pressed again.
    expect(screen.getByTestId(id)).toHaveTextContent(label);
    expect(screen.getByTestId(id)).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId(id));
    await waitFor(() => expect(sent('/tickets/tk-1/status')).toHaveLength(2));
    await act(async () => answer(json({ data: ticket('tk-1', { status: 'resolved', resolutionNote: 'My note' }) })));
    expect(screen.queryByTestId(id)).toBeNull();
  });

  it('on one ticket does not hold the form of the next', async () => {
    post = () => new Promise(() => {});
    const view = await resolve();
    view.rerender(<TicketWorkbench ticketId="tk-2" />);
    await screen.findByText('N-tk-2');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.change(note(), { target: { value: 'Second' } });
    expect(submit()).toHaveTextContent('Resolve ticket');
    fireEvent.click(submit());
    await flush();
    expect(sent('/tickets/tk-2/status')).toHaveLength(1);
  });
});

const statusChange = (over = {}) => ({
  id: 'c-9', userId: 'u-2', portalUserId: null, authorName: 'Sam', authorType: 'internal', commentType: 'status_change',
  content: 'Their note', isPublic: false, oldValue: 'open', newValue: 'resolved', createdAt: '2026-06-15T08:00:00.000Z', ...over,
}) as TicketDetail['comments'][number];
const theirs = (over: Partial<TicketDetail> = {}) => ticket('tk-1', { status: 'resolved', resolutionNote: 'Their note', comments: [statusChange()], ...over });
const mine = () => theirs({ resolutionNote: 'My note', comments: [statusChange({ userId: 'u-1', authorName: 'Alex', content: 'My note' })] });
const ALREADY = 'This ticket was already resolved by Sam. Your note was not saved.';

describe('another person resolved the ticket first', () => {
  beforeEach(() => {
    post = async () => json({ data: theirs({ comments: undefined as never }) });
  });
  const faster = async (props = {}) => {
    let over = false;
    read = async (id) => json({ data: id === 'tk-1' && over ? theirs() : ticket(id) });
    const view = await openForm('resolved', props);
    over = true;
    fireEvent.change(note(), { target: { value: 'My note' } });
    fireEvent.click(submit());
    return view;
  };

  it('says it with the name, keeps the text, and posts it as an internal note with the button', async () => {
    const onTicketPatched = vi.fn();
    const resolveToast = vi.fn(() => true);
    await faster({ onTicketPatched, resolveToast });
    expect(await screen.findByTestId('ticket-resolve-conflict')).toHaveTextContent(ALREADY);
    expect(note()).toHaveValue('My note');
    // Nothing says "resolved", and the host does not go on to the next ticket.
    expect(messages()).toEqual([]);
    expect(resolveToast).not.toHaveBeenCalled();
    expect(onTicketPatched).not.toHaveBeenCalled();
    expect(submit()).toHaveTextContent('Add internal note');
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-resolve-form')).toBeNull());
    expect(sent('/tickets/tk-1/comments').map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ content: 'My note', isPublic: false, attachmentIds: [] }]);
    expect(sent('/tickets/tk-1/status')).toHaveLength(1);
  });

  it('a note that cannot be posted stays in the form', async () => {
    await faster();
    await screen.findByTestId('ticket-resolve-conflict');
    const before = vi.mocked(fetchWithAuth).getMockImplementation()!;
    vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => (String(url).endsWith('/comments') ? json({ error: 'No' }, 403) : before(url, init)));
    fireEvent.click(submit());
    await waitFor(() => expect(messages()).toEqual(['error: No']));
    expect(note()).toHaveValue('My note');
    expect(submit()).not.toHaveAttribute('aria-disabled', 'true');
  });

  describe('the person goes on with the note not saved', () => {
    const toCopy = (message: RegExp) => expect.objectContaining({ type: 'warning', message: expect.stringMatching(message), copyValue: 'My own words', duration: 0 });

    it('the message stays, names the ticket and has the note to copy, as it stands in the form', async () => {
      const view = await faster();
      await screen.findByTestId('ticket-resolve-conflict');
      fireEvent.change(note(), { target: { value: 'My own words' } });
      view.rerender(<TicketWorkbench ticketId="tk-2" />);
      await screen.findByText('N-tk-2');
      expect(showToast.mock.calls).toEqual([[toCopy(/N-tk-1.*already resolved by Sam\. Your note was not saved/)]]);
    });

    it('the same when the view goes', async () => {
      const view = await faster();
      await screen.findByTestId('ticket-resolve-conflict');
      fireEvent.change(note(), { target: { value: 'My own words' } });
      view.unmount();
      expect(showToast.mock.calls).toEqual([[toCopy(/already resolved by Sam/)]]);
    });

    it.each([
      ['a refusal', async () => json({ error: 'No' }, 403), 'error', /N-tk-1.*No/],
      ['a lost answer that is not in the conversation', lost, 'error', /N-tk-1.*not in the conversation/],
    ])('"Add internal note" fails after leaving, %s: one message with the note', async (_name, answer, type, message) => {
      let settle!: () => void;
      const view = await faster();
      await screen.findByTestId('ticket-resolve-conflict');
      fireEvent.change(note(), { target: { value: 'My own words' } });
      const before = vi.mocked(fetchWithAuth).getMockImplementation()!;
      vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
        if (!String(url).endsWith('/comments')) return before(url, init);
        await new Promise<void>((done) => { settle = done; });
        return answer();
      });
      fireEvent.click(submit());
      await waitFor(() => expect(settle).toBeTypeOf('function'));
      view.rerender(<TicketWorkbench ticketId="tk-2" />);
      await screen.findByText('N-tk-2');
      expect(showToast).not.toHaveBeenCalled();
      await act(async () => settle());
      await waitFor(() => expect(showToast).toHaveBeenCalled());
      await flush();
      expect(showToast.mock.calls).toEqual([[expect.objectContaining({ type, message: expect.stringMatching(message), copyValue: 'My own words', duration: 0 })]]);
    });
  });

  it('says it without a name when the ticket cannot be read', async () => {
    await openForm();
    read = lost;
    fireEvent.change(note(), { target: { value: 'My note' } });
    fireEvent.click(submit());
    expect(await screen.findByTestId('ticket-resolve-conflict')).toHaveTextContent(/^This ticket was already resolved\. Your note was not saved\.$/);
  });

  it('with another ticket on screen the message names the ticket and has the note to copy', async () => {
    let answer!: (r: Response) => void;
    post = () => new Promise((r) => { answer = r; });
    const view = await resolve();
    view.rerender(<TicketWorkbench ticketId="tk-2" />);
    await screen.findByText('N-tk-2');
    read = async () => json({ data: theirs() });
    await act(async () => answer(json({ data: theirs() })));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/N-tk-1.*already resolved by Sam/), copyValue: 'My note' })));
    expect(screen.queryByTestId('ticket-resolve-conflict')).toBeNull();
  });
});

describe('resolving without an answer', () => {
  beforeEach(() => { post = lost; });
  const after = async (detail: () => TicketDetail) => {
    await openForm();
    read = async () => json({ data: detail() });
    fireEvent.change(note(), { target: { value: 'My note' } });
    fireEvent.click(submit());
  };

  it('the own note stands on the ticket: resolved', async () => {
    await after(mine);
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-resolve-form')).toBeNull());
    expect(messages()).toEqual(['success: Ticket resolved']);
    expect(sent('/tickets/tk-1/status')).toHaveLength(1);
  });

  it('another note stands on it: the other person was faster', async () => {
    await after(theirs);
    expect(await screen.findByTestId('ticket-resolve-conflict')).toHaveTextContent(ALREADY);
    expect(messages()).toEqual([]);
  });

  it('the name is of the person who resolved it, not of one who renamed the status afterwards', async () => {
    await after(() => {
      const detail = theirs();
      const first = detail.comments!.find((c) => c.commentType === 'status_change')!;
      detail.comments = [first, { ...first, id: 'c-10', userId: 'u-1', authorName: 'Me', oldValue: 'resolved', newValue: 'resolved', createdAt: new Date(Date.parse(first.createdAt) + 60_000).toISOString() }];
      return detail;
    });
    expect(await screen.findByTestId('ticket-resolve-conflict')).toHaveTextContent(ALREADY);
  });

  it('not resolved, with another ticket on screen: the message has the note to copy', async () => {
    let fail!: () => void;
    post = () => new Promise((_r, reject) => { fail = () => reject(new TypeError('Failed to fetch')); });
    const view = await resolve();
    view.rerender(<TicketWorkbench ticketId="tk-2" />);
    await screen.findByText('N-tk-2');
    read = async () => json({ data: ticket('tk-1') });
    await act(async () => fail());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/N-tk-1.*not resolved/), copyValue: 'My note', duration: 0 })));
  });

  it('the ticket is not resolved: said, and the form stays', async () => {
    await after(() => ticket('tk-1'));
    await waitFor(() => expect(messages()).toEqual(['error: No answer came back, and the ticket is not resolved. Resolve it again.']));
    expect(note()).toHaveValue('My note');
    expect(submit()).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('while the ticket cannot be read the button waits with the reason, and Retry reads again', async () => {
    await openForm();
    read = lost;
    fireEvent.change(note(), { target: { value: 'My note' } });
    fireEvent.click(submit());
    expect(await screen.findByTestId('ticket-resolve-not-known')).toHaveTextContent('No answer came back, so it is not known whether the ticket was resolved.');
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    expect(submit()).toHaveAccessibleDescription(/not known whether the ticket was resolved/);
    fireEvent.click(submit());
    expect(sent('/tickets/tk-1/status')).toHaveLength(1);
    read = async () => json({ data: mine() });
    fireEvent.click(await screen.findByTestId('ticket-resolve-check-again'));
    await waitFor(() => expect(messages()).toEqual(['success: Ticket resolved']));
  });
});
