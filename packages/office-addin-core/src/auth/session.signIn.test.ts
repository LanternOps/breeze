/** What the session store remembers over a failed try, and what it forgets at sign-out. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetSessionForTests,
  getSessionToken,
  getStoredSession,
  isSignedOut,
  reExchange,
  signIn,
  signOut,
} from './session';
import type { EntraTokenDeps } from './entraToken';

const KEY = 'breeze-office-addin-session-v2';
const TECH = { id: 't-1', email: 'tech@example.com', name: 'Tech' };
const techBody = {
  persona: 'tech',
  accessToken: 'tech-token-2',
  expiresInSeconds: 3600,
  user: TECH,
  partner: { id: 'p-1' },
};
const clientBody = {
  accessToken: 'client-token',
  expiresInSeconds: 3600,
  user: { id: 'u-1', email: 'anna@example.com', name: 'Anna' },
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const entra = (): EntraTokenDeps => ({
  getSsoToken: vi.fn(async () => 'sso'),
  getMsalToken: vi.fn(async () => 'msal'),
});
const noSso = (): EntraTokenDeps => ({
  ...entra(),
  getSsoToken: vi.fn(async () => Promise.reject(new Error('13001'))),
});

/** The server can be reached, so a failed Microsoft sign-in is a real one. */
const reachable = (async () => json(200, {})) as typeof fetch;

function seedTech(expiresAt = Date.now() - 1): void {
  sessionStorage.setItem(
    KEY,
    JSON.stringify({ v: 2, persona: 'tech', sessionToken: 'tech-token', expiresAt, user: TECH, partner: { id: 'p-1' } }),
  );
}

beforeEach(() => {
  __resetSessionForTests();
  sessionStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe('a technician stays a technician', () => {
  it('after a failed silent try, also over a reload of the pane', async () => {
    seedTech();
    await expect(reExchange({ entra: noSso(), fetchImpl: reachable })).rejects.toThrow('13001');
    expect(getStoredSession()).toBeNull();
    // The dead token itself is gone; who it was is not.
    expect(sessionStorage.getItem(KEY)).not.toContain('tech-token');
    __resetSessionForTests(); // the pane reloads
    const fetchImpl = vi.fn(async (_url: string) => json(200, techBody));
    await reExchange({ entra: entra(), fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(fetchImpl.mock.calls[0]![0]).toContain('/office-addin/auth/exchange');
  });

  it('where the web view has no storage', async () => {
    const blocked = () => {
      throw new Error('storage is not available');
    };
    vi.stubGlobal('sessionStorage', { getItem: blocked, setItem: blocked, removeItem: blocked });
    const fetchImpl = vi.fn(async (_url: string) => json(200, { ...techBody, expiresInSeconds: 0 }));
    const deps = { entra: entra(), fetchImpl: fetchImpl as unknown as typeof fetch };
    await signIn({ interactive: true, exchangePath: '/office-addin/auth/exchange' }, deps);
    expect(getSessionToken()).toBeNull(); // ran out at once
    await reExchange(deps);
    expect(fetchImpl.mock.calls[1]![0]).toContain('/office-addin/auth/exchange');
  });
});

describe('one try', () => {
  it('a failed try is not repeated until somebody signs in', async () => {
    seedTech();
    const deps = noSso();
    await expect(reExchange({ entra: deps, fetchImpl: reachable })).rejects.toThrow('13001');
    await expect(reExchange({ entra: deps, fetchImpl: reachable })).rejects.toThrow('13001');
    // Twice within the one try: the second time it is certain that the connection was there.
    expect(deps.getSsoToken).toHaveBeenCalledTimes(2);
  });
});

describe('sign-out', () => {
  it('forgets the session, who it was, and stays signed out over a reload', async () => {
    seedTech(Date.now() + 60_000);
    expect(isSignedOut()).toBe(false);
    signOut();
    expect(getSessionToken()).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    const deps = entra();
    await expect(reExchange({ entra: deps })).rejects.toThrow();
    expect(deps.getSsoToken).not.toHaveBeenCalled();
    __resetSessionForTests();
    expect(isSignedOut()).toBe(true);
    await signIn({ interactive: true }, { entra: entra(), fetchImpl: (async () => json(200, clientBody)) as typeof fetch });
    expect(isSignedOut()).toBe(false);
  });

  it('a silent try that answers after the sign-out signs nobody in', async () => {
    seedTech();
    let answer!: (r: Response) => void;
    const fetchImpl = vi.fn(() => new Promise<Response>((r) => (answer = r)));
    const pending = reExchange({ entra: entra(), fetchImpl: fetchImpl as unknown as typeof fetch }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    signOut();
    answer(json(200, techBody));
    expect(await pending).toBeInstanceOf(Error);
    expect(getSessionToken()).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('a slow older sign-in does not overwrite a newer one', async () => {
    let answer!: (r: Response) => void;
    const slow = vi.fn(() => new Promise<Response>((r) => (answer = r)));
    const older = signIn({ interactive: false }, { entra: entra(), fetchImpl: slow as unknown as typeof fetch });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    await signIn(
      { interactive: true, exchangePath: '/office-addin/auth/exchange' },
      { entra: entra(), fetchImpl: (async () => json(200, techBody)) as typeof fetch },
    );
    answer(json(200, clientBody));
    expect((await older).persona).toBe('tech');
    expect(getSessionToken()).toBe('tech-token-2');
  });
});

describe('another account', () => {
  it('asks for the choice and does not take the Office account', async () => {
    const deps: EntraTokenDeps = { ...entra(), chooseAccountToken: vi.fn(async () => 'chosen') };
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => json(200, clientBody));
    await signIn({ interactive: true, chooseAccount: true }, { entra: deps, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(deps.getSsoToken).not.toHaveBeenCalled();
    expect(JSON.parse(fetchImpl.mock.calls[0]![1].body as string)).toEqual({ accessToken: 'chosen' });
  });
});

describe('a connection that died without a word', () => {
  it('the exchange ends after 30 seconds, so that the sign-in screen can be used again', async () => {
    vi.useFakeTimers();
    try {
      const hangs = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
      );
      const outcome = vi.fn();
      signIn({ interactive: true }, { entra: entra(), fetchImpl: hangs as unknown as typeof fetch }).catch(outcome);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(outcome).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(outcome).toHaveBeenCalledTimes(1);
      expect(getSessionToken()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
