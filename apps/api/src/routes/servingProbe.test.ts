import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { servingProbe } from './servingProbe';

describe('servingProbe (#14533)', () => {
  function app(isShuttingDown: () => boolean) {
    const a = new Hono();
    a.get('/health/serving', servingProbe(isShuttingDown));
    return a;
  }

  it('answers 200 while the process serves', async () => {
    const res = await app(() => false).request('/health/serving');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('answers 503 from the moment shutdown has begun, and says nothing else', async () => {
    let shuttingDown = false;
    const a = app(() => shuttingDown);
    expect((await a.request('/health/serving')).status).toBe(200);
    shuttingDown = true;
    const res = await a.request('/health/serving');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'shutting-down' });
  });
});
