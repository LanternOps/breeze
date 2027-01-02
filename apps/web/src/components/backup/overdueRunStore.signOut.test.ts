/**
 * "Run overdue" with the real session store: a sign-out stops it when it is
 * pressed, not when it is answered, and nothing leaves that waited for a token.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { apiLogout, apiPrepareCfTerminalLogout, mintBearerForSignOut, useAuthStore } from '../../stores/auth';
import { __resetOverdueRunsForTests, confirmOverdueRun, pressOverdueRun, useOverdueRuns } from './overdueRunStore';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const signIn = (accessToken: string | null = 't') => useAuthStore.setState({
  user: { id: 'u1' } as never, isAuthenticated: true, tokens: accessToken ? { accessToken, expiresInSeconds: 900 } as never : null,
});
const rows = Array.from({ length: 50 }, (_, n) => ({ id: `d${n}`, name: `PC-${n}`, lastBackup: null, online: true, running: false, canStart: true }));

let sent: string[];
let refresh: () => Promise<Response>;
let answer: () => Response;

beforeEach(async () => {
  vi.useFakeTimers();
  __resetOverdueRunsForTests();
  localStorage.clear();
  sent = [];
  refresh = async () => json({}, 401);
  answer = () => json({ jobCount: 1 }, 201);
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const path = new URL(String(input), 'http://x').pathname;
    if (path.endsWith('/overdue-devices')) {
      return json({ data: rows, pagination: { limit: 500, offset: 0, total: 50 }, counts: { ready: 50, offline: 0, running: 0, blocked: 0 } });
    }
    if (path.includes('/jobs/run/')) { sent.push(path); return answer(); }
    if (path.endsWith('/auth/refresh')) return refresh();
    // The sign-out itself: no answer yet.
    return new Promise<Response>(() => {});
  }));
  signIn();
  await pressOverdueRun('org-1');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('a sign-out', () => {
  it.each([
    ['is pressed', () => apiLogout('user_request')],
    ['through the access proxy is pressed', () => apiPrepareCfTerminalLogout('user_request')],
    ['fetches its token first', () => mintBearerForSignOut()],
  ])('stops the run when it %s', async (_what, signOut) => {
    void confirmOverdueRun('org-1');
    await wait(1_000);
    const before = sent.length;
    expect(before).toBeGreaterThan(0);
    void signOut();
    expect(useOverdueRuns.getState().runs).toEqual({});
    await wait(3_000);
    expect(sent).toHaveLength(before);
  });

  it('lets no start leave a second time after a refused token', async () => {
    let renewed!: (response: Response) => void;
    refresh = () => new Promise((resolve) => { renewed = resolve; });
    answer = () => json({}, 401);
    void confirmOverdueRun('org-1');
    await wait(100);
    expect(sent).toHaveLength(1);
    void apiLogout('user_request', 't');
    renewed(json({ tokens: { accessToken: 'new', expiresInSeconds: 900 } }));
    await wait(1_000);
    expect(sent).toHaveLength(1);
  });

  it('lets no start leave that waited for a token', async () => {
    let renewed!: (response: Response) => void;
    refresh = () => new Promise((resolve) => { renewed = resolve; });
    signIn(null);
    void confirmOverdueRun('org-1');
    await wait(1_000);
    expect(renewed).toBeTypeOf('function');
    void apiLogout('user_request', 't');
    renewed(json({ tokens: { accessToken: 'new', expiresInSeconds: 900 } }));
    await wait(1_000);
    expect(sent).toEqual([]);
  });
});

it('counts a start that the server turned away for its token as not sent when no new one comes', async () => {
  refresh = () => new Promise(() => {});
  answer = () => json({}, 401);
  void confirmOverdueRun('org-1');
  await wait(32_000);
  const { result } = useOverdueRuns.getState().runs['org-1']!;
  expect(result!.overdue).toMatchObject({ started: 0, refused: 0, unknown: [], notSent: 50, ended: 'sessionPending' });
});
