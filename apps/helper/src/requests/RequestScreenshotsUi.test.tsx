// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('../computer/useThisComputer', () => ({
  useThisComputer: () => ({ local: null, name: 'DANA-LT-042', system: 'Windows 11', serial: null, model: null, lastCheckIn: null, online: true, loading: false, failed: false }),
}));
vi.mock('./windowShowing', () => ({ windowShowing: vi.fn(async () => true), onWindowShown: vi.fn(() => () => {}) }));
vi.mock('../home/osAccount', () => ({ useOsAccount: () => ({ username: 'dlopez', realName: 'Dana Lopez' }) }));
const principal = vi.hoisted(() => ({ status: 'ready' as const, displayName: null as string | null }));
vi.mock('../shell/usePrincipal', () => ({ usePrincipal: () => ({ ...principal }) }));
const prep = vi.hoisted(() => ({ prepareImage: vi.fn() }));
vi.mock('./imagePrep', async (orig) => ({ ...(await orig<typeof import('./imagePrep')>()), prepareImage: prep.prepareImage }));
const cap = vi.hoisted(() => ({ captureAvailable: vi.fn(async () => false), captureScreen: vi.fn() }));
vi.mock('./screenCapture', () => cap);

import { helperRequest } from '../lib/helperFetch';
import { setUiContext } from '../i18n/uiContext';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { loadThumbnail, resetThumbnailsForTests } from './attachments';
import type { PreparedImage } from './imagePrep';
import { resetRequestsForTests, useRequestsStore, type RequestThreadView, type Shot } from './requestsStore';
import { RequestsTab, useRequestsSync } from './RequestsTab';
import { summary, thread } from './testFixtures';

const API = 'https://api.example.test/api/v1/helper/requests';
const A = '11111111-1111-4111-8111-111111111111';
const X = '33333333-3333-4333-8333-333333333333';
const Y = '44444444-4444-4444-8444-444444444444';

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: null, logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};
const wrap = (node: ReactNode) => <ShellIdentityContext.Provider value={NORTHWIND}>{node}</ShellIdentityContext.Provider>;
const json = (status: number, body: unknown = {}) => ({ ok: status >= 200 && status < 300, status, body: JSON.stringify(body) });
const image = (): PreparedImage => ({ blob: new Blob(['i'], { type: 'image/png' }), contentType: 'image/png', width: 1, height: 1 });
const png = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47));

function api(routes: Record<string, unknown>) {
  vi.mocked(helperRequest).mockImplementation(async (_c, url, opts) => {
    const v = routes[`${opts.method ?? 'GET'} ${url.replace(API, '') || '/'}`];
    if (v === undefined) return json(404);
    if (v instanceof Error) throw v;
    return v as ReturnType<typeof json>;
  });
}
const downloads = () =>
  bridge.invoke.mock.calls.filter(([, a]) => (a as { request: { response_base64?: boolean } }).request.response_base64);

function withAttachments(): RequestThreadView {
  const t = thread();
  t.messages.push(
    { id: 'c2', from: 'you', authorName: 'Dana', body: '', createdAt: '2026-12-07T10:10:00.000Z', attachments: [{ id: X, filename: 's.png', contentType: 'image/png', byteSize: 4 }] },
    { id: 'c3', from: 'staff', authorName: 'Sam Rivera', body: 'Thanks, see this', createdAt: '2026-12-07T10:11:00.000Z', attachments: [
      { id: Y, filename: 'notes.pdf', contentType: 'application/pdf', byteSize: 4 },
    ] },
  );
  return t;
}

const shotState = (over: Partial<Shot>): Shot => ({
  image: image(),
  attachmentId: null,
  followUp: true,
  nonce: null,
  busy: false,
  error: 'failed',
  retryAt: null,
  ...over,
});

