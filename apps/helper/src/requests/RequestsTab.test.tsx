// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/helperFetch', () => ({ helperRequest: vi.fn(), getTauriInvoke: vi.fn(async () => null) }));
vi.mock('../stores/chatStore', () => {
  const state = { agentConfig: { api_url: 'https://api.example.test', agent_id: 'a1' } };
  return { useChatStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state) : state), { getState: () => state }) };
});
const facts = vi.hoisted(() => ({ name: 'DANA-LT-042', system: 'Windows 11 23H2' }));
vi.mock('../computer/useThisComputer', () => ({
  useThisComputer: () => ({ local: null, name: facts.name, system: facts.system, serial: null, model: null, lastCheckIn: null, online: true, loading: false, failed: false }),
}));
const win = vi.hoisted(() => ({ showing: true, focused: true, shown: [] as Array<() => void> }));
vi.mock('./windowShowing', () => ({
  windowShowing: vi.fn(async () => win.showing),
  windowFocused: vi.fn(async () => win.focused),
  onWindowShown: vi.fn((cb: () => void) => {
    win.shown.push(cb);
    return () => {};
  }),
}));
vi.mock('../home/osAccount', () => ({ useOsAccount: () => ({ username: 'dlopez', realName: 'Dana Lopez' }) }));
const principal = vi.hoisted(() => ({ status: 'ready' as 'ready' | 'unavailable' | 'not_supported' }));
vi.mock('../shell/usePrincipal', () => ({ usePrincipal: () => ({ status: principal.status, displayName: null }) }));

import { helperRequest } from '../lib/helperFetch';
import { setUiContext } from '../i18n/uiContext';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { REQUEST_DRAFT_KEY, resetRequestsForTests, useRequestsStore } from './requestsStore';
import { summary, thread } from './testFixtures';
import { RequestsTab } from './RequestsTab';

const API = 'https://api.example.test/api/v1/helper/requests';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: null, logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};
const wrap = (node: ReactNode) => <ShellIdentityContext.Provider value={NORTHWIND}>{node}</ShellIdentityContext.Provider>;
const res = (status: number, body: unknown = {}) => ({ ok: status >= 200 && status < 300, status, body: JSON.stringify(body) });

/** Route the stubbed API by method and URL. */
function api(routes: Record<string, unknown | (() => unknown)>) {
  vi.mocked(helperRequest).mockImplementation(async (_c, url, opts) => {
    const key = `${opts.method ?? 'GET'} ${url.replace(API, '') || '/'}`;
    const hit = routes[key];
    if (hit === undefined) return res(404);
    const v = typeof hit === 'function' ? (hit as () => unknown)() : hit;
    if (v instanceof Error) throw v;
    return v as ReturnType<typeof res>;
  });
}
const posts = () =>
  vi.mocked(helperRequest).mock.calls.filter(([, , o]) => o.method === 'POST').map(([, url, o]) => ({ url, body: JSON.parse(o.body!) }));

beforeEach(() => {
  sessionStorage.clear();
  resetRequestsForTests();
  vi.mocked(helperRequest).mockReset();
  principal.status = 'ready';
  act(() => setUiContext({ locale: 'en' }));
  win.showing = true;
  win.focused = true;
  win.shown = [];
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});
afterEach(() => {
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  vi.restoreAllMocks();
});

async function openForm() {
  api({ 'GET /': res(200, { requests: [] }) });
  render(wrap(<RequestsTab />));
  act(() => useRequestsStore.getState().show({ kind: 'form' }));
  await act(async () => {});
}

