// @vitest-environment jsdom
import attachmentFetchRs from '../../src-tauri/src/attachment_fetch.rs?raw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('../lib/helperFetch', () => ({
  helperRequest: vi.fn(),
  getTauriInvoke: vi.fn(async () => bridge.invoke),
  requireDevBearerToken: vi.fn(() => 'dev'),
}));
vi.mock('../stores/chatStore', () => {
  const state = { agentConfig: { api_url: 'https://api.example.test/', agent_id: 'a1' } };
  return { useChatStore: Object.assign(() => state, { getState: () => state }) };
});

import {
  blobFromBase64,
  downloadScreenshot,
  forgetFailedThumbnails,
  loadThumbnail,
  noteThumbnailOwner,
  retryThumbnail,
  parseRetryAfter,
  REDIRECT_REFUSED,
  resetThumbnailsForTests,
  toBase64,
  uploadScreenshot,
} from './attachments';
import type { PreparedImage } from './imagePrep';

const API = 'https://api.example.test/api/v1/helper/requests';
/** Standard base64, independent of the code under test. */
const b64 = (bytes: ArrayLike<number>) => btoa(String.fromCharCode(...Array.from(bytes)));

const R = '11111111-1111-4111-8111-111111111111';
const X = '33333333-3333-4333-8333-333333333333';

const image = (bytes = [1, 2, 3, 250]): PreparedImage => ({
  blob: new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
  contentType: 'image/png',
  width: 2,
  height: 2,
});
const answer = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => ({
  status,
  headers,
  body: JSON.stringify(body),
  body_base64: null,
  stream_id: null,
});

beforeEach(() => {
  bridge.invoke.mockReset();
  resetThumbnailsForTests();
  vi.useRealTimers();
});
afterEach(() => vi.restoreAllMocks());

describe('base64', () => {
  it('round-trips bytes of every value', async () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256);
    const encoded = await toBase64(new Blob([bytes]));
    let expected = '';
    for (let i = 0; i < bytes.length; i += 4096) expected += String.fromCharCode(...bytes.subarray(i, i + 4096));
    expect(encoded).toBe(btoa(expected));
    const back = blobFromBase64(encoded, 'image/png');
    expect(back.type).toBe('image/png');
    expect(await toBase64(back)).toBe(encoded);
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds and dates, and falls back', () => {
    const now = Date.parse('2026-12-07T10:00:00Z');
    expect(parseRetryAfter('120', now, 30)).toBe(now + 120_000);
    expect(parseRetryAfter('Mon, 07 Dec 2026 10:05:00 GMT', now, 30)).toBe(Date.parse('2026-12-07T10:05:00Z'));
    expect(parseRetryAfter(undefined, now, 30)).toBe(now + 30_000);
    expect(parseRetryAfter('soon', now, 30)).toBe(now + 30_000);
  });
});

describe('parseRetryAfter clamps the wait to one hour', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  it.each([
    ['seconds', '600', now + 600_000],
    ['an hour exactly', '3600', now + 3_600_000],
    ['huge seconds', '99999999999', now + 3_600_000],
    ['a date in an hour and a half', 'Mon, 07 Dec 2026 11:30:00 GMT', now + 3_600_000],
    ['a date in the past', 'Mon, 07 Dec 2026 09:00:00 GMT', now],
    ['a negative number', '-5', now + 30_000],
    ['a fraction', '1.5', now + 30_000],
  ])('%s', (_name, value, want) => {
    expect(parseRetryAfter(value, now, 30)).toBe(want);
  });
});