let urls: { create: ReturnType<typeof vi.fn>; revoke: ReturnType<typeof vi.fn> };
beforeEach(() => {
  sessionStorage.clear();
  resetRequestsForTests();
  resetThumbnailsForTests();
  vi.mocked(helperRequest).mockReset();
  bridge.invoke.mockReset();
  prep.prepareImage.mockReset().mockImplementation(async () => image());
  cap.captureAvailable.mockReset().mockResolvedValue(false);
  cap.captureScreen.mockReset();
  act(() => setUiContext({ locale: 'en' }));
  let n = 0;
  urls = { create: vi.fn(() => `blob:u-${++n}`), revoke: vi.fn() };
  Object.assign(URL, { createObjectURL: urls.create, revokeObjectURL: urls.revoke });
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function showThread(t: RequestThreadView = thread()) {
  api({
    'GET /': json(200, { requests: [summary()] }),
    [`GET /${A}`]: json(200, t),
    // The poll's answer: nothing new (an unknown path would end the thread as gone).
    [`GET /${A}?since=${t.cursor}`]: json(200, { ...t, messages: [] }),
  });
  const view = render(wrap(<RequestsTab />));
  await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: A }));
  await act(async () => {});
  return view;
}

describe('the send form', () => {
  it('offers the picker, and a failed screenshot upload opens the sent request with the retry line', async () => {
    api({ 'GET /': json(200, { requests: [] }), 'POST /': json(201, summary()), [`GET /${A}`]: json(200, thread()) });
    bridge.invoke.mockResolvedValue({ status: 500, headers: {}, body: JSON.stringify({ error: 'server words' }) });
    render(wrap(<RequestsTab />));
    act(() => useRequestsStore.getState().show({ kind: 'form' }));
    await act(async () => {});
    const form = screen.getByTestId('request-form');
    fireEvent.change(within(form).getByRole('textbox', { name: 'What do you need help with?' }), { target: { value: 'Printer' } });
    fireEvent.click(within(form).getByRole('radio', { name: 'No' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Add a screenshot' }));
    fireEvent.change(form.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 's.png', { type: 'image/png' })] } });
    await act(async () => {});
    fireEvent.click(within(form).getByRole('button', { name: 'Attach' }));
    expect(bridge.invoke).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(form).getByRole('button', { name: 'Send to Northwind IT' }));
    });
    await act(async () => {});
    expect(screen.getByTestId('request-thread')).toBeInTheDocument();
    const line = screen.getByTestId('shot-retry');
    expect(line).toHaveTextContent('Your request was sent. The screenshot was not.');
    expect(line).not.toHaveTextContent('server words');
    expect(within(line).getByRole('button', { name: 'Try again' })).toBeEnabled();
  });
});

describe('a screenshot that could not move with its request', () => {
  const LINE = 'One screenshot was not moved. Attach it again if you still need it.';

  it('shows one polite line on the head, which can be dismissed; the head keeps its own screenshot', async () => {
    useRequestsStore.setState({ shots: { [A]: shotState({ followUp: false, error: null }) }, shotsNotMoved: { [A]: true } });
    await showThread();
    const line = screen.getByText(LINE);
    expect(line.closest('[role="status"]')).not.toBeNull();
    expect(screen.getAllByText(LINE)).toHaveLength(1);
    expect(screen.getByAltText(/screenshot/i)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(line.closest('[role="status"]') as HTMLElement).getByRole('button', { name: 'Close' }));
    });
    expect(screen.queryByText(LINE)).toBeNull();
    expect(useRequestsStore.getState().shots[A]).toBeDefined();
  });
});

