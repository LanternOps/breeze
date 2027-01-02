import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  hasRefreshCookie,
  persistStorageState,
  renewSession,
  REFRESH_COOKIE_NAME,
  snapshotAfterMountRefresh,
  submitSignIn,
  trackRefreshes,
  workerStoragePath,
} from './auth-state';

describe('workerStoragePath', () => {
  it('gives every parallel worker its own storageState file under .auth/', () => {
    const a = workerStoragePath(0);
    const b = workerStoragePath(3);
    expect(path.basename(path.dirname(a))).toBe('.auth');
    expect(path.basename(a)).toBe('worker-0.json');
    expect(path.basename(b)).toBe('worker-3.json');
    expect(a).not.toBe(b);
  });
});

describe('hasRefreshCookie', () => {
  it('is true only when the API refresh cookie is present and non-empty', () => {
    expect(hasRefreshCookie({ cookies: [{ name: REFRESH_COOKIE_NAME, value: 'jwt' }] })).toBe(true);
    expect(hasRefreshCookie({ cookies: [{ name: REFRESH_COOKIE_NAME, value: '' }] })).toBe(false);
    expect(hasRefreshCookie({ cookies: [{ name: 'other', value: 'x' }] })).toBe(false);
    expect(hasRefreshCookie({ cookies: [] })).toBe(false);
    expect(hasRefreshCookie({})).toBe(false);
  });
});

describe('renewSession', () => {
  const context = (status: number, cookies = [{ name: 'breeze_csrf_token', value: 'a%3Db' }]) => {
    const post = vi.fn(async (_url: string, _options: { headers: Record<string, string> }) => ({ status: () => status }));
    return { ctx: { cookies: async () => cookies, request: { post } } as never, post };
  };

  it('renews with the CSRF value of the saved session, from the address of the app', async () => {
    const { ctx, post } = context(200);
    await expect(renewSession(ctx, 'http://x.test:18080')).resolves.toBe(true);
    expect(post).toHaveBeenCalledWith('http://x.test:18080/api/v1/auth/refresh', {
      headers: { origin: 'http://x.test:18080', 'x-breeze-csrf': 'a=b' },
    });
  });

  it('reports a cookie the API refuses, and only that', async () => {
    for (const status of [401, 403, 409]) {
      await expect(renewSession(context(status).ctx, 'http://x.test')).resolves.toBe(false);
    }
    await expect(renewSession(context(503).ctx, 'http://x.test')).resolves.toBe(true);
    const unreachable = { cookies: async () => [], request: { post: async () => { throw new Error('getaddrinfo ENOTFOUND'); } } };
    await expect(renewSession(unreachable as never, 'http://app.localhost')).resolves.toBe(true);
  });
});