describe('uploadScreenshot', () => {
  it('sends the prepared bytes as base64 with the prepared type, and nothing else', async () => {
    bridge.invoke.mockResolvedValueOnce(answer(201, { id: X, filename: 's.png', contentType: 'image/png', byteSize: 4 }));
    const out = await uploadScreenshot(R, image());
    expect(out).toEqual({ ok: true, attachment: { id: X, filename: 's.png', contentType: 'image/png', byteSize: 4 } });
    expect(bridge.invoke).toHaveBeenCalledWith('helper_fetch', {
      request: {
        url: `${API}/${R}/attachments`,
        method: 'POST',
        body_base64: b64([1, 2, 3, 250]),
        body_content_type: 'image/png',
        stream: false,
      },
    });
  });

  it('an upload the server redirected is the generic not-sent failure, and a redirected download is not shown', async () => {
    expect(attachmentFetchRs).toContain(`"${REDIRECT_REFUSED}"`);
    const redirected = new Error(REDIRECT_REFUSED);
    bridge.invoke.mockRejectedValueOnce(redirected);
    expect(await uploadScreenshot(R, image())).toEqual({ ok: false, error: 'failed', retryAt: null, moved: null });
    bridge.invoke.mockRejectedValueOnce(redirected);
    expect(await downloadScreenshot(R, X)).toBeNull();
  });

  it('a slow upload that succeeds is a success: the window waits for the real outcome, and uploads once', async () => {
    vi.useFakeTimers();
    bridge.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve(answer(201, { id: X, filename: 's.png', contentType: 'image/png', byteSize: 4 })), 179_000),
        ),
    );
    const pending = uploadScreenshot(R, image());
    await vi.advanceTimersByTimeAsync(179_000);
    expect(await pending).toMatchObject({ ok: true, attachment: { id: X } });
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    [413, 'too_large'],
    [413, 'dimensions_too_large'],
    [415, 'unsupported_type'],
  ] as const)('maps %i %s to its own kind with no wait', async (status, code) => {
    bridge.invoke.mockResolvedValueOnce(answer(status, { code, error: 'server words' }));
    expect(await uploadScreenshot(R, image())).toEqual({ ok: false, error: code, retryAt: null, moved: null });
  });

  it('honours Retry-After on 429 rate_limited', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-07T10:00:00Z') });
    bridge.invoke.mockResolvedValueOnce(answer(429, { code: 'rate_limited' }, { 'retry-after': '3600' }));
    expect(await uploadScreenshot(R, image())).toEqual({
      ok: false, error: 'rate_limited', retryAt: Date.parse('2026-12-07T11:00:00Z'), moved: null,
    });
  });

  it('waits 30 seconds on 503 storage_unavailable', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-07T10:00:00Z') });
    bridge.invoke.mockResolvedValueOnce(answer(503, { code: 'storage_unavailable' }, { 'retry-after': '30' }));
    expect(await uploadScreenshot(R, image())).toMatchObject({ error: 'storage_unavailable', retryAt: Date.parse('2026-12-07T10:00:30Z') });
    bridge.invoke.mockResolvedValueOnce(answer(503, { code: 'storage_unavailable' }));
    expect(await uploadScreenshot(R, image())).toMatchObject({ error: 'storage_unavailable', retryAt: Date.parse('2026-12-07T10:00:30Z') });
  });

  it('follows a moved request and reads other failures', async () => {
    const head = { id: X, number: 'T-2', subject: 's', state: 'open', createdAt: '', lastActivityAt: '', unread: false, lastReplyBy: null };
    bridge.invoke.mockResolvedValueOnce(answer(409, { code: 'request_moved', request: head }));
    expect(await uploadScreenshot(R, image())).toMatchObject({ ok: false, error: 'failed', moved: head });
    bridge.invoke.mockRejectedValueOnce(new Error('principal_unavailable'));
    expect(await uploadScreenshot(R, image())).toMatchObject({ ok: false, error: 'reconnecting' });
    bridge.invoke.mockRejectedValueOnce(new Error('connection reset'));
    expect(await uploadScreenshot(R, image())).toMatchObject({ ok: false, error: 'network' });
    bridge.invoke.mockResolvedValueOnce(answer(500, { error: 'x' }));
    expect(await uploadScreenshot(R, image())).toMatchObject({ ok: false, error: 'failed' });
  });
});

