import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyAppearancePreferences, applyResolvedLocalePreferences, readResolvedLocalePreference, readThemePreference } from '../lib/appearance';
import { ensurePreferencesRead, fetchAndApplyPreferences, useAuthStore, type User } from './auth';

// A list stores nothing until it is known what the person saved. The sign-in
// answer carries no preferences, and the read after it can be cut off by the
// page it opens, so the store says whether they were read.

const person = (preferences?: unknown) => ({ id: 'u1', email: 'u@example.test', name: 'U', mfaEnabled: false, ...(preferences === undefined ? {} : { preferences }) }) as unknown as User;
const tokens = { accessToken: 'x', expiresInSeconds: 3600 };
const persisted = () => JSON.parse(localStorage.getItem('breeze-auth')!).state;
const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  localStorage.clear();
  useAuthStore.setState({ user: null, tokens: null, isAuthenticated: false, preferencesUnread: false });
});
afterEach(() => vi.unstubAllGlobals());

describe('preferencesUnread', () => {
  it('is set by a sign-in without preferences, survives a page load, and ends with the account answer', async () => {
    useAuthStore.getState().login(person(), tokens);
    expect(persisted().preferencesRead).toBe(false);
    vi.stubGlobal('fetch', answer({ id: 'u1', preferences: { lists: {} } }));
    await expect(ensurePreferencesRead()).resolves.toBe(true);
    expect(useAuthStore.getState()).toMatchObject({ preferencesUnread: false, user: { preferences: { lists: {} } } });
    expect(persisted().preferencesRead).toBe(true);
  });

  it('a sign-in that brings them, also none, is read already', async () => {
    const fetched = answer({});
    vi.stubGlobal('fetch', fetched);
    for (const preferences of [{ lists: {} }, null]) {
      useAuthStore.getState().login(person(preferences), tokens);
      await expect(ensurePreferencesRead()).resolves.toBe(true);
    }
    expect(fetched).not.toHaveBeenCalled();
  });

  it('stays set when the account cannot be read, or answers for someone else', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const fetched of [answer({ error: 'x' }, 404), answer({ id: 'u2', preferences: {} })]) {
      useAuthStore.getState().login(person(), tokens);
      vi.stubGlobal('fetch', fetched);
      await expect(ensurePreferencesRead()).resolves.toBe(false);
      expect(useAuthStore.getState().preferencesUnread).toBe(true);
    }
  });

  it('two that ask at once share one read', async () => {
    useAuthStore.getState().login(person(), tokens);
    const fetched = answer({ id: 'u1', preferences: null });
    vi.stubGlobal('fetch', fetched);
    await expect(Promise.all([ensurePreferencesRead(), ensurePreferencesRead()])).resolves.toEqual([true, true]);
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  // Preferences there can be those of one list alone, put there by a save after a read that failed.
  it.each([[undefined], [{ lists: {} }]])('a session stored before this was kept, with preferences %o, is unread', async (preferences) => {
    localStorage.setItem('breeze-auth', JSON.stringify({ state: { user: person(preferences), isAuthenticated: true }, version: 2 }));
    await useAuthStore.persist.rehydrate();
    expect(useAuthStore.getState()).toMatchObject({ preferencesUnread: true, isAuthenticated: true, user: { id: 'u1' } });
  });

  it('a second read does not wait for one that hangs', async () => {
    vi.useFakeTimers();
    try {
      useAuthStore.getState().login(person(), tokens);
      const fetched = vi.fn((): Promise<Response> => new Promise(() => {}));
      vi.stubGlobal('fetch', fetched);
      void ensurePreferencesRead();
      await vi.advanceTimersByTimeAsync(1000);
      void ensurePreferencesRead();
      expect(fetched).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000);
      fetched.mockImplementation(answer({ id: 'u1', preferences: null }));
      await expect(ensurePreferencesRead()).resolves.toBe(true);
      expect(fetched).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('an older read that answers after a newer one changes nothing', async () => {
  const reads: Array<(r: Response) => void> = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { reads.push(resolve); })));
  useAuthStore.getState().login(person(), tokens);
  const both = [fetchAndApplyPreferences(), fetchAndApplyPreferences()];
  const reply = (theme: string) => new Response(JSON.stringify({ id: 'u1', preferences: { theme } }));
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  reads[1]!(reply('dark'));
  await both[1];
  reads[0]!(reply('light'));
  await both[0];
  expect(useAuthStore.getState().user?.preferences).toEqual({ theme: 'dark' });
});

describe('what the account answers about preferences', () => {
  const before = { theme: 'dark', locale: 'de-DE', lists: { fruit: { pageSize: 25 } } };
  const read = async (body: object) => {
    useAuthStore.setState({ user: person(before), tokens, isAuthenticated: true, preferencesUnread: true });
    vi.stubGlobal('fetch', answer({ id: 'u1', ...body }));
    await fetchAndApplyPreferences();
    return useAuthStore.getState();
  };

  it('none: the stored ones go, and the screen keeps its theme and language', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    applyAppearancePreferences({ theme: 'dark', density: 'compact' });
    applyResolvedLocalePreferences(undefined, 'de-DE');
    const screenNow = () => [readThemePreference(), readResolvedLocalePreference(), document.documentElement.className];
    const shown = screenNow();
    expect(shown.slice(0, 2)).toEqual(['dark', 'de-DE']);
    const state = await read({ preferences: null, partnerDefaultLocale: 'de-DE' });
    expect(state.user?.preferences ?? null).toBeNull();
    expect(state.preferencesUnread).toBe(false);
    expect(persisted().user.preferences ?? null).toBeNull();
    expect(screenNow()).toEqual(shown);
  });

  it('nothing: the stored ones stay, and are not known to be the account\'s', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const state = await read({});
    expect(state.user?.preferences).toEqual(before);
    expect(state.preferencesUnread).toBe(true);
  });
});