describe('the retry line', () => {
  it.each([
    ['too_large', 'This screenshot is too large to send. The limit is 10 MB.', false],
    ['dimensions_too_large', 'This picture is too big to send. Try a smaller screenshot.', false],
    ['unsupported_type', "This kind of file can't be sent. Use a PNG, JPEG or WebP picture.", false],
    ['rate_limited', 'Several screenshots were sent from this computer recently.', true],
    ['storage_unavailable', "Screenshots can't be received right now.", true],
    ['network', "Couldn't connect.", true],
  ] as const)('%s has its own message', async (error, text, retry) => {
    useRequestsStore.setState({ shots: { [A]: shotState({ error }) } });
    await showThread();
    const line = screen.getByTestId('shot-retry');
    expect(line).toHaveTextContent('Your request was sent. The screenshot was not.');
    expect(line).toHaveTextContent(text);
    expect(!!within(line).queryByRole('button', { name: 'Try again' })).toBe(retry);
    expect(within(line).getByRole('button', { name: 'Remove' })).toBeInTheDocument();
  });

  it('a generic failure says once that the request was sent and the screenshot was not', async () => {
    useRequestsStore.setState({ shots: { [A]: shotState({ error: 'failed' }) } });
    await showThread();
    const line = screen.getByTestId('shot-retry');
    expect(within(line).getByRole('alert')).toHaveTextContent('Your request was sent. The screenshot was not.');
    expect(line).not.toHaveTextContent('The screenshot was not sent.');
    expect(within(line).getAllByText(/screenshot was not/)).toHaveLength(1);
    expect(within(line).getByRole('button', { name: 'Try again' })).toBeEnabled();
  });

  it('Try again stays off until Retry-After has passed, and says when', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 7, 10, 0, 0), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const retryAt = new Date(2026, 11, 7, 11, 0, 0).getTime();
    useRequestsStore.setState({ shots: { [A]: shotState({ error: 'rate_limited', retryAt }) } });
    await showThread();
    const line = screen.getByTestId('shot-retry');
    const button = within(line).getByRole('button', { name: 'Try again' });
    expect(button).toBeDisabled();
    expect(line).toHaveTextContent(/You can try again at 11:00\sAM\./);
    await act(async () => {
      vi.advanceTimersByTime(3_600_100);
    });
    expect(within(screen.getByTestId('shot-retry')).getByRole('button', { name: 'Try again' })).toBeEnabled();
  });

  it('Try again resends, and the line is gone once it is sent', async () => {
    useRequestsStore.setState({ shots: { [A]: shotState({ attachmentId: X, nonce: '55555555-5555-4555-8555-555555555555' }) } });
    await showThread();
    api({ [`POST /${A}/replies`]: json(201, { comment: { id: 'c9' } }), [`GET /${A}`]: json(200, thread()) });
    await act(async () => {
      fireEvent.click(within(screen.getByTestId('shot-retry')).getByRole('button', { name: 'Try again' }));
    });
    expect(screen.queryByTestId('shot-retry')).toBeNull();
    expect(screen.getByText('Screenshot sent.')).toBeInTheDocument();
  });
});

