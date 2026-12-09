// Partner previews in the features store (#13604): the store adds the signed-in
// partner's preview grants (GET /config/preview-features) to the server-wide
// list from /config, and drops them whenever the signed-in identity changes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real auth store drives sign-in and sign-out; only the network is faked.
vi.mock('./auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./auth')>();
  return { ...actual, fetchWithAuth: vi.fn() };
});

// The shipped list may be empty when this runs; the rule under test is how the
// store treats whatever the list holds.
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['device_compare', 'asset_circuits'] as const),
  };
});

import { act, renderHook } from '@testing-library/react';
import { fetchWithAuth, useAuthStore } from './auth';
import {
  PARTNER_PREVIEWS_SIGN_IN_WAIT_MS,
  useFeaturesStore,
  usePartnerPreviewsForSession,
  waitForPartnerPreviews,
} from './featuresStore';
import { partnerPreviewsCache, resetPartnerPreviewsCache } from '../lib/partnerPreviewsCache';
import { PREVIEW_HINT_COOKIE, clearPreviewHintCookie, writePreviewHintCookie } from '../lib/previewHintCookie';

const fetchMock = vi.mocked(fetchWithAuth);

const res = (payload: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const userA = { id: 'user-a', email: 'a@partner-a.test', name: 'A', mfaEnabled: false } as never;
const userB = { id: 'user-b', email: 'b@partner-b.test', name: 'B', mfaEnabled: false } as never;
const tokens = { accessToken: 'token', expiresInSeconds: 900 } as never;

const previewCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/config/preview-features');

/** The raw value of the preview hint cookie, or undefined when it is not set. */
function hintCookie(): string | undefined {
  return document.cookie
    .split('; ')
    .find((part) => part.startsWith(`${PREVIEW_HINT_COOKIE}=`))
    ?.slice(PREVIEW_HINT_COOKIE.length + 1);
}

function signIn(user: never) {
  useAuthStore.getState().login(user, tokens);
}

async function loadServerList(previewFeatures: string[]) {
  fetchMock.mockImplementationOnce(async () => res({ previewFeatures }));
  await useFeaturesStore.getState().load();
}

describe('featuresStore partner previews', () => {
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    useAuthStore.getState().logout();
    resetPartnerPreviewsCache();
    useFeaturesStore.setState({
      loaded: false,
      configOk: false,
      serverPreviewFeatures: [],
      partnerPreviews: [],
      partnerPreviewsSettled: false,
      previewFeatures: [],
    });
  });

  afterEach(() => {
    useAuthStore.getState().logout();
    clearPreviewHintCookie();
    errSpy.mockRestore();
  });

  it('starts with no partner previews and unsettled', () => {
    const initial = useFeaturesStore.getInitialState();
    expect(initial.serverPreviewFeatures).toEqual([]);
    expect(initial.partnerPreviews).toEqual([]);
    expect(initial.partnerPreviewsSettled).toBe(false);
  });

  it('previewFeatures is the server list until partner previews load, then the union in registry order', async () => {
    await loadServerList(['c2c_backup']);
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['c2c_backup']);

    signIn(userA);
    fetchMock.mockImplementationOnce(async () =>
      res({
        previewFeatures: ['c2c_backup', 'device_compare', 'asset_circuits'],
        partnerPreviews: [
          { key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' },
          { key: 'device_compare', enabledAt: '2026-12-02T10:00:00.000Z' },
        ],
      }),
    );
    const pending = useFeaturesStore.getState().loadPartnerPreviews();
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['c2c_backup']);
    expect(useFeaturesStore.getState().partnerPreviewsSettled).toBe(false);
    await pending;

    const state = useFeaturesStore.getState();
    expect(previewCalls()).toEqual([['/config/preview-features', { method: 'GET' }]]);
    expect(state.serverPreviewFeatures).toEqual(['c2c_backup']);
    expect(state.partnerPreviews).toEqual([
      { key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' },
      { key: 'device_compare', enabledAt: '2026-12-02T10:00:00.000Z' },
    ]);
    expect(state.partnerPreviewsSettled).toBe(true);
    // Registry order, not the order the grants arrived in.
    expect(state.previewFeatures).toEqual(['c2c_backup', 'device_compare', 'asset_circuits']);
  });

  it('a /config answer that lands after partner previews keeps the union', async () => {
    signIn(userA);
    fetchMock.mockImplementationOnce(async () =>
      res({ partnerPreviews: [{ key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' }] }),
    );
    await useFeaturesStore.getState().loadPartnerPreviews();
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['asset_circuits']);

    await loadServerList(['c2c_backup']);
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['c2c_backup', 'asset_circuits']);
  });

  it('keeps only partner-previewable hidden keys with a string date, and never stores anything else from a grant', async () => {
    signIn(userA);
    fetchMock.mockImplementationOnce(async () =>
      res({
        partnerPreviews: [
          { key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z', reason: 'Lab tenant', enabledBy: 'x' },
          { key: 'c2c_backup', enabledAt: '2026-12-01T10:00:00.000Z' },
          { key: 'dr_plans', enabledAt: '2026-12-01T10:00:00.000Z' },
          { key: 'not_a_key', enabledAt: '2026-12-01T10:00:00.000Z' },
          { key: 'device_compare' },
          { key: 'device_compare', enabledAt: 7 },
          null,
          'asset_circuits',
        ],
      }),
    );
    await useFeaturesStore.getState().loadPartnerPreviews();
    expect(useFeaturesStore.getState().partnerPreviews).toEqual([
      { key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' },
    ]);
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['asset_circuits']);
  });

  it('a 404 from /config/preview-features (older API) settles with no partner previews', async () => {
    await loadServerList(['c2c_backup']);
    signIn(userA);
    fetchMock.mockImplementationOnce(async () => res({ error: 'Not found' }, 404));
    await useFeaturesStore.getState().loadPartnerPreviews();

    const state = useFeaturesStore.getState();
    expect(state.partnerPreviews).toEqual([]);
    expect(state.partnerPreviewsSettled).toBe(true);
    expect(state.previewFeatures).toEqual(['c2c_backup']);
  });

  it.each([
    ['a 401', () => res({ error: 'Unauthorized' }, 401)],
    ['a 500', () => res({ error: 'boom' }, 500)],
    ['a malformed body', () => res({ partnerPreviews: 'asset_circuits' })],
    ['a non-object body', () => res(null)],
    ['a body that fails to parse', () => ({ ok: true, status: 200, json: vi.fn().mockRejectedValue(new SyntaxError('bad json')) }) as unknown as Response],
    ['a thrown error', () => { throw new Error('network'); }],
  ] as const)(
    'a 401, a 500 or a malformed body settles with no partner previews and is not retried in a loop (%s)',
    async (_label, answer) => {
      signIn(userA);
      fetchMock.mockImplementation(async () => answer());
      await useFeaturesStore.getState().loadPartnerPreviews();
      await useFeaturesStore.getState().loadPartnerPreviews();
      await useFeaturesStore.getState().loadPartnerPreviews();

      const state = useFeaturesStore.getState();
      expect(state.partnerPreviews).toEqual([]);
      expect(state.partnerPreviewsSettled).toBe(true);
      expect(previewCalls()).toHaveLength(1);
    },
  );

  it('concurrent loads in one identity share one request', async () => {
    signIn(userA);
    const answer = deferred<Response>();
    fetchMock.mockImplementationOnce(() => answer.promise);
    const first = useFeaturesStore.getState().loadPartnerPreviews();
    const second = useFeaturesStore.getState().loadPartnerPreviews();
    answer.resolve(res({ partnerPreviews: [] }));
    await Promise.all([first, second]);
    expect(previewCalls()).toHaveLength(1);
  });

  it('never requests /config/preview-features while signed out', async () => {
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    await useFeaturesStore.getState().loadPartnerPreviews();
    expect(previewCalls()).toHaveLength(0);
    expect(useFeaturesStore.getState().partnerPreviewsSettled).toBe(false);
  });

  it("sign out then sign in as another partner in the same document drops the first partner's previews before the second read answers", async () => {
    await loadServerList(['c2c_backup']);
    // The signed-in shell is mounted for the whole document, as DashboardLayout's AuthOverlay is:
    // it starts each identity's read, and the page-level loads below join that same request.
    renderHook(() => usePartnerPreviewsForSession(true));

    // Partner A is signed in and its previews are on.
    fetchMock.mockImplementationOnce(async () =>
      res({ partnerPreviews: [{ key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' }] }),
    );
    act(() => signIn(userA));
    expect(previewCalls()).toHaveLength(1);
    await act(() => useFeaturesStore.getState().loadPartnerPreviews());
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['c2c_backup', 'asset_circuits']);
    expect(hintCookie()).toBe('asset_circuits');

    // A second read for A is still in flight when A signs out.
    const lateA = deferred<Response>();
    fetchMock.mockImplementationOnce(() => lateA.promise);
    act(() => resetPartnerPreviewsCache());
    expect(previewCalls()).toHaveLength(2);
    const pendingA = useFeaturesStore.getState().loadPartnerPreviews();

    act(() => useAuthStore.getState().logout());
    expect(useFeaturesStore.getState().partnerPreviews).toEqual([]);
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['c2c_backup']);
    expect(hintCookie()).toBeUndefined();
    // Signed out: the shell starts no read.
    expect(previewCalls()).toHaveLength(2);

    // B signs in on the same document; B's read has not answered yet.
    const answerB = deferred<Response>();
    fetchMock.mockImplementationOnce(() => answerB.promise);
    act(() => signIn(userB));
    expect(previewCalls()).toHaveLength(3);
    const pendingB = useFeaturesStore.getState().loadPartnerPreviews();
    expect(previewCalls()).toHaveLength(3);

    let state = useFeaturesStore.getState();
    expect(state.partnerPreviews).toEqual([]);
    expect(state.partnerPreviewsSettled).toBe(false);
    expect(state.previewFeatures).toEqual(['c2c_backup']);
    expect(hintCookie()).toBeUndefined();

    // A's late answer lands while B is signed in: it is dropped.
    await act(async () => {
      lateA.resolve(res({ partnerPreviews: [{ key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' }] }));
      await pendingA;
    });
    state = useFeaturesStore.getState();
    expect(state.partnerPreviews).toEqual([]);
    expect(state.partnerPreviewsSettled).toBe(false);
    expect(state.previewFeatures).toEqual(['c2c_backup']);
    expect(hintCookie()).toBeUndefined();

    // B's own answer is what shows.
    await act(async () => {
      answerB.resolve(res({ partnerPreviews: [{ key: 'device_compare', enabledAt: '2026-12-03T10:00:00.000Z' }] }));
      await pendingB;
    });
    state = useFeaturesStore.getState();
    expect(state.partnerPreviews).toEqual([{ key: 'device_compare', enabledAt: '2026-12-03T10:00:00.000Z' }]);
    expect(state.previewFeatures).toEqual(['c2c_backup', 'device_compare']);
    expect(hintCookie()).toBe('device_compare');
    expect(previewCalls()).toHaveLength(3);
  });

  it('a sign-in as another user without a sign-out also drops the first partner\'s previews', async () => {
    signIn(userA);
    fetchMock.mockImplementationOnce(async () =>
      res({ partnerPreviews: [{ key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' }] }),
    );
    await useFeaturesStore.getState().loadPartnerPreviews();
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['asset_circuits']);

    signIn(userB);
    expect(useFeaturesStore.getState().partnerPreviews).toEqual([]);
    expect(useFeaturesStore.getState().previewFeatures).toEqual([]);
    expect(useFeaturesStore.getState().partnerPreviewsSettled).toBe(false);
  });

  it('setUser with a different user id drops the previews; the same user keeps them', async () => {
    signIn(userA);
    fetchMock.mockImplementationOnce(async () =>
      res({ partnerPreviews: [{ key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' }] }),
    );
    await useFeaturesStore.getState().loadPartnerPreviews();

    useAuthStore.getState().setUser({ ...(userA as object), name: 'A renamed' } as never);
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['asset_circuits']);

    useAuthStore.getState().setUser(userB);
    expect(useFeaturesStore.getState().previewFeatures).toEqual([]);
    expect(useFeaturesStore.getState().partnerPreviewsSettled).toBe(false);
  });

  it('a response that arrives after a reset is dropped', async () => {
    signIn(userA);
    const answer = deferred<Response>();
    fetchMock.mockImplementationOnce(() => answer.promise);
    const pending = useFeaturesStore.getState().loadPartnerPreviews();
    const generation = partnerPreviewsCache.generation;

    resetPartnerPreviewsCache();
    expect(partnerPreviewsCache.generation).toBe(generation + 1);

    answer.resolve(res({ partnerPreviews: [{ key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' }] }));
    await pending;
    expect(useFeaturesStore.getState().partnerPreviews).toEqual([]);
    expect(useFeaturesStore.getState().partnerPreviewsSettled).toBe(false);

    // The new generation reads again.
    fetchMock.mockImplementationOnce(async () =>
      res({ partnerPreviews: [{ key: 'device_compare', enabledAt: '2026-12-03T10:00:00.000Z' }] }),
    );
    await useFeaturesStore.getState().loadPartnerPreviews();
    expect(useFeaturesStore.getState().partnerPreviews).toEqual([
      { key: 'device_compare', enabledAt: '2026-12-03T10:00:00.000Z' },
    ]);
    expect(previewCalls()).toHaveLength(2);
  });

  describe('the preview hint cookie', () => {
    it('the store writes the hint with only partner-granted keys after partner previews load', async () => {
      // device_compare (partner-previewable) and c2c_backup are on for the whole server: the web
      // server reads those from its own environment, so neither is written to the hint.
      await loadServerList(['c2c_backup', 'device_compare']);
      signIn(userA);
      expect(hintCookie()).toBeUndefined();
      fetchMock.mockImplementationOnce(async () =>
        res({ partnerPreviews: [{ key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' }] }),
      );
      await useFeaturesStore.getState().loadPartnerPreviews();
      expect(useFeaturesStore.getState().previewFeatures).toEqual(['c2c_backup', 'device_compare', 'asset_circuits']);
      expect(hintCookie()).toBe('asset_circuits');
    });

    it('a read with no grants, or one that fails, clears a hint left from before', async () => {
      writePreviewHintCookie(['device_compare']);
      signIn(userA);
      fetchMock.mockImplementationOnce(async () => res({ partnerPreviews: [] }));
      await useFeaturesStore.getState().loadPartnerPreviews();
      expect(hintCookie()).toBeUndefined();

      writePreviewHintCookie(['device_compare']);
      resetPartnerPreviewsCache();
      fetchMock.mockImplementationOnce(async () => res({ error: 'boom' }, 500));
      await useFeaturesStore.getState().loadPartnerPreviews();
      expect(hintCookie()).toBeUndefined();
    });

    it.each([
      ['sign-out', () => useAuthStore.getState().logout()],
      ['sign-in as another user', () => signIn(userB)],
      ['a user change', () => useAuthStore.getState().setUser(userB)],
      ['a reset', () => resetPartnerPreviewsCache()],
    ] as const)('a reset clears the hint cookie (%s)', async (_label, change) => {
      signIn(userA);
      fetchMock.mockImplementationOnce(async () =>
        res({ partnerPreviews: [{ key: 'device_compare', enabledAt: '2026-12-02T10:00:00.000Z' }] }),
      );
      await useFeaturesStore.getState().loadPartnerPreviews();
      expect(hintCookie()).toBe('device_compare');

      change();
      expect(hintCookie()).toBeUndefined();
    });

    it('a read that answers after a reset writes nothing', async () => {
      signIn(userA);
      const answer = deferred<Response>();
      fetchMock.mockImplementationOnce(() => answer.promise);
      const pending = useFeaturesStore.getState().loadPartnerPreviews();
      signIn(userB);
      answer.resolve(res({ partnerPreviews: [{ key: 'device_compare', enabledAt: '2026-12-02T10:00:00.000Z' }] }));
      await pending;
      expect(hintCookie()).toBeUndefined();
    });
  });

  describe('the signed-in shell read (usePartnerPreviewsForSession)', () => {
    const grantCompare = () =>
      res({ partnerPreviews: [{ key: 'device_compare', enabledAt: '2026-12-02T10:00:00.000Z' }] });

    it('writes the hint on a first page that asks for no partner-previewable key', async () => {
      fetchMock.mockImplementationOnce(async () => grantCompare());
      signIn(userA);
      // The dashboard: no page component asks for device_compare, only the shell is mounted.
      renderHook(() => usePartnerPreviewsForSession(true));
      await act(async () => {});
      expect(previewCalls()).toHaveLength(1);
      expect(useFeaturesStore.getState().partnerPreviewsSettled).toBe(true);
      expect(hintCookie()).toBe('device_compare');
    });

    it('never reads while signed out', async () => {
      renderHook(() => usePartnerPreviewsForSession(true));
      await act(async () => {});
      expect(previewCalls()).toHaveLength(0);
      expect(hintCookie()).toBeUndefined();
    });

    it('waits until the session is ready (access token in hand), then reads once', async () => {
      fetchMock.mockImplementationOnce(async () => grantCompare());
      signIn(userA);
      const shell = renderHook(({ ready }) => usePartnerPreviewsForSession(ready), { initialProps: { ready: false } });
      await act(async () => {});
      expect(previewCalls()).toHaveLength(0);

      shell.rerender({ ready: true });
      await act(async () => {});
      expect(previewCalls()).toHaveLength(1);
      shell.rerender({ ready: true });
      await act(async () => {});
      expect(previewCalls()).toHaveLength(1);
    });

    it('makes no extra request when the store already holds the answer for this identity', async () => {
      fetchMock.mockImplementationOnce(async () => grantCompare());
      signIn(userA);
      await useFeaturesStore.getState().loadPartnerPreviews();
      expect(previewCalls()).toHaveLength(1);

      const shell = renderHook(() => usePartnerPreviewsForSession(true));
      await act(async () => {});
      shell.unmount();
      // A page navigation remounts the shell in the same document.
      renderHook(() => usePartnerPreviewsForSession(true));
      await act(async () => {});
      expect(previewCalls()).toHaveLength(1);
    });

    it.each([
      ['a 404 from an older API', () => res({ error: 'Not found' }, 404)],
      ['a 401', () => res({ error: 'Unauthorized' }, 401)],
      ['a 500', () => res({ error: 'boom' }, 500)],
      ['a malformed body', () => res({ partnerPreviews: 'device_compare' })],
    ] as const)('%s settles with no previews, clears the hint and is not retried', async (_label, answer) => {
      fetchMock.mockImplementation(async () => answer());
      signIn(userA);
      // A hint left from before (sign-in already cleared one; this is written after it).
      writePreviewHintCookie(['device_compare']);
      const shell = renderHook(() => usePartnerPreviewsForSession(true));
      await act(async () => {});
      shell.rerender();
      await act(async () => {});
      shell.unmount();
      renderHook(() => usePartnerPreviewsForSession(true));
      await act(async () => {});

      expect(previewCalls()).toHaveLength(1);
      expect(useFeaturesStore.getState().partnerPreviews).toEqual([]);
      expect(useFeaturesStore.getState().partnerPreviewsSettled).toBe(true);
      expect(hintCookie()).toBeUndefined();
    });
  });

  describe('waitForPartnerPreviews (the sign-in redirect)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('resolves once the read settles, with the hint already written', async () => {
      signIn(userA);
      const answer = deferred<Response>();
      fetchMock.mockImplementationOnce(() => answer.promise);
      let done = false;
      const waiting = waitForPartnerPreviews().then(() => { done = true; });
      await Promise.resolve();
      expect(previewCalls()).toHaveLength(1);
      expect(done).toBe(false);

      answer.resolve(res({ partnerPreviews: [{ key: 'device_compare', enabledAt: '2026-12-02T10:00:00.000Z' }] }));
      await waiting;
      expect(hintCookie()).toBe('device_compare');
    });

    it('gives up after the limit when the read hangs, and the read still lands afterwards', async () => {
      vi.useFakeTimers();
      expect(PARTNER_PREVIEWS_SIGN_IN_WAIT_MS).toBe(1500);
      signIn(userA);
      const answer = deferred<Response>();
      fetchMock.mockImplementationOnce(() => answer.promise);
      let done = false;
      const waiting = waitForPartnerPreviews().then(() => { done = true; });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await vi.advanceTimersByTimeAsync(PARTNER_PREVIEWS_SIGN_IN_WAIT_MS - 1);
      expect(done).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(done).toBe(true);
      expect(hintCookie()).toBeUndefined();
      // A timed-out wait says so: otherwise "404 once after sign-in" looks the same as "not granted".
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]![0])).toMatch(/still pending after 1500ms/);
      warnSpy.mockRestore();

      answer.resolve(res({ partnerPreviews: [{ key: 'device_compare', enabledAt: '2026-12-02T10:00:00.000Z' }] }));
      await useFeaturesStore.getState().loadPartnerPreviews();
      expect(hintCookie()).toBe('device_compare');
      expect(previewCalls()).toHaveLength(1);
    });

    it('resolves on a failed read, with the hint cleared', async () => {
      signIn(userA);
      writePreviewHintCookie(['device_compare']);
      fetchMock.mockImplementationOnce(async () => { throw new Error('network'); });
      await expect(waitForPartnerPreviews()).resolves.toBeUndefined();
      expect(hintCookie()).toBeUndefined();
    });

    it('resolves, without waiting out the limit, even if the read itself rejects', async () => {
      vi.useFakeTimers();
      const original = useFeaturesStore.getState().loadPartnerPreviews;
      useFeaturesStore.setState({ loadPartnerPreviews: () => Promise.reject(new Error('boom')) });
      try {
        let done = false;
        const waiting = waitForPartnerPreviews().then(() => { done = true; });
        await vi.advanceTimersByTimeAsync(0);
        expect(done).toBe(true);
        await waiting;
        expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/before redirect/), 'boom');
      } finally {
        useFeaturesStore.setState({ loadPartnerPreviews: original });
      }
    });

    it('resolves at once with no request while signed out', async () => {
      await expect(waitForPartnerPreviews()).resolves.toBeUndefined();
      expect(previewCalls()).toHaveLength(0);
    });
  });
});
