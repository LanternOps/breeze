import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensurePreferencesRead, useAuthStore, type User } from './auth';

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
    expect(persisted().preferencesUnread).toBe(true);
    vi.stubGlobal('fetch', answer({ id: 'u1', preferences: { lists: {} } }));
    await expect(ensurePreferencesRead()).resolves.toBe(true);
    expect(useAuthStore.getState()).toMatchObject({ preferencesUnread: false, user: { preferences: { lists: {} } } });
    expect(persisted().preferencesUnread).toBe(false);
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
});