describe('attachments in the thread', () => {
  it('an attachment-only reply shows the image and no text, and thumbnails are fetched once', async () => {
    bridge.invoke.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, body: '', body_base64: png });
    await showThread(withAttachments());
    await act(async () => {});
    const img = screen.getByRole('img', { name: 'Screenshot attached to this message' });
    expect(img.getAttribute('src')).toMatch(/^blob:/);
    expect(img.closest('.ws-request-msg')!.querySelector('.ws-request-msg-plain')).toBeNull();
    // The PDF on the staff reply is never downloaded.
    expect(downloads()).toHaveLength(1);
    // A poll that returns the same thread does not download again.
    await act(async () => useRequestsStore.setState({ thread: withAttachments() }));
    await act(async () => {});
    expect(downloads()).toHaveLength(1);
    expect((downloads()[0]![1] as { request: { url: string } }).request.url).toBe(`${API}/${A}/attachments/${X}`);
  });

  it('the thumbnail opens larger in the window and closes with Escape', async () => {
    bridge.invoke.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, body: '', body_base64: png });
    await showThread(withAttachments());
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Show the screenshot larger' }));
    const dialog = screen.getByRole('dialog', { name: 'Screenshot' });
    expect(within(dialog).getByRole('img', { name: 'Screenshot attached to this message' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the larger view sits on the page body, outside the conversation log, and keeps focus until it closes', async () => {
    bridge.invoke.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, body: '', body_base64: png });
    await showThread(withAttachments());
    await act(async () => {});
    const thumb = screen.getByRole('button', { name: 'Show the screenshot larger' });
    fireEvent.click(thumb);
    const dialog = screen.getByRole('dialog', { name: 'Screenshot' });
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog.closest('[role="log"]')).toBeNull();
    const close = within(dialog).getByRole('button', { name: 'Close' });
    fireEvent.keyDown(close, { key: 'Tab' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(close).toHaveFocus();
    fireEvent.click(close);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(thumb).toHaveFocus();
  });

  it('blob URLs are revoked when the thread goes', async () => {
    bridge.invoke.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, body: '', body_base64: png });
    const view = await showThread(withAttachments());
    await act(async () => {});
    const made = urls.create.mock.results.map((r) => r.value as string);
    expect(made.length).toBeGreaterThan(0);
    view.unmount();
    for (const u of made) expect(urls.revoke).toHaveBeenCalledWith(u);
  });

  it('a thumbnail that cannot be fetched says so, and is fetched again only on Try again', async () => {
    bridge.invoke.mockResolvedValueOnce({ status: 429, headers: {}, body: '{}' });
    await showThread(withAttachments());
    await act(async () => {});
    expect(screen.getByText("This screenshot can't be shown right now.")).toBeInTheDocument();
    // A poll that re-renders the thread does not fetch it again.
    await act(async () => useRequestsStore.setState({ thread: withAttachments() }));
    expect(downloads()).toHaveLength(1);
    bridge.invoke.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, body: '', body_base64: png });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    });
    await act(async () => {});
    expect(downloads()).toHaveLength(2);
    expect(screen.getByRole('img', { name: 'Screenshot attached to this message' })).toBeInTheDocument();
  });

  it('opening a thread again fetches a thumbnail that failed', async () => {
    bridge.invoke.mockResolvedValueOnce({ status: 429, headers: {}, body: '{}' });
    expect(await loadThumbnail(A, X)).toBeNull();
    bridge.invoke.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, body: '', body_base64: png });
    api({ [`GET /${A}`]: json(200, thread()) });
    await useRequestsStore.getState().open(A);
    expect(await loadThumbnail(A, X)).not.toBeNull();
    expect(downloads()).toHaveLength(2);
  });

  it('a change of person empties the thumbnails', async () => {
    bridge.invoke.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, body: '', body_base64: png });
    api({ 'GET /': json(200, { requests: [] }) });
    principal.displayName = 'Dana';
    const hook = renderHook(() => useRequestsSync(true));
    await loadThumbnail(A, X);
    hook.rerender();
    await loadThumbnail(A, X);
    expect(downloads()).toHaveLength(1);
    principal.displayName = 'Sam';
    hook.rerender();
    await loadThumbnail(A, X);
    expect(downloads()).toHaveLength(2);
    principal.displayName = null;
  });

  it('the reply box keeps Send off until its screenshot may be sent again', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 7, 10, 0, 0), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const retryAt = new Date(2026, 11, 7, 10, 0, 30).getTime();
    useRequestsStore.setState({ shots: { [A]: shotState({ followUp: false, error: 'storage_unavailable', retryAt }) } });
    await showThread();
    const box = screen.getByTestId('request-reply');
    expect(within(box).getByRole('alert')).toHaveTextContent("Screenshots can't be received right now.");
    expect(within(box).getByRole('button', { name: 'Send' })).toBeDisabled();
    await act(async () => {
      vi.advanceTimersByTime(30_100);
    });
    expect(within(screen.getByTestId('request-reply')).getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('the reply box offers the picker; an attached image alone enables Send', async () => {
    await showThread();
    const box = screen.getByTestId('request-reply');
    expect(within(box).getByRole('button', { name: 'Send' })).toBeDisabled();
    act(() => useRequestsStore.getState().setShot(A, image()));
    expect(within(box).getByRole('img', { name: 'Screenshot to attach' })).toBeInTheDocument();
    expect(within(box).getByRole('button', { name: 'Send' })).toBeEnabled();
  });
});

