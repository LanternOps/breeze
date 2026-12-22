// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * The live thread poll (#13240 W08) together with screenshots (W06): what a
 * poll tick may and may not touch.
 */

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('../lib/helperFetch', () => ({
  helperRequest: vi.fn(),
  getTauriInvoke: vi.fn(async () => bridge.invoke),
  requireDevBearerToken: vi.fn(() => 'dev'),
}));
vi.mock('../stores/chatStore', () => {
  const state = { agentConfig: { api_url: 'https://api.example.test', agent_id: 'a1' } };
  return { useChatStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state) : state), { getState: () => state }) };
});
vi.mock('./windowShowing', () => ({
  windowShowing: vi.fn(async () => true),
  windowFocused: vi.fn(async () => true),
  onWindowShown: vi.fn(() => () => {}),
}));
vi.mock('../shell/usePrincipal', () => ({ usePrincipal: () => ({ status: 'ready', displayName: null }) }));
vi.mock('../computer/ContactCard', () => ({ useSupportContact: () => null }));

import { helperRequest } from '../lib/helperFetch';
import { setUiContext } from '../i18n/uiContext';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { resetThumbnailsForTests } from './attachments';
import type { PreparedImage } from './imagePrep';
import { resetRequestsForTests, useRequestsStore, type RequestMessage, type RequestThreadView } from './requestsStore';
import { RequestsTab } from './RequestsTab';
import { thread } from './testFixtures';

const API = 'https://api.example.test/api/v1/helper/requests';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const X = '33333333-3333-4333-8333-333333333333';
const Z = '55555555-5555-4555-8555-555555555555';
const png = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47));

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: null, logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};
const wrap = (node: ReactNode) => <ShellIdentityContext.Provider value={NORTHWIND}>{node}</ShellIdentityContext.Provider>;
const json = (status: number, body: unknown = {}) => ({ ok: status >= 200 && status < 300, status, body: JSON.stringify(body) });
const image = (): PreparedImage => ({ blob: new Blob(['i'], { type: 'image/png' }), contentType: 'image/png', width: 1, height: 1 });

const shotMsg = (id: string, attachmentId: string, createdAt: string): RequestMessage => ({
  id,
  from: 'staff',
  authorName: 'Sam Rivera',
  body: 'See this',
  createdAt,
  attachments: [{ id: attachmentId, filename: 's.png', contentType: 'image/png', byteSize: 4 }],
});

/** A live thread with one image (X) from the technician; cursor `c1`. */
function liveWithImage(over: Partial<RequestThreadView> = {}): RequestThreadView {
  const t = thread();
  t.messages.push(shotMsg('c2', X, '2026-12-07T10:10:00.000Z'));
  return { ...t, live: { name: 'Sam Rivera' }, cursor: 'c1', ...over };
}

/** Thread GETs answer from the queue; with none queued, "nothing new" on the same cursor. */
let answers: RequestThreadView[] = [];
let last: RequestThreadView;
function stub(first: RequestThreadView) {
  answers = [first];
  last = first;
  vi.mocked(helperRequest).mockImplementation(async (_c, url, opts) => {
    const path = url.replace(API, '') || '/';
    const method = opts.method ?? 'GET';
    if (method === 'GET' && path === '/') return json(200, { requests: [] });
    if (method === 'POST' && path.endsWith('/read')) return json(200, {});
    if (method === 'GET') {
      const next = answers.shift() ?? { ...last, messages: [] };
      last = next;
      return json(200, next);
    }
    return json(404);
  });
}
const polls = () =>
  vi.mocked(helperRequest).mock.calls.filter(([, url, o]) => (o.method ?? 'GET') === 'GET' && url.includes('?since='));
const downloads = () =>
  bridge.invoke.mock.calls
    .filter(([, a]) => (a as { request?: { response_base64?: boolean } } | undefined)?.request?.response_base64)
    .map(([, a]) => (a as { request: { url: string } }).request.url.replace(API, ''));

const advance = (ms: number) => act(async () => {
  await vi.advanceTimersByTimeAsync(ms);
});

async function open(first: RequestThreadView, id = A) {
  stub(first);
  render(wrap(<RequestsTab />));
  await advance(0);
  await act(async () => useRequestsStore.getState().show({ kind: 'thread', id }));
  await advance(0);
}

