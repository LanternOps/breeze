// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setUiContext } from '../i18n/uiContext';
import { helperRequest } from '../lib/helperFetch';
import { RequestThread } from './RequestThread';
import { resetRequestsForTests, useRequestsStore, type RequestThreadView } from './requestsStore';
import { summary, technicianThread, thread } from './testFixtures';

vi.mock('../lib/helperFetch', () => ({ helperRequest: vi.fn(), getTauriInvoke: vi.fn(async () => null) }));
vi.mock('../stores/chatStore', () => ({
  useChatStore: { getState: () => ({ agentConfig: { api_url: 'https://api.example.test', agent_id: 'a1' } }) },
}));
vi.mock('./threadPoll', () => ({ useThreadPoll: () => {} }));
vi.mock('./windowShowing', () => ({ onWindowShown: () => () => {} }));

function show(view: RequestThreadView) {
  useRequestsStore.setState({ thread: view });
  render(<RequestThread id={view.request.id} />);
  return screen.getByRole('log');
}

describe('request opening', () => {
  beforeEach(() => setUiContext({ locale: 'en' }));
  afterEach(() => {
    cleanup();
    resetRequestsForTests();
  });

  it('opens with Sam started this request and shows the opening message as staff', () => {
    const log = show(technicianThread());
    expect(log.firstElementChild?.textContent).toMatch(/^Sam started this request · .+ · T-1042$/);
    expect(log.textContent).not.toContain('You sent this request');
    const staff = screen.getByText('Can you check the printer?').closest('.ws-request-msg-staff');
    expect(staff?.querySelector('.ws-request-msg-meta')?.textContent).toContain('Sam');
  });

  it('keeps startedBy on the fetched thread without rewriting it on an unchanged poll', async () => {
    const view = technicianThread();
    const { id } = view.request;
    const list = [summary()];
    useRequestsStore.setState({ requests: list });
    vi.mocked(helperRequest)
      .mockResolvedValueOnce({ ok: true, status: 200, body: JSON.stringify(view) })
      .mockResolvedValueOnce({ ok: true, status: 200, body: JSON.stringify({ ...view, messages: [] }) });
    await useRequestsStore.getState().open(id);
    const shown = useRequestsStore.getState().thread;
    expect(shown?.request.startedBy).toEqual({ name: 'Sam' });
    expect(await useRequestsStore.getState().pollThread(id)).toEqual({ kind: 'ok' });
    expect(useRequestsStore.getState().thread).toBe(shown);
    expect(useRequestsStore.getState().requests).toBe(list);
  });

  it('says that the text in the reply box was not sent, until the reply is emptied (#13460)', () => {
    const view = thread();
    useRequestsStore.setState({
      replyDrafts: { [view.request.id]: { body: 'Scanner', clientNonce: '55555555-5555-4555-8555-555555555555', earlierSent: true } },
    });
    show(view);
    expect(screen.getByText(/has not been sent yet/)).toBeTruthy();
    expect(screen.getByDisplayValue('Scanner')).toBeTruthy();
    act(() => useRequestsStore.getState().setReplyDraft(view.request.id, 'Scanner, room 4'));
    expect(screen.getByText(/has not been sent yet/)).toBeTruthy();
    act(() => useRequestsStore.getState().setReplyDraft(view.request.id, ''));
    expect(screen.queryByText(/has not been sent yet/)).toBeNull();
  });

  it('keeps the original opening without startedBy', () => {
    expect(show(thread()).firstElementChild?.textContent).toContain('You sent this request');
  });

  it('keeps the original opening for null startedBy', () => {
    const view = thread();
    view.request.startedBy = null;
    expect(show(view).firstElementChild?.textContent).toContain('You sent this request');
  });

  it('renders the trimmed name as literal text', () => {
    const log = show(technicianThread('  <b>x</b>  '));
    expect(log.firstElementChild?.textContent).toMatch(/^<b>x<\/b> started this request/);
    expect(log.querySelector('b')).toBeNull();
  });

  it.each(['', '  '])('uses the IT team for an unnamed technician (%j)', (name) => {
    expect(show(technicianThread(name)).firstElementChild?.textContent).toContain('Your IT team started this request');
  });
});