// The store is created while the module loads: what fails then cannot use `useAuthStore`.
describe('a page load', () => {
  const entry = (state: object, version = 2) => JSON.stringify({ state, version });
  const old = entry({ user: person({ lists: {} }), isAuthenticated: true });
  /** The module as a page load runs it. */
  const open = async () => {
    vi.resetModules();
    return (await import('./auth')).useAuthStore.getState();
  };
  const refuse = () => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
  afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); });

  it('reads an entry stored before this without writing it again', async () => {
    localStorage.setItem('breeze-auth', old);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    expect(await open()).toMatchObject({ isLoading: false, isAuthenticated: true, preferencesUnread: true, user: { id: 'u1' } });
    expect(write.mock.calls.filter(([name]) => name === 'breeze-auth')).toEqual([]);
    expect(localStorage.getItem('breeze-auth')).toBe(old);
  });

  it('knows from the entry that the account was read', async () => {
    localStorage.setItem('breeze-auth', entry({ user: person({ lists: {} }), isAuthenticated: true, preferencesRead: true }));
    const state = await open();
    expect(state).toMatchObject({ isLoading: false, preferencesUnread: false });
    expect(state).not.toHaveProperty('preferencesRead');
  });

  it.each([
    ['version 2', old, true],
    ['version 1, which is rewritten', entry({ user: person(), tokens }, 1), true],
    ['no entry', null, false],
    ['an entry that cannot be read', '{nope', false],
  ])('leaves the loading state when the storage refuses every write: %s', async (_name, stored, isAuthenticated) => {
    if (stored !== null) localStorage.setItem('breeze-auth', stored);
    refuse();
    expect(await open()).toMatchObject({ isLoading: false, isAuthenticated });
  });

  it('a session is renewed and ended when the storage refuses every write', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem('breeze-auth', old);
    refuse();
    const state = await open();
    const { useAuthStore: store } = await import('./auth');
    expect(() => state.setTokens(tokens)).not.toThrow();
    expect(store.getState().tokens).toEqual(tokens);
    expect(() => state.logout()).not.toThrow();
    expect(store.getState().user).toBeNull();
    // The next page load must not open the session that ended.
    expect(localStorage.getItem('breeze-auth')).toBeNull();
  });

  it('a refused renewal keeps the entry of the same person', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem('breeze-auth', old);
    refuse();
    (await open()).setTokens(tokens);
    expect(localStorage.getItem('breeze-auth')).toBe(old);
  });

  describe('a refused write when another tab signed someone else in since', () => {
    const theirs = entry({ user: { ...person(), id: 'u2' }, isAuthenticated: true });
    const mine = { ...person(), id: 'u3' };
    /** This tab opened with u1; then the other tab stored u2, and the storage is full. */
    const openThenTheirs = async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      localStorage.setItem('breeze-auth', old);
      const state = await open();
      localStorage.setItem('breeze-auth', theirs);
      refuse();
      return state;
    };

    it.each([
      ['a renewal', (state: Awaited<ReturnType<typeof open>>) => state.setTokens(tokens)],
      ['a sign-out', (state: Awaited<ReturnType<typeof open>>) => state.logout()],
      ['a sign-in', (state: Awaited<ReturnType<typeof open>>) => state.login(mine, tokens)],
    ])('%s keeps their entry', async (_name, act) => {
      act(await openThenTheirs());
      expect(localStorage.getItem('breeze-auth')).toBe(theirs);
    });

    it('also when they are the one this tab replaced before', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      localStorage.setItem('breeze-auth', old);
      const state = await open();
      const full = refuse();
      state.login(mine, tokens);
      expect(localStorage.getItem('breeze-auth')).toBeNull(); // u1, replaced here
      full.mockRestore();
      localStorage.setItem('breeze-auth', old); // u1 signs in again in the other tab
      refuse();
      state.setTokens(tokens);
      expect(localStorage.getItem('breeze-auth')).toBe(old);
    });
  });
});