describe('Send a request', () => {
  it('shows the exact copy and what is sent with the request', async () => {
    await openForm();
    expect(screen.getByLabelText('What do you need help with?')).toBeInTheDocument();
    const group = screen.getByRole('radiogroup', { name: 'Is this stopping you from working?' });
    expect(within(group).getByRole('radio', { name: 'Yes' })).toBeInTheDocument();
    expect(within(group).getByRole('radio', { name: 'No' })).toBeInTheDocument();
    expect(screen.getByLabelText('Best way to reach you (optional)')).toBeInTheDocument();
    expect(screen.getByTestId('request-sent-with')).toHaveTextContent('DANA-LT-042 · Dana Lopez · Windows 11 23H2');
    expect(screen.getByRole('button', { name: 'Send to Northwind IT' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('Send is disabled until there is text and a Yes or No', async () => {
    await openForm();
    const send = screen.getByRole('button', { name: 'Send to Northwind IT' });
    expect(send).toBeDisabled();
    fireEvent.change(screen.getByLabelText('What do you need help with?'), { target: { value: 'Printer' } });
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: 'No' }));
    expect(send).toBeEnabled();
    fireEvent.change(screen.getByLabelText('What do you need help with?'), { target: { value: '   ' } });
    expect(send).toBeDisabled();
  });

  it('the form sends text, blocking and contact hint with a nonce and lands in the new thread', async () => {
    await openForm();
    api({
      'GET /': res(200, { requests: [] }),
      'POST /': res(201, summary()),
      [`GET /${A}`]: res(200, thread()),
      [`POST /${A}/read`]: res(200, { readSeq: '3' }),
    });
    fireEvent.change(screen.getByLabelText('What do you need help with?'), { target: { value: 'The printer is offline.' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Yes' }));
    fireEvent.change(screen.getByLabelText('Best way to reach you (optional)'), { target: { value: 'ext. 214' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to Northwind IT' })));
    const [post] = posts();
    expect(post!.url).toBe(API);
    expect(post!.body).toMatchObject({ entryPoint: 'form', text: 'The printer is offline.', blocking: true, contactHint: 'ext. 214' });
    expect(post!.body.clientNonce).toMatch(/^[0-9a-f-]{36}$/);
    expect(screen.getByTestId('request-thread')).toBeInTheDocument();
    expect(screen.getByText('You sent this request', { exact: false })).toHaveTextContent('T-1042');
    expect(sessionStorage.getItem(REQUEST_DRAFT_KEY)).toBeNull();
  });

  it('a failed send keeps the draft and the nonce, says why, and the retry sends the same body', async () => {
    await openForm();
    let first = true;
    api({
      'GET /': res(200, { requests: [] }),
      'POST /': () => (first ? ((first = false), new Error('connection reset')) : res(201, summary())),
      [`GET /${A}`]: res(200, thread()),
      [`POST /${A}/read`]: res(200, {}),
    });
    fireEvent.change(screen.getByLabelText('What do you need help with?'), { target: { value: 'Printer' } });
    fireEvent.click(screen.getByRole('radio', { name: 'No' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to Northwind IT' })));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't connect");
    expect(screen.getByLabelText('What do you need help with?')).toHaveValue('Printer');
    expect(screen.getByRole('radio', { name: 'No' })).toBeChecked();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to Northwind IT' })));
    const sent = posts().filter((p) => p.url === API);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.body).toEqual(sent[1]!.body);
    expect(screen.getByTestId('request-thread')).toBeInTheDocument();
  });

  it.each([
    [res(429), 'Wait a few minutes and try again.'],
    [res(403, { code: 'requests_unavailable' }), "Requests aren't available right now"],
    [res(409, { code: 'service_management_off' }), "Northwind IT isn't taking requests"],
    ['principal_unavailable', 'Reconnecting to your account'],
  ])('each refusal has its own message and the draft stays', async (answer, message) => {
    await openForm();
    api({ 'GET /': res(200, { requests: [] }), 'POST /': () => (typeof answer === 'string' ? new Error(answer) : answer) });
    fireEvent.change(screen.getByLabelText('What do you need help with?'), { target: { value: 'Printer' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Yes' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to Northwind IT' })));
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(screen.getByLabelText('What do you need help with?')).toHaveValue('Printer');
  });

  const text = () => screen.getByLabelText('What do you need help with?');
  const image = { bytes: new Uint8Array([1]), contentType: 'image/png', filename: 'shot.png' } as never;

  it('Cancel keeps the draft and the screenshot, as "All requests" does', async () => {
    await openForm();
    fireEvent.change(text(), { target: { value: 'Printer' } });
    act(() => useRequestsStore.getState().setDraftImage(image));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(useRequestsStore.getState().view).toEqual({ kind: 'list' });
    expect(useRequestsStore.getState().draftImage).toBe(image);
    expect(screen.getByRole('button', { name: 'New request Draft' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'New request Draft' }));
    expect(text()).toHaveValue('Printer');
  });

  it('New request is marked while a draft is kept, and not after Delete draft or Send', async () => {
    await openForm();
    const mark = () => screen.queryByRole('button', { name: 'New request Draft' });
    expect(mark()).toBeNull();
    act(() => useRequestsStore.getState().setDraft({ wantsPerson: true })); // nothing the person made
    expect(mark()).toBeNull();
    fireEvent.change(text(), { target: { value: 'Printer' } });
    expect(mark()).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: 'Delete draft' }));
    expect(mark()).toBeNull();

    act(() => useRequestsStore.getState().show({ kind: 'form' }));
    fireEvent.change(text(), { target: { value: 'Printer' } });
    fireEvent.click(screen.getByRole('radio', { name: 'No' }));
    api({ 'GET /': res(200, { requests: [] }), 'POST /': res(201, summary()), [`GET /${A}`]: res(200, thread()), [`POST /${A}/read`]: res(200, {}) });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to Northwind IT' })));
    expect(screen.getByRole('button', { name: 'New request' })).toBeInTheDocument();
  });

  it('Delete draft asks first; Keep draft and Esc change nothing', async () => {
    await openForm();
    expect(screen.queryByRole('button', { name: 'Delete draft' })).toBeNull(); // nothing to delete
    fireEvent.change(text(), { target: { value: 'Printer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    const ask = screen.getByRole('group', { name: "Delete this draft? You can't get it back." });
    expect(useRequestsStore.getState().draft.text).toBe('Printer');
    expect(within(ask).getByRole('button', { name: 'Keep draft' })).toHaveFocus();
    fireEvent.click(within(ask).getByRole('button', { name: 'Keep draft' }));
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete draft' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    fireEvent.keyDown(screen.getByRole('button', { name: 'Keep draft' }), { key: 'Escape' });
    expect(screen.queryByRole('group')).toBeNull();
    expect(text()).toHaveValue('Printer');

    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: 'Delete draft' }));
    expect(useRequestsStore.getState().view).toEqual({ kind: 'list' });
    expect(useRequestsStore.getState().draft.text).toBe('');
    expect(sessionStorage.getItem(REQUEST_DRAFT_KEY)).toBeNull();
  });

  it('a draft that is being sent cannot be deleted', async () => {
    await openForm();
    let answer!: (v: unknown) => void;
    vi.mocked(helperRequest).mockReturnValue(new Promise((r) => (answer = r as never)) as never);
    fireEvent.change(text(), { target: { value: 'Printer' } });
    fireEvent.click(screen.getByRole('radio', { name: 'No' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send to Northwind IT' }));
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete draft' })).toBeDisabled();
    await act(async () => answer(res(429)));
    expect(screen.getByRole('button', { name: 'Delete draft' })).toBeEnabled();
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('an emptied form takes the question back for good', async () => {
    await openForm();
    fireEvent.change(text(), { target: { value: 'Printer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    fireEvent.change(text(), { target: { value: '' } });
    expect(screen.queryByRole('group')).toBeNull();
    fireEvent.change(text(), { target: { value: 'P' } });
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('Cancel on an empty form does not keep "wants a person" for the next request', async () => {
    await openForm();
    act(() => useRequestsStore.getState().setDraft({ wantsPerson: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(useRequestsStore.getState().draft.wantsPerson).toBeUndefined();
  });

  it('Send says what is missing', async () => {
    await openForm();
    const send = screen.getByRole('button', { name: 'Send to Northwind IT' });
    expect(send).toHaveAccessibleDescription('Say what you need help with before you send.');
    fireEvent.change(text(), { target: { value: 'Printer' } });
    expect(send).toHaveAccessibleDescription('Choose Yes or No before you send.');
    expect(screen.getByText('Choose Yes or No before you send.')).toBeVisible();
    fireEvent.click(screen.getByRole('radio', { name: 'No' }));
    expect(send).not.toHaveAccessibleDescription();
    expect(send).toBeEnabled();
  });
});

describe('the list', () => {
  it('the list shows Open, Waiting on you and Done from the server state', async () => {
    api({
      'GET /': res(200, {
        requests: [
          summary({ id: A, subject: 'Printer offline', state: 'open', unread: true }),
          summary({ id: B, subject: 'New monitor', state: 'waiting' }),
          summary({ id: '33333333-3333-4333-8333-333333333333', subject: 'Outlook password', state: 'done' }),
        ],
      }),
    });
    render(wrap(<RequestsTab />));
    await act(async () => {});
    const list = screen.getByRole('navigation', { name: 'Your requests' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('Open'),
      expect.stringContaining('Waiting on you'),
      expect.stringContaining('Done'),
    ]);
    expect(within(items[0]!).getByText('New reply')).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'New request' })).toBeInTheDocument();
  });

  it('a long subject is truncated with its full text in a tooltip, in its own direction', async () => {
    const long = 'שלום — the printer on the second floor keeps going offline every single morning';
    api({ 'GET /': res(200, { requests: [summary({ subject: long })] }) });
    render(wrap(<RequestsTab />));
    await act(async () => {});
    const subject = screen.getByText(long);
    expect(subject).toHaveAttribute('title', long);
    expect(subject).toHaveAttribute('dir', 'auto');
  });

  it('a failed refresh keeps the lines, says so, and Try again brings them up to date', async () => {
    let answer: unknown = res(200, { requests: [summary()] });
    api({ 'GET /': () => answer });
    render(wrap(<RequestsTab />));
    await act(async () => {});
    answer = new Error('offline');
    await act(async () => useRequestsStore.getState().load());
    const list = screen.getByRole('navigation', { name: 'Your requests' });
    expect(within(list).getByText('Printer offline')).toBeInTheDocument();
    expect(within(list).getByRole('status')).toHaveTextContent('Your requests could not be refreshed.');

    const retry = within(list).getByRole('button', { name: 'Try again' });
    retry.focus();
    await act(async () => fireEvent.click(retry));
    expect(within(list).getByRole('button', { name: 'Try again' })).toHaveFocus(); // failed again
    answer = res(200, { requests: [summary({ state: 'done' })] });
    await act(async () => fireEvent.click(within(list).getByRole('button', { name: 'Try again' })));
    expect(within(list).getByText('Done')).toBeInTheDocument();
    expect(within(list).queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(within(list).getByRole('button', { name: 'New request' })).toHaveFocus();
  });

  it('says reconnecting when the per-person credential is missing', async () => {
    principal.status = 'unavailable';
    api({ 'GET /': new Error('principal_unavailable') });
    render(wrap(<RequestsTab />));
    await act(async () => {});
    expect(screen.getByTestId('reconnecting')).toBeInTheDocument();
  });
});

describe('a thread', () => {
  async function openThread(t = thread({ unread: true, activitySeq: '9' })) {
    api({
      'GET /': res(200, { requests: [summary({ unread: true })] }),
      [`GET /${A}`]: res(200, t),
      [`POST /${A}/read`]: res(200, { readSeq: t.request.activitySeq }),
    });
    render(wrap(<RequestsTab />));
    await act(async () => {});
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: A }));
    await act(async () => {});
  }

  it('the thread renders staff replies through the safe markdown path and never as HTML', async () => {
    const t = thread();
    t.messages[0]!.body = '**not bold** <b>you</b>';
    t.messages[1]!.body = 'Try **this** <img src="https://evil.example/x.png" onerror="alert(1)"> [portal](https://help.example/x) [bad](javascript:alert(1))';
    await openThread(t);
    const log = screen.getByTestId('request-thread');
    // Requester text: plain text, as typed.
    expect(within(log).getByText('**not bold** <b>you</b>')).toBeInTheDocument();
    // Staff text: markdown through the safe renderer.
    expect(within(log).getByText('this').tagName).toBe('STRONG');
    expect(log.querySelector('img')).toBeNull();
    expect(log.querySelector('b')).toBeNull();
    const link = within(log).getByRole('link', { name: 'portal' });
    expect(link).toHaveAttribute('href', 'https://help.example/x');
    expect(link).toHaveAttribute('target', '_blank');
    expect(within(log).queryByRole('link', { name: 'bad' })).toBeNull();
    expect(within(log).getByText('Sam Rivera · Northwind IT', { exact: false })).toBeInTheDocument();
  });

  it('the title, messages and reply box follow the direction of their own text', async () => {
    await openThread();
    expect(screen.getByRole('heading', { name: 'Printer offline' })).toHaveAttribute('dir', 'auto');
    expect(screen.getByRole('heading', { name: 'Printer offline' })).toHaveAttribute('title', 'Printer offline');
    expect(screen.getByText('The printer is offline.')).toHaveAttribute('dir', 'auto');
    expect(screen.getByText('Are you near it?').closest('[dir]')).toHaveAttribute('dir', 'auto');
    expect(screen.getByRole('textbox', { name: 'Your reply' })).toHaveAttribute('dir', 'auto');
  });

  it('a request that is no longer available says so and leads back to the list', async () => {
    api({ 'GET /': res(200, { requests: [] }), [`GET /${A}`]: res(404, { error: 'Request not found' }) });
    render(wrap(<RequestsTab />));
    await act(async () => {});
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: A }));
    await act(async () => {});
    expect(screen.getByText('This request is no longer available.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to your requests' }));
    expect(useRequestsStore.getState().view).toEqual({ kind: 'list' });
  });

  it('a thread that arrives while the window is hidden or minimized is not marked read until the window shows', async () => {
    win.showing = false;
    await openThread();
    expect(posts().filter((p) => p.url.endsWith('/read'))).toEqual([]);
    win.showing = true;
    await act(async () => win.shown.forEach((cb) => cb()));
    expect(posts().filter((p) => p.url.endsWith('/read'))).toEqual([{ url: `${API}/${A}/read`, body: { throughSeq: '9' } }]);
  });

  it('a reply error on one request is not shown on another', async () => {
    await openThread();
    act(() => useRequestsStore.setState({ replyState: { [B]: { replying: false, error: 'rate_limited' } } }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled(); // empty box, not blocked by B
    fireEvent.change(screen.getByRole('textbox', { name: 'Your reply' }), { target: { value: 'Hi' } });
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('opening a thread marks it read through the sequence it displayed', async () => {
    await openThread();
    const read = posts().filter((p) => p.url.endsWith('/read'));
    expect(read).toEqual([{ url: `${API}/${A}/read`, body: { throughSeq: '9' } }]);
  });

  it('a hidden window marks nothing read until it is shown', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await openThread();
    expect(posts().filter((p) => p.url.endsWith('/read'))).toEqual([]);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(posts().filter((p) => p.url.endsWith('/read'))).toEqual([{ url: `${API}/${A}/read`, body: { throughSeq: '9' } }]);
  });

  it('an update while the window is not in front shows the new reply and marks it read once the window comes forward', async () => {
    await openThread();
    const reads = () => posts().filter((p) => p.url.endsWith('/read'));
    expect(reads()).toEqual([{ url: `${API}/${A}/read`, body: { throughSeq: '9' } }]);
    win.focused = false;
    const newer = thread({ unread: true, activitySeq: '11' });
    newer.messages[1]!.body = 'A newer reply from Northwind IT';
    api({
      'GET /': res(200, { requests: [summary({ unread: true })] }),
      [`GET /${A}`]: res(200, newer),
      [`POST /${A}/read`]: res(200, { readSeq: '11' }),
    });
    await act(async () => useRequestsStore.getState().syncFromUnread());
    await act(async () => {});
    expect(screen.getByText('A newer reply from Northwind IT')).toBeInTheDocument();
    expect(reads()).toHaveLength(1);
    win.focused = true;
    await act(async () => win.shown.forEach((cb) => cb()));
    await act(async () => {});
    expect(reads()).toEqual([
      { url: `${API}/${A}/read`, body: { throughSeq: '9' } },
      { url: `${API}/${A}/read`, body: { throughSeq: '11' } },
    ]);
  });

  it('the reply box is labelled, keeps its draft, and sends the same body and nonce on retry', async () => {
    await openThread();
    const box = screen.getByRole('textbox', { name: 'Your reply' });
    expect(box).toHaveAttribute('placeholder', 'Reply to Northwind IT…');
    fireEvent.change(box, { target: { value: 'Yes. Orange light.' } });
    let first = true;
    api({
      [`GET /${A}`]: res(200, thread()),
      [`POST /${A}/replies`]: () => (first ? ((first = false), res(429)) : res(201, { comment: { id: 'c2' } })),
      [`POST /${A}/read`]: res(200, {}),
    });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    expect(screen.getByRole('alert')).toHaveTextContent('Wait a few minutes and try again.');
    expect(screen.getByRole('textbox', { name: 'Your reply' })).toHaveValue('Yes. Orange light.');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    const sent = posts().filter((p) => p.url.endsWith('/replies'));
    expect(sent).toHaveLength(2);
    expect(sent[0]!.body).toEqual(sent[1]!.body);
    expect(screen.getByRole('textbox', { name: 'Your reply' })).toHaveValue('');
  });

  it('Enter adds a line and Ctrl+Enter sends, and the box says so', async () => {
    await openThread();
    const box = screen.getByRole('textbox', { name: 'Your reply' });
    expect(box).toHaveAccessibleDescription('Enter starts a new line. Ctrl+Enter sends.');
    fireEvent.change(box, { target: { value: 'Hi' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await act(async () => {});
    expect(posts().filter((p) => p.url.endsWith('/replies'))).toHaveLength(0);
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    });
    expect(posts().filter((p) => p.url.endsWith('/replies'))).toHaveLength(1);
  });

  it('the hint names the Mac key on a Mac', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    await openThread();
    expect(screen.getByRole('textbox', { name: 'Your reply' })).toHaveAccessibleDescription('Return starts a new line. ⌘ Return sends.');
    platform.mockRestore();
  });

  it('a folded reply preserves the draft and retries the same body and nonce on the head', async () => {
    await openThread();
    fireEvent.change(screen.getByRole('textbox', { name: 'Your reply' }), { target: { value: 'Still broken' } });
    api({
      [`POST /${A}/replies`]: res(409, { code: 'request_moved', request: summary({ id: B }) }),
      [`POST /${B}/replies`]: res(201, { comment: { id: 'c3' } }),
      [`GET /${B}`]: res(200, thread({ id: B, number: 'T-2000' })),
      [`POST /${B}/read`]: res(200, {}),
    });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    const sent = posts().filter((p) => p.url.endsWith('/replies'));
    expect(sent.map((p) => p.url)).toEqual([`${API}/${A}/replies`, `${API}/${B}/replies`]);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
    expect(screen.getByText('You sent this request', { exact: false })).toHaveTextContent('T-2000');
  });

  it('a folded read displays the head before marking its returned activity sequence read', async () => {
    api({
      'GET /': res(200, { requests: [summary({ unread: true })] }),
      [`GET /${A}`]: res(200, thread({ unread: true, activitySeq: '3' })),
      [`POST /${A}/read`]: res(409, { code: 'request_moved', request: summary({ id: B }) }),
      [`GET /${B}`]: res(200, thread({ id: B, number: 'T-2000', unread: true, activitySeq: '12' })),
      [`POST /${B}/read`]: res(200, { readSeq: '12' }),
    });
    render(wrap(<RequestsTab />));
    await act(async () => {});
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: A }));
    await act(async () => {});
    const calls = vi.mocked(helperRequest).mock.calls.map(([, url, o]) => `${o.method ?? 'GET'} ${url.replace(API, '')}`);
    const getB = calls.indexOf(`GET /${B}`);
    const readB = calls.indexOf(`POST /${B}/read`);
    expect(getB).toBeGreaterThan(-1);
    expect(readB).toBeGreaterThan(getB);
    expect(calls.filter((c) => c === `POST /${B}/read`)).toHaveLength(1);
    expect(posts().find((p) => p.url === `${API}/${B}/read`)!.body).toEqual({ throughSeq: '12' });
    expect(screen.getByText('You sent this request', { exact: false })).toHaveTextContent('T-2000');
  });
});