describe('downloads', () => {
  const png = b64([0x89, 0x50, 0x4e, 0x47]);
  const ok = (type = 'image/png') => ({ status: 200, headers: { 'content-type': type }, body: '', body_base64: png, stream_id: null });

  it('asks Rust for the bytes of the download route and builds a typed Blob', async () => {
    bridge.invoke.mockResolvedValueOnce(ok());
    const out = await downloadScreenshot(R, X);
    expect(bridge.invoke).toHaveBeenCalledWith('helper_fetch', {
      request: { url: `${API}/${R}/attachments/${X}`, method: 'GET', response_base64: true, stream: false },
    });
    expect(out?.type).toBe('image/png');
  });

  it('refuses a type outside the three image types', async () => {
    bridge.invoke.mockResolvedValueOnce(ok('text/html'));
    expect(await downloadScreenshot(R, X)).toBeNull();
    bridge.invoke.mockResolvedValueOnce(answer(404, { error: 'Request not found' }));
    expect(await downloadScreenshot(R, X)).toBeNull();
  });

  it('thumbnails are fetched once per attachment', async () => {
    bridge.invoke.mockResolvedValue(ok());
    const [a, b] = await Promise.all([loadThumbnail(R, X), loadThumbnail(R, X)]);
    const c = await loadThumbnail(R, X);
    expect(a).toBe(b);
    expect(c).toBe(a);
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
  });

  it('a failed thumbnail is not fetched again on the next mount, only on Try again or the next thread open', async () => {
    bridge.invoke.mockRejectedValueOnce(new Error('connection reset')).mockResolvedValue(ok());
    expect(await loadThumbnail(R, X)).toBeNull();
    expect(await loadThumbnail(R, X)).toBeNull();
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    retryThumbnail(X);
    expect(await loadThumbnail(R, X)).not.toBeNull();
    expect(bridge.invoke).toHaveBeenCalledTimes(2);

    resetThumbnailsForTests();
    bridge.invoke.mockReset().mockRejectedValueOnce(new Error('connection reset')).mockResolvedValue(ok());
    expect(await loadThumbnail(R, X)).toBeNull();
    forgetFailedThumbnails();
    expect(await loadThumbnail(R, X)).not.toBeNull();
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
  });

  it('at most two downloads are in flight; the rest wait their turn', async () => {
    const releases: Array<() => void> = [];
    bridge.invoke.mockImplementation(
      () => new Promise((resolve) => releases.push(() => resolve(ok()))),
    );
    const ids = ['a', 'b', 'c', 'd'].map((c) => `${c.repeat(8)}-0000-4000-8000-000000000000`);
    const loads = ids.map((id) => loadThumbnail(R, id));
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
    releases.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.invoke).toHaveBeenCalledTimes(3);
    while (releases.length) {
      releases.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect((await Promise.all(loads)).every((b) => b !== null)).toBe(true);
    expect(bridge.invoke).toHaveBeenCalledTimes(4);
  });

  it('keeps the most recently used thumbnails within its byte cap', async () => {
    resetThumbnailsForTests({ capBytes: 10 }); // each test blob is 4 bytes
    bridge.invoke.mockResolvedValue(ok());
    const [a, b, c] = ['a', 'b', 'c'].map((ch) => `${ch.repeat(8)}-0000-4000-8000-000000000000`);
    await loadThumbnail(R, a!);
    await loadThumbnail(R, b!);
    await loadThumbnail(R, a!); // a is now the most recent
    await loadThumbnail(R, c!); // b is evicted
    expect(bridge.invoke).toHaveBeenCalledTimes(3);
    await loadThumbnail(R, a!);
    expect(bridge.invoke).toHaveBeenCalledTimes(3);
    await loadThumbnail(R, b!);
    expect(bridge.invoke).toHaveBeenCalledTimes(4);
  });

  it('the cap is 50 MB', async () => {
    const mod = await import('./attachments');
    expect(mod.THUMBNAIL_CACHE_BYTES).toBe(50 * 1024 * 1024);
  });

  it('a change of person or credential empties the cache, and a download begun before it is not kept', async () => {
    noteThumbnailOwner('ready:Dana');
    bridge.invoke.mockResolvedValue(ok());
    await loadThumbnail(R, X);
    noteThumbnailOwner('ready:Dana');
    await loadThumbnail(R, X);
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    noteThumbnailOwner('ready:Sam');
    await loadThumbnail(R, X);
    expect(bridge.invoke).toHaveBeenCalledTimes(2);

    let release!: () => void;
    bridge.invoke.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(ok()))));
    const Z = '66666666-6666-4666-8666-666666666666';
    const early = loadThumbnail(R, Z);
    await new Promise((r) => setTimeout(r, 0));
    noteThumbnailOwner('unavailable:');
    release();
    expect(await early).toBeNull();
    await loadThumbnail(R, Z);
    expect(bridge.invoke).toHaveBeenCalledTimes(4);
  });
});
