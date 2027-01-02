// What is typed while a reply is being sent (#14905): the box keeps the focus,
// takes a new text, and gives the sent one back when the sending fails.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/stores/auth', async (original) => ({
  ...await original<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn(),
}));
import TicketComposer from './TicketComposer';
import { useQueueKeyboard } from './useQueueKeyboard';
import { fetchWithAuth } from '@/stores/auth';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '@/stores/ticketSessionStore';
import { clearTicketComposerDrafts, getTicketComposerDraft, setTicketComposerDraft } from '@/lib/ticketComposerDrafts';

const id = 'tk-send';
const session = useTicketSessionStore.getState;
const props = {
  draftKey: id,
  requesterName: 'Pat',
  onSend: (content: string, isPublic: boolean) => session().send(id, content, isPublic),
};
const box = () => screen.getByTestId<HTMLTextAreaElement>('ticket-composer-input');
const sendButton = () => screen.getByTestId('ticket-composer-send');
const posts = () => vi.mocked(fetchWithAuth).mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as { content: string; isPublic: boolean });

/** Each send waits here for its answer. */
let answers: Array<(response: Response) => void>;
const succeed = () => act(async () => answers.shift()!(Response.json({ success: true })));
const fail = () => act(async () => answers.shift()!(Response.json({ error: 'Unavailable' }, { status: 409 })));

beforeEach(() => {
  resetTicketSessionStoreForTests();
  clearTicketComposerDrafts();
  answers = [];
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
});