describe('Capture screen in the form and the reply box (#13495)', () => {
  const capturedFile = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'screenshot.png', { type: 'image/png' });
  const uploads = () =>
    bridge.invoke.mock.calls.filter(([cmd, a]) => cmd === 'helper_fetch' && (a as { request: { body_base64?: string } }).request.body_base64);

  it('the send form: nothing is uploaded on Attach, exactly one upload on Send', async () => {
    cap.captureAvailable.mockResolvedValue(true);
    cap.captureScreen.mockResolvedValue({ outcome: 'image', file: capturedFile() });
    api({ 'GET /': json(200, { requests: [] }), 'POST /': json(201, summary()), [`GET /${A}`]: json(200, thread()) });
    bridge.invoke.mockResolvedValue({ status: 201, headers: {}, body: JSON.stringify({ id: X, filename: 's.png', contentType: 'image/png', byteSize: 4 }) });
    render(wrap(<RequestsTab />));
    act(() => useRequestsStore.getState().show({ kind: 'form' }));
    await act(async () => {});
    const form = screen.getByTestId('request-form');
    fireEvent.change(within(form).getByRole('textbox', { name: 'What do you need help with?' }), { target: { value: 'Printer' } });
    fireEvent.click(within(form).getByRole('radio', { name: 'No' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Capture screen' }));
    await act(async () => {});
    expect(prep.prepareImage).toHaveBeenCalledTimes(1);
    fireEvent.click(within(form).getByRole('button', { name: 'Attach' }));
    await act(async () => {});
    expect(uploads()).toHaveLength(0);
    await act(async () => {
      fireEvent.click(within(form).getByRole('button', { name: 'Send to Northwind IT' }));
    });
    await act(async () => {});
    expect(uploads()).toHaveLength(1);
  });

  it('the reply box: nothing is uploaded on Attach, exactly one upload on Send', async () => {
    cap.captureAvailable.mockResolvedValue(true);
    cap.captureScreen.mockResolvedValue({ outcome: 'image', file: capturedFile() });
    await showThread();
    bridge.invoke.mockResolvedValue({ status: 201, headers: {}, body: JSON.stringify({ id: X, filename: 's.png', contentType: 'image/png', byteSize: 4 }) });
    const box = screen.getByTestId('request-reply');
    fireEvent.click(within(box).getByRole('button', { name: 'Capture screen' }));
    await act(async () => {});
    fireEvent.click(within(box).getByRole('button', { name: 'Attach' }));
    await act(async () => {});
    expect(uploads()).toHaveLength(0);
    await act(async () => {
      fireEvent.click(within(box).getByRole('button', { name: 'Send' }));
    });
    await act(async () => {});
    expect(uploads()).toHaveLength(1);
  });

  it('closing the form while the dialog is open discards the result', async () => {
    cap.captureAvailable.mockResolvedValue(true);
    let resolve!: (v: unknown) => void;
    cap.captureScreen.mockReturnValue(new Promise((r) => (resolve = r)));
    api({ 'GET /': json(200, { requests: [] }) });
    render(wrap(<RequestsTab />));
    act(() => useRequestsStore.getState().show({ kind: 'form' }));
    await act(async () => {});
    fireEvent.click(within(screen.getByTestId('request-form')).getByRole('button', { name: 'Capture screen' }));
    fireEvent.click(within(screen.getByTestId('request-form')).getByRole('button', { name: 'Cancel' }));
    await act(async () => resolve({ outcome: 'image', file: capturedFile() }));
    expect(prep.prepareImage).not.toHaveBeenCalled();
    expect(useRequestsStore.getState().draftImage).toBeNull();
  });

  it('switching to another request while the dialog is open discards the result', async () => {
    cap.captureAvailable.mockResolvedValue(true);
    let resolve!: (v: unknown) => void;
    cap.captureScreen.mockReturnValue(new Promise((r) => (resolve = r)));
    const B = '22222222-2222-4222-8222-222222222222';
    await showThread();
    fireEvent.click(within(screen.getByTestId('request-reply')).getByRole('button', { name: 'Capture screen' }));
    const other = { ...thread(), request: { ...thread().request, id: B } };
    await act(async () => useRequestsStore.setState({ thread: other as RequestThreadView, view: { kind: 'thread', id: B } }));
    await act(async () => resolve({ outcome: 'image', file: capturedFile() }));
    expect(prep.prepareImage).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('request-reply')).queryByRole('img', { name: 'Screenshot to attach' })).toBeNull();
  });

  it('a click in the next request while the first dialog is still open says a screenshot is already being taken', async () => {
    cap.captureAvailable.mockResolvedValue(true);
    let resolve!: (v: unknown) => void;
    cap.captureScreen.mockReturnValueOnce(new Promise((r) => (resolve = r))).mockResolvedValueOnce({ outcome: 'busy' });
    const B = '22222222-2222-4222-8222-222222222222';
    await showThread();
    fireEvent.click(within(screen.getByTestId('request-reply')).getByRole('button', { name: 'Capture screen' }));
    const other = { ...thread(), request: { ...thread().request, id: B } };
    await act(async () => useRequestsStore.setState({ thread: other as RequestThreadView, view: { kind: 'thread', id: B } }));
    const reply = screen.getByTestId('request-reply');
    await act(async () => fireEvent.click(within(reply).getByRole('button', { name: 'Capture screen' })));
    expect(within(reply).getByRole('status')).toHaveTextContent('A screenshot is already being taken.');
    expect(within(reply).queryByRole('alert')).toBeNull();
    await act(async () => resolve({ outcome: 'cancelled' }));
  });
});