let created: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  resetRequestsForTests();
  resetThumbnailsForTests();
  vi.mocked(helperRequest).mockReset();
  bridge.invoke.mockReset().mockImplementation(async (cmd: string) =>
    cmd === 'helper_fetch' ? { status: 200, headers: { 'content-type': 'image/png' }, body: '', body_base64: png } : undefined,
  );
  act(() => setUiContext({ locale: 'en' }));
  let n = 0;
  created = vi.fn(() => `blob:u-${++n}`);
  Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() });
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('thumbnails while live', () => {
  it('a tick that changes nothing keeps the thread object and requests no thumbnail', async () => {
    await open(liveWithImage());
    expect(downloads()).toEqual([`/${A}/attachments/${X}`]);
    const img = screen.getByRole('img', { name: 'Screenshot attached to this message' });
    const shown = useRequestsStore.getState().thread;
    const urls = created.mock.calls.length;
    await advance(9_000);
    expect(polls()).toHaveLength(3);
    expect(useRequestsStore.getState().thread).toBe(shown);
    expect(downloads()).toHaveLength(1);
    expect(created.mock.calls.length).toBe(urls);
    expect(screen.getByRole('img', { name: 'Screenshot attached to this message' })).toBe(img);
  });

  it('a tick that appends a message with an image downloads only the new one', async () => {
    await open(liveWithImage());
    answers = [{ ...liveWithImage(), cursor: 'c2', messages: [shotMsg('c3', Z, '2026-12-07T10:12:00.000Z')] }];
    await advance(3_000);
    expect(screen.getAllByRole('img', { name: 'Screenshot attached to this message' })).toHaveLength(2);
    expect(downloads()).toEqual([`/${A}/attachments/${X}`, `/${A}/attachments/${Z}`]);
  });
});

describe('the reply box while live', () => {
  it('a pending screenshot preview, the draft and the send-form draft survive a tick that appends a message', async () => {
    await open(liveWithImage());
    act(() => useRequestsStore.getState().setShot(A, image()));
    const box = screen.getByTestId('request-reply');
    const preview = within(box).getByRole('img', { name: 'Screenshot to attach' });
    const field = within(box).getByRole('textbox', { name: 'Your reply' }) as HTMLTextAreaElement;
    field.focus();
    fireEvent.change(field, { target: { value: 'Here it is' } });
    const shot = useRequestsStore.getState().shots[A];
    const reply = useRequestsStore.getState().replyDrafts[A];
    const formDraft = useRequestsStore.getState().draft;
    const urls = created.mock.calls.length;

    answers = [{ ...liveWithImage(), cursor: 'c2', messages: [shotMsg('c3', Z, '2026-12-07T10:12:00.000Z')] }];
    await advance(3_000);
    expect(polls()).toHaveLength(1);
    expect(within(box).getByRole('img', { name: 'Screenshot to attach' })).toBe(preview);
    expect(useRequestsStore.getState().shots[A]).toBe(shot);
    expect(useRequestsStore.getState().replyDrafts[A]).toBe(reply);
    expect(useRequestsStore.getState().draft).toBe(formDraft);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('Here it is');
    // Only the new message's thumbnail made a blob URL; the preview kept its own.
    expect(created.mock.calls.length).toBe(urls + 1);
  });
});

describe('a head move found by a poll', () => {
  it('shows the head, where a screenshot that could not move is still reported once', async () => {
    const LINE = 'One screenshot was not moved. Attach it again if you still need it.';
    await open(liveWithImage());
    act(() =>
      useRequestsStore.setState({
        shots: { [B]: { image: image(), attachmentId: null, followUp: false, nonce: null, busy: false, error: null, retryAt: null } },
        shotsNotMoved: { [B]: true },
      }),
    );
    expect(screen.queryByText(LINE)).toBeNull();
    // The poll's answer is another request (the head); its whole window follows.
    const head = { ...thread({ id: B, subject: 'Printer offline (continued)' }), live: { name: 'Sam Rivera' }, cursor: 'b1' };
    answers = [head, head];
    await advance(3_000);
    await advance(0);
    expect(useRequestsStore.getState().view).toEqual({ kind: 'thread', id: B });
    expect(screen.getByRole('heading', { name: 'Printer offline (continued)' })).toBeInTheDocument();
    expect(screen.getAllByText(LINE)).toHaveLength(1);
  });
});
