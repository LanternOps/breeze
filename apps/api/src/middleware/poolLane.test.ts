// apps/api/src/middleware/poolLane.test.ts
import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { serve, type ServerType } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { effectivePoolLane, getPoolLaneStore, type PoolLane } from '../db/poolLane';
import { publicAuthPoolLane, withPoolLane } from './poolLane';

/** What runInPoolSlot would charge a top-level acquisition made right now. */
const chargedLane = (): PoolLane => effectivePoolLane(getPoolLaneStore());

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await sleep(10);
  }
}

let server: ServerType | null = null;

async function listen(app: Hono): Promise<string> {
  return new Promise((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => {
      resolve(`http://127.0.0.1:${info.port}`);
    });
  });
}

afterEach(async () => {
  const running = server;
  server = null;
  if (running) await new Promise<void>((resolve) => running.close(() => resolve()));
});

describe('withPoolLane (#8840)', () => {
  it('withPoolLane exposes an interactive store to the handler and settles it when the response closes', async () => {
    const app = new Hono();
    let handlerLane: PoolLane | undefined;
    let detachedLane: PoolLane | undefined;
    let detachedDone = false;
    app.use('*', (c, next) => withPoolLane(c, 'interactive', () => next()));
    app.get('/x', (c) => {
      handlerLane = chargedLane();
      // Fire-and-forget work that outlives the response: it observes the
      // lane flip once the response has closed (polled, not a fixed sleep).
      void waitFor(() => chargedLane() === 'background').then(
        () => { detachedLane = chargedLane(); },
        () => { detachedLane = chargedLane(); },
      ).finally(() => { detachedDone = true; });
      return c.json({ ok: true });
    });
    const base = await listen(app);
    const res = await fetch(`${base}/x`);
    expect(res.status).toBe(200);
    await res.json();
    await waitFor(() => detachedDone);
    expect(handlerLane).toBe('interactive');
    expect(detachedLane).toBe('background');
  });

  it('settles after the handler when there is no Node response (app.request)', async () => {
    const app = new Hono();
    let handlerLane: PoolLane | undefined;
    let afterLane: PoolLane | undefined;
    let captured: ReturnType<typeof getPoolLaneStore>;
    app.use('*', (c, next) => withPoolLane(c, 'interactive', () => next()));
    app.get('/x', (c) => {
      handlerLane = chargedLane();
      captured = getPoolLaneStore();
      return c.text('ok');
    });
    await app.request('/x');
    afterLane = effectivePoolLane(captured);
    expect(handlerLane).toBe('interactive');
    expect(afterLane).toBe('background');
  });

  it('a streamSSE handler keeps the interactive lane until the stream ends', async () => {
    const app = new Hono();
    const seen: Array<[string, PoolLane]> = [];
    let streamFinished = false;
    app.use('*', (c, next) => withPoolLane(c, 'interactive', () => next()));
    app.get('/stream', (c) => streamSSE(c, async (stream) => {
      try {
        await stream.writeSSE({ data: 'first' });
        await sleep(200);
        seen.push(['200ms into the stream', chargedLane()]);
        await stream.writeSSE({ data: 'second' });
        // The client disconnects here; the handler keeps running until the
        // lane flips (polled, so a slow `close` on a loaded host is not a fail).
        await waitFor(() => chargedLane() === 'background').catch(() => {});
        seen.push(['after the client disconnected', chargedLane()]);
      } finally {
        streamFinished = true;
      }
    }));
    const base = await listen(app);
    const controller = new AbortController();
    const res = await fetch(`${base}/stream`, { signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('second')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    controller.abort();
    await reader.cancel().catch(() => {});
    await waitFor(() => streamFinished);
    expect(seen).toEqual([
      ['200ms into the stream', 'interactive'],
      ['after the client disconnected', 'background'],
    ]);
  });

  it('work started after the client disconnected never regains the interactive lane', async () => {
    const app = new Hono();
    let entered = false;
    let lane: PoolLane | undefined;
    let preAuthLane: PoolLane | undefined;
    // Earlier middleware (the partner lookup) is still waiting when the client goes away.
    app.use('*', async (c, next) => {
      const { outgoing } = c.env as unknown as { outgoing: { closed: boolean } };
      entered = true;
      await waitFor(() => outgoing.closed);
      await withPoolLane(c, 'interactive', async () => { preAuthLane = chargedLane(); }, { unauthenticated: true });
      await next();
    });
    app.use('*', (c, next) => withPoolLane(c, 'interactive', () => next()));
    app.get('/x', (c) => {
      lane = chargedLane();
      return c.text('ok');
    });
    const base = await listen(app);
    const controller = new AbortController();
    const request = fetch(`${base}/x`, { signal: controller.signal }).catch(() => undefined);
    await waitFor(() => entered);
    controller.abort();
    await request;
    await waitFor(() => lane !== undefined);
    expect([preAuthLane, lane]).toEqual(['background', 'background']);
  });

  it('an agent store on an already-closed response settles and stays on the agent lane', async () => {
    const c = { env: { outgoing: { once: () => undefined, closed: true } } } as any;
    const seen = await withPoolLane(c, 'agent', async () => [chargedLane(), getPoolLaneStore()!.settled]);
    expect(seen).toEqual(['agent', true]);
  });

  it('publicAuthPoolLane marks /api/v1/auth/login interactive+unauthenticated and leaves /api/v1/agents/x/heartbeat untouched', async () => {
    const app = new Hono();
    const seen: Record<string, ReturnType<typeof getPoolLaneStore>> = {};
    app.use('*', publicAuthPoolLane());
    app.post('/api/v1/auth/login', (c) => {
      seen.login = getPoolLaneStore();
      return c.text('ok');
    });
    app.post('/api/v1/agents/x/heartbeat', (c) => {
      seen.heartbeat = getPoolLaneStore();
      return c.text('ok');
    });
    app.get('/api/v1/authority', (c) => {
      seen.lookalike = getPoolLaneStore();
      return c.text('ok');
    });
    await app.request('/api/v1/auth/login', { method: 'POST' });
    await app.request('/api/v1/agents/x/heartbeat', { method: 'POST' });
    await app.request('/api/v1/authority');
    expect(seen.login).toMatchObject({ lane: 'interactive', unauthenticated: true });
    expect(seen.heartbeat).toBeUndefined();
    expect(seen.lookalike).toBeUndefined();
  });

  it('an authenticated middleware under /api/v1/auth replaces the pre-auth store with a full interactive one', async () => {
    const app = new Hono();
    let store: ReturnType<typeof getPoolLaneStore>;
    app.use('*', publicAuthPoolLane());
    app.use('/api/v1/auth/me', (c, next) => withPoolLane(c, 'interactive', () => next()));
    app.get('/api/v1/auth/me', (c) => {
      store = getPoolLaneStore();
      return c.text('ok');
    });
    await app.request('/api/v1/auth/me');
    expect(store).toMatchObject({ lane: 'interactive', unauthenticated: false });
  });

  it('repeated auth on one request reuses the lane store and adds one close listener', async () => {
    const app = new Hono();
    const stores = new Set<ReturnType<typeof getPoolLaneStore>>();
    let listeners = -1;
    const baseline: number[] = [];
    app.use('*', async (c, next) => {
      baseline.push((c.env as any).outgoing.listenerCount('close'));
      await next();
    });
    // The device routers each mount authMiddleware again, so one request passes it many times.
    for (let i = 0; i < 12; i += 1) {
      app.use('*', (c, next) => withPoolLane(c, 'interactive', () => {
        stores.add(getPoolLaneStore());
        return next();
      }));
    }
    let store: ReturnType<typeof getPoolLaneStore>;
    app.get('/x', (c) => {
      listeners = (c.env as any).outgoing.listenerCount('close');
      store = getPoolLaneStore();
      return c.text('ok');
    });
    const base = await listen(app);
    await (await fetch(`${base}/x`)).text();
    expect(stores.size).toBe(1);
    expect(listeners - baseline[0]!).toBe(1);
    await waitFor(() => store?.settled === true);
  });

  it('reuse never crosses a lane, a pre-auth flag, a tenant, a settled store or another response', async () => {
    const c = (outgoing?: unknown) => ({ env: { outgoing } }) as any;
    const response = () => ({ once: () => undefined, closed: false });
    const inner = async (outer: Parameters<typeof withPoolLane>, next: Parameters<typeof withPoolLane>, settle = false) => {
      let reused: boolean | undefined;
      await withPoolLane(outer[0], outer[1], async () => {
        const store = getPoolLaneStore()!;
        if (settle) store.settled = true;
        await withPoolLane(next[0], next[1], async () => { reused = getPoolLaneStore() === store; }, next[3]);
      }, outer[3]);
      return reused;
    };
    const noop = async () => undefined;
    const same = response();
    expect(await inner([c(same), 'interactive', noop], [c(same), 'interactive', noop])).toBe(true);
    expect(await inner([c(same), 'agent', noop], [c(same), 'interactive', noop])).toBe(false);
    expect(await inner([c(same), 'interactive', noop, { unauthenticated: true }], [c(same), 'interactive', noop])).toBe(false);
    expect(await inner([c(same), 'agent', noop, { tenantKey: 'org-a' }], [c(same), 'agent', noop, { tenantKey: null }])).toBe(false);
    expect(await inner([c(same), 'interactive', noop], [c(same), 'interactive', noop], true)).toBe(false);
    expect(await inner([c(response()), 'interactive', noop], [c(response()), 'interactive', noop])).toBe(false);
  });

  it('public SSO sign-in and portal login are interactive and pre-auth; their authenticated and webhook neighbours are not', async () => {
    const app = new Hono();
    const seen: Array<ReturnType<typeof getPoolLaneStore>> = [];
    app.use('*', publicAuthPoolLane());
    app.all('*', (c) => {
      seen.push(getPoolLaneStore());
      return c.text('ok');
    });
    const laneOf = async (method: string, path: string) => {
      seen.length = 0;
      await app.request(path, { method });
      expect(seen, `${method} ${path}`).toHaveLength(1);
      const [store] = seen;
      return store && { lane: store.lane, unauthenticated: store.unauthenticated };
    };
    const preAuth = { lane: 'interactive', unauthenticated: true };
    const id = '5b0f3c1e-8d2a-4f6b-9c3e-1a2b3c4d5e6f';
    for (const [method, path] of [
      ['GET', `/api/v1/sso/login/${id}`],
      ['GET', `/api/v1/sso/login/partner/${id}`],
      ['GET', '/api/v1/sso/callback'],
      ['GET', `/api/v1/sso/callback/${id}`],
      ['POST', '/api/v1/sso/exchange'],
      ['POST', '/api/v1/portal/auth/login'],
    ] as const) {
      expect(await laneOf(method, path), `${method} ${path}`).toEqual(preAuth);
    }
    for (const [method, path] of [
      ['GET', '/api/v1/sso/providers'],
      ['POST', `/api/v1/sso/login/${id}`],
      ['GET', `/api/v1/sso/login/${id}/extra/path`],
      ['GET', '/api/v1/sso/callbacks'],
      ['POST', '/api/v1/portal/auth/self-register'],
      ['GET', '/api/v1/portal/auth/login'],
      ['POST', '/api/v1/portal/auth/login/x'],
      ['POST', '/api/v1/agents/enroll'],
      ['POST', `/api/v1/agents/${id}/heartbeat`],
      ['GET', `/api/v1/agent-ws/${id}/ws`],
      ['POST', '/api/v1/webhooks/xero'],
      ['POST', `/api/v1/webhooks/edr/${id}`],
    ] as const) {
      expect(await laneOf(method, path), `${method} ${path}`).toBeUndefined();
    }
  });
});
