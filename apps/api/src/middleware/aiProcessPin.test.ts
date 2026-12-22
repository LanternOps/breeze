/**
 * The AI pin's API half (#13656 W4d): a process that is not the AI slot's
 * refuses the AI session routes. Which routes, and that the proxy sends them to
 * the AI slot, is __tests__/multiApi/aiPin.test.ts against two real processes.
 */
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AI_PIN_METRIC, AI_PROCESS_ELSEWHERE, aiProcessPin } from './aiProcessPin';
import { metricsRegistry } from '../services/metricsRegistry';

const refusals = async () =>
  (await metricsRegistry.getSingleMetric(AI_PIN_METRIC)!.get()).values.reduce((sum, v) => sum + v.value, 0);

/** A route behind an auth stand-in, then the pin, as the AI routers mount it. */
function app() {
  const served: string[] = [];
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    if (c.req.header('authorization') !== 'Bearer ok') return c.json({ error: 'Unauthorized' }, 401);
    return next();
  });
  hono.use('*', aiProcessPin());
  hono.post('/sessions/:id/messages', (c) => {
    served.push(c.req.param('id'));
    return c.json({ ok: true });
  });
  return { hono, served };
}

const send = (hono: Hono, authorization = 'Bearer ok') =>
  hono.request('/sessions/s-1/messages', { method: 'POST', headers: { authorization } });

function slots(own: string | undefined, aiSlot?: string) {
  vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
  vi.stubEnv('BREEZE_INSTANCE_SLOT', own);
  vi.stubEnv('BREEZE_AI_SLOT', aiSlot);
}

describe('aiProcessPin', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('with no slots configured it is not there: the route answers, with no header of its own', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', undefined);
    vi.stubEnv('BREEZE_AI_SLOT', 'api-2');
    vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-1');
    const { hono, served } = app();
    const before = await refusals();
    const res = await send(hono);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('retry-after')).toBeNull();
    expect(served).toEqual(['s-1']);
    expect(await refusals()).toBe(before);
  });

  it('the AI process serves the route', async () => {
    slots('api-2', 'api-2');
    const { hono, served } = app();
    expect((await send(hono)).status).toBe(200);
    expect(served).toEqual(['s-1']);
  });

  it('the first slot is the AI process by default', async () => {
    slots('api-1');
    const { hono, served } = app();
    expect((await send(hono)).status).toBe(200);
    expect(served).toEqual(['s-1']);
  });

  it('a pinned request reaching the non-AI process directly is refused with the typed answer, before the route', async () => {
    slots('api-1', 'api-2');
    const { hono, served } = app();
    const before = await refusals();
    const res = await send(hono);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await res.json()).toEqual({
      error: 'AI sessions are served by another API process. Please try again.',
      code: AI_PROCESS_ELSEWHERE,
      retryable: true,
    });
    expect(served).toEqual([]);
    expect(await refusals()).toBe(before + 1);
  });

  it('a process without a slot of its own is not the AI process', async () => {
    slots(undefined);
    const { hono, served } = app();
    expect((await send(hono)).status).toBe(503);
    expect(served).toEqual([]);
  });

  it('an unauthenticated caller gets the authentication answer of main on the non-AI process', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', undefined);
    const main = await send(app().hono, 'Bearer nope');
    slots('api-1', 'api-2');
    const before = await refusals();
    const pinned = await send(app().hono, 'Bearer nope');
    expect({ status: pinned.status, body: await pinned.text(), retryAfter: pinned.headers.get('retry-after') })
      .toEqual({ status: main.status, body: await main.text(), retryAfter: null });
    expect(await refusals()).toBe(before);
  });
});
