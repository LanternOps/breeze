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
});