describe('writing on while a reply is being sent', () => {
  it.each([{ compact: false }, { compact: true }])('keeps the focus and the next letters in the box (dock: $compact)', async ({ compact }) => {
    const user = userEvent.setup();
    const keys = { onMove: vi.fn(), onOpen: vi.fn(), onAssignMe: vi.fn(), onFocusReply: vi.fn(), onFocusInternal: vi.fn(), onResolve: vi.fn(), onEscape: vi.fn() };
    const Page = () => { useQueueKeyboard(keys); return <TicketComposer {...props} compact={compact} />; };
    render(<Page />);
    await user.click(box());
    await user.keyboard('On my way{Control>}{Enter}{/Control}');
    expect(box()).toHaveFocus();
    expect(box()).toHaveValue('');
    await user.keyboard('jake');
    await succeed();
    expect(box()).toHaveFocus();
    await user.keyboard(' too');
    expect(box()).toHaveValue('jake too');
    expect(keys.onMove).not.toHaveBeenCalled();
    expect(posts()).toEqual([expect.objectContaining({ content: 'On my way', isPublic: true })]);
    expect(getTicketComposerDraft(id)).toEqual({ content: 'jake too', mode: 'reply' });
  });

  it('never sends twice: Ctrl+Enter and the button wait for the answer, the new text stays', async () => {
    const user = userEvent.setup();
    render(<TicketComposer {...props} />);
    await user.click(box());
    await user.keyboard('First{Control>}{Enter}{Enter}{/Control}Second{Control>}{Enter}{/Control}');
    await user.click(sendButton());
    expect(posts().map((p) => p.content)).toEqual(['First']);
    expect(box()).toHaveValue('Second');
    await succeed();
    await user.click(sendButton());
    expect(posts().map((p) => p.content)).toEqual(['First', 'Second']);
  });

  it('a failed send comes back before the new text, and the caret stays where the person writes', async () => {
    const user = userEvent.setup();
    render(<TicketComposer {...props} />);
    await user.click(box());
    await user.keyboard('First{Control>}{Enter}{/Control}Secnd{ArrowLeft}{ArrowLeft}');
    await fail();
    expect(box()).toHaveFocus();
    await user.keyboard('o');
    expect(box()).toHaveValue('First\n\nSecond');
    expect(sendButton()).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('the Send button keeps the focus through the send and after it', async () => {
    const user = userEvent.setup();
    render(<TicketComposer {...props} />);
    await user.type(box(), 'Hi');
    await user.tab();
    expect(sendButton()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(sendButton()).toHaveAttribute('aria-disabled', 'true');
    expect(sendButton()).toHaveFocus();
    await user.keyboard('{Enter}');
    await succeed();
    expect(sendButton()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(posts()).toHaveLength(1);
  });

  it('an internal note that failed never comes back into a public reply', async () => {
    const user = userEvent.setup();
    setTicketComposerDraft(id, { content: 'Private', mode: 'internal' });
    render(<TicketComposer {...props} />);
    await user.click(box());
    await user.keyboard('{Control>}{Enter}{/Control}');
    await user.click(screen.getByTestId('ticket-composer-tab-reply'));
    await user.type(box(), 'Public');
    await fail();
    expect(box()).toHaveValue('Private\n\nPublic');
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
  });

  it('a failed reply does not turn the internal note being started into a public one', async () => {
    const user = userEvent.setup();
    render(<TicketComposer {...props} />);
    await user.type(box(), 'Hello{Control>}{Enter}{/Control}');
    await user.click(screen.getByTestId('ticket-composer-tab-internal'));
    await fail();
    expect(box()).toHaveValue('Hello');
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
  });

  it.each([
    { name: 'sent', answer: succeed, text: 'Second' },
    { name: 'failed', answer: fail, text: 'First\n\nSecond' },
  ])('left and opened again meanwhile: the new text is there ($name)', async ({ answer, text }) => {
    const user = userEvent.setup();
    const view = render(<TicketComposer {...props} />);
    await user.type(box(), 'First{Control>}{Enter}{/Control}Second');
    view.unmount();
    render(<TicketComposer {...props} />);
    expect(box()).toHaveValue('Second');
    await answer();
    expect(box()).toHaveValue(text);
    expect(getTicketComposerDraft(id)).toEqual({ content: text, mode: 'reply' });
  });

  it.each([
    { name: 'sent', answer: succeed, text: 'Second' },
    { name: 'failed', answer: fail, text: 'First\n\nSecond' },
  ])('left before the answer: the new text is there on return ($name)', async ({ answer, text }) => {
    const user = userEvent.setup();
    const view = render(<TicketComposer {...props} />);
    await user.type(box(), 'First{Control>}{Enter}{/Control}Second');
    view.unmount();
    await answer();
    render(<TicketComposer {...props} />);
    expect(box()).toHaveValue(text);
  });

  it('left twice before the answer: what was sent does not come back as an unsent text', async () => {
    const user = userEvent.setup();
    const first = render(<TicketComposer {...props} />);
    await user.type(box(), 'First{Control>}{Enter}{/Control}');
    first.unmount();
    const second = render(<TicketComposer {...props} />);
    await user.type(box(), 'Second');
    second.unmount();
    await succeed();
    render(<TicketComposer {...props} />);
    expect(box()).toHaveValue('Second');
  });

  it('a reply sent from the dock does not stay in the internal note that the page kept', async () => {
    const user = userEvent.setup();
    setTicketComposerDraft(id, { content: 'Private', mode: 'internal' });
    const dock = render(<TicketComposer {...props} compact />);
    await user.type(box(), 'Hello{Control>}{Enter}{/Control}');
    dock.unmount();
    const page = render(<TicketComposer {...props} />);
    expect(box()).toHaveValue('Private');
    page.unmount();
    await succeed();
    expect(getTicketComposerDraft(id)).toEqual({ content: 'Private', mode: 'internal' });
  });

  it('a text written after an internal note is not overwritten from the dock', async () => {
    const user = userEvent.setup();
    setTicketComposerDraft(id, { content: 'Private', mode: 'internal' });
    const page = render(<TicketComposer {...props} />);
    await user.click(box());
    await user.keyboard('{Control>}{Enter}{/Control}');
    await user.click(screen.getByTestId('ticket-composer-tab-reply'));
    await user.type(box(), 'Next');
    page.unmount();
    const dock = render(<TicketComposer {...props} compact />);
    expect(box()).toHaveValue('');
    await succeed();
    await user.type(box(), 'Other');
    dock.unmount();
    render(<TicketComposer {...props} />);
    expect(box()).toHaveValue('Next');
  });

  it('a reply from the dock that failed after it was closed is there when it opens again', async () => {
    const user = userEvent.setup();
    setTicketComposerDraft(id, { content: 'Private', mode: 'internal' });
    const dock = render(<TicketComposer {...props} compact />);
    await user.type(box(), 'Hello{Control>}{Enter}{/Control}');
    dock.unmount();
    await fail();
    render(<TicketComposer {...props} compact />);
    expect(box()).toHaveValue('Hello');
    expect(getTicketComposerDraft(id)).toEqual({ content: 'Private', mode: 'internal' });
  });

  it('the box is named by what is written in it', async () => {
    const user = userEvent.setup();
    render(<TicketComposer {...props} />);
    expect(screen.getByRole('textbox', { name: 'Reply' })).toBe(box());
    await user.click(screen.getByTestId('ticket-composer-tab-internal'));
    expect(screen.getByRole('textbox', { name: 'Internal note' })).toBe(box());
  });

  it('says that it is sending in a region that was there before', async () => {
    const user = userEvent.setup();
    render(<TicketComposer {...props} />);
    const region = screen.getByTestId('ticket-composer-send-status');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    await user.type(box(), 'Hi{Control>}{Enter}{/Control}');
    expect(screen.getByTestId('ticket-composer-send-status')).toBe(region);
    expect(region).toHaveTextContent('Sending…');
  });
});