describe('snapshotAfterMountRefresh (#9252)', () => {
  type Handler = (arg: any) => void;
  function fakePage() {
    const handlers = new Map<string, Handler[]>();
    return {
      on(event: string, h: Handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), h]);
      },
      emit(event: string, arg: unknown) {
        for (const h of handlers.get(event) ?? []) h(arg);
      },
      waitForTimeout: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    };
  }
  const refreshReq = () => ({
    method: () => 'POST',
    url: () => 'http://x.test/api/v1/auth/refresh',
    failure: () => null,
  });

  it('waits for a refresh that has not started yet, and snapshots the rotated cookie', async () => {
    const page = fakePage();
    const tracker = trackRefreshes(page);
    let jti = 'pre-rotation';
    const ctx = { storageState: async () => ({ jti }) };
    const req = refreshReq();
    // The mount heartbeat starts late (after the old 2x150 ms idle polls would have passed).
    setTimeout(() => page.emit('request', req), 60);
    setTimeout(() => {
      jti = 'post-rotation';
      page.emit('requestfinished', req);
    }, 100);
    const snap = await snapshotAfterMountRefresh(ctx, page, tracker, { pollMs: 10, deadlineMs: 2000 });
    expect(snap.jti).toBe('post-rotation');
  });

  it('re-snapshots when a refresh starts while storageState() runs', async () => {
    const page = fakePage();
    const tracker = trackRefreshes(page);
    const first = refreshReq();
    page.emit('request', first);
    page.emit('requestfinished', first);
    let calls = 0;
    const ctx = {
      storageState: async () => {
        calls++;
        if (calls === 1) {
          const late = refreshReq();
          page.emit('request', late);
          setTimeout(() => page.emit('requestfinished', late), 30);
        }
        return { calls };
      },
    };
    const snap = await snapshotAfterMountRefresh(ctx, page, tracker, { pollMs: 10, deadlineMs: 2000 });
    expect(snap.calls).toBe(2);
  });

  it('fails with a clear message (no snapshot) when no refresh ever completes', async () => {
    const page = fakePage();
    const tracker = trackRefreshes(page);
    const ctx = { storageState: vi.fn(async () => ({})) };
    await expect(
      snapshotAfterMountRefresh(ctx, page, tracker, { pollMs: 5, deadlineMs: 50 })
    ).rejects.toThrow(/mount heartbeat never completed/);
    expect(ctx.storageState).not.toHaveBeenCalled();
  });

  it('submitSignIn returns only once the page has left the form and the refresh after it has ended', async () => {
    const steps: string[] = [];
    const page = Object.assign(fakePage(), {
      getByTestId: (id: string) => ({
        click: async () => {
          steps.push(`click ${id}`);
          setTimeout(() => {
            const req = refreshReq();
            page.emit('request', req);
            setTimeout(() => { steps.push('refreshed'); page.emit('requestfinished', req); }, 30);
          }, 30);
        },
      }),
      waitForURL: async () => { steps.push('landed'); },
    });
    await submitSignIn(page, '/');
    expect(steps).toEqual(['click login-submit', 'landed', 'refreshed']);
  });

  it('refuses to snapshot after a failed refresh', async () => {
    const page = fakePage();
    const tracker = trackRefreshes(page);
    const req = refreshReq();
    page.emit('request', req);
    page.emit('response', { request: () => req, status: () => 401 });
    page.emit('requestfinished', req);
    await expect(
      snapshotAfterMountRefresh({ storageState: async () => ({}) }, page, tracker, { pollMs: 5 })
    ).rejects.toThrow(/HTTP 401/);
  });

  it('requestfailed clears in-flight and is reported as a failure', async () => {
    const page = fakePage();
    const tracker = trackRefreshes(page);
    const req = { ...refreshReq(), failure: () => ({ errorText: 'net::ERR_ABORTED' }) };
    page.emit('request', req);
    page.emit('requestfailed', req);
    expect(tracker.inflight).toBe(0);
    await expect(
      snapshotAfterMountRefresh({ storageState: async () => ({}) }, page, tracker, { pollMs: 5 })
    ).rejects.toThrow(/request failed: net::ERR_ABORTED/);
  });

  it('reports a refresh still in flight at the deadline without snapshotting', async () => {
    const page = fakePage();
    const tracker = trackRefreshes(page);
    page.emit('request', refreshReq());
    const ctx = { storageState: vi.fn(async () => ({})) };
    await expect(
      snapshotAfterMountRefresh(ctx, page, tracker, { pollMs: 5, deadlineMs: 50 })
    ).rejects.toThrow(/1 still in flight/);
    expect(ctx.storageState).not.toHaveBeenCalled();
  });

  it('re-snapshots when a refresh starts AND finishes inside storageState()', async () => {
    const page = fakePage();
    const tracker = trackRefreshes(page);
    const first = refreshReq();
    page.emit('request', first);
    page.emit('requestfinished', first);
    let calls = 0;
    const ctx = {
      storageState: async () => {
        calls++;
        if (calls === 1) {
          const late = refreshReq();
          page.emit('request', late);
          page.emit('requestfinished', late);
        }
        return { calls };
      },
    };
    const snap = await snapshotAfterMountRefresh(ctx, page, tracker, { pollMs: 5 });
    expect(snap.calls).toBe(2);
  });

  it('ignores non-refresh requests', () => {
    const page = fakePage();
    const tracker = trackRefreshes(page);
    const get = { method: () => 'GET', url: () => 'http://x.test/api/v1/auth/refresh', failure: () => null };
    const login = { method: () => 'POST', url: () => 'http://x.test/api/v1/auth/login', failure: () => null };
    page.emit('request', get);
    page.emit('request', login);
    page.emit('response', { request: () => login, status: () => 500 });
    expect(tracker.starts).toBe(0);
    expect(tracker.failures).toEqual([]);
  });
});

describe('persistStorageState (#12618)', () => {
  type Handler = (arg: any) => void;
  const refreshReq = () => ({
    method: () => 'POST',
    url: () => 'http://x.test/api/v1/auth/refresh',
    failure: () => null,
  });
  // A context whose page ended on a full load: its refresh is on the wire, the
  // server has rotated, and the new cookie lands only when the response does.
  function fakeContext() {
    const handlers = new Map<string, Handler[]>();
    const routes: Array<(route: { request(): unknown }) => void> = [];
    let refresh = 'pre-rotation';
    const ctx = {
      on(event: string, h: Handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), h]);
      },
      emit(event: string, arg: unknown) {
        for (const h of handlers.get(event) ?? []) h(arg);
      },
      route: vi.fn(async (_url: string, h: (route: { request(): unknown }) => void) => {
        routes.push(h);
      }),
      storageState: async () => ({ cookies: [{ name: REFRESH_COOKIE_NAME, value: refresh }] }),
      rotate() {
        refresh = 'post-rotation';
      },
      issue(req: unknown) {
        ctx.emit('request', req);
        for (const h of routes) h({ request: () => req });
      },
    };
    return ctx;
  }
  const statePath = () => path.join(mkdtempSync(path.join(tmpdir(), 'auth-state-')), 'worker-0.json');
  const saved = (p: string) => JSON.parse(readFileSync(p, 'utf8')).cookies[0].value;

  it('waits for a refresh in flight before saving, so the next test gets the rotated cookie', async () => {
    const ctx = fakeContext();
    const tracker = trackRefreshes(ctx);
    const req = refreshReq();
    ctx.emit('request', req);
    setTimeout(() => {
      ctx.rotate();
      ctx.emit('requestfinished', req);
    }, 50);
    const p = statePath();
    expect(await persistStorageState(ctx as never, p, tracker)).toBe(true);
    expect(saved(p)).toBe('post-rotation');
  });

  it('finds the tracker of the context by itself', async () => {
    const ctx = fakeContext();
    trackRefreshes(ctx);
    ctx.emit('request', refreshReq());
    expect(await persistStorageState(ctx as never, statePath(), undefined, 50)).toBe(false);
  });

  it('holds a refresh that starts after teardown begins instead of waiting on it', async () => {
    const ctx = fakeContext();
    const tracker = trackRefreshes(ctx);
    const p = statePath();
    const saving = persistStorageState(ctx as never, p, tracker);
    ctx.issue(refreshReq());
    expect(await saving).toBe(true);
    expect(ctx.route).toHaveBeenCalledWith('**/auth/refresh', expect.any(Function));
    expect(saved(p)).toBe('pre-rotation');
  });

  it('saves the cookies only: what a test left in the storage of the page does not reach the next one', async () => {
    const p = statePath();
    writeFileSync(p, JSON.stringify({ cookies: [], origins: ['as the login left it'] }));
    const ctx = { ...fakeContext(), storageState: async () => ({ cookies: [{ name: REFRESH_COOKIE_NAME, value: 'new' }], origins: ['another organization in view'] }) };
    expect(await persistStorageState(ctx as never, p)).toBe(true);
    expect(saved(p)).toBe('new');
    expect(JSON.parse(readFileSync(p, 'utf8')).origins).toEqual(['as the login left it']);
  });

  it('does not save when a refresh is still in flight at the deadline', async () => {
    const ctx = fakeContext();
    const tracker = trackRefreshes(ctx);
    ctx.emit('request', refreshReq());
    const p = statePath();
    expect(await persistStorageState(ctx as never, p, tracker, 50)).toBe(false);
  });
});
