import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { servingProbe, servingStatus, type ServingState } from './servingProbe';

/** A process past boot, not shutting down. */
const SERVING: ServingState = { shuttingDown: false, bootComplete: true };

describe('servingProbe (#14533)', () => {
  function app(state: () => ServingState) {
    const a = new Hono();
    a.get('/health/serving', servingProbe(state));
    return a;
  }

  it('answers 200 while the process serves', async () => {
    const res = await app(() => SERVING).request('/health/serving');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('answers 503 from the moment shutdown has begun, and says nothing else', async () => {
    let state = SERVING;
    const a = app(() => state);
    expect((await a.request('/health/serving')).status).toBe(200);
    state = { ...SERVING, shuttingDown: true };
    const res = await a.request('/health/serving');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'shutting-down' });
  });

  it('answers 503 `starting` until boot is complete', async () => {
    const res = await app(() => ({ ...SERVING, bootComplete: false })).request('/health/serving');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'starting' });
  });
});

describe('servingProbe: drain (#14262)', () => {
  it('answers 503 `draining` while an operator drain runs, so the proxy ejects the process before its sockets close', async () => {
    const a = new Hono();
    a.get('/health/serving', servingProbe(() => ({ ...SERVING, draining: true })));
    const res = await a.request('/health/serving');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'draining' });
  });

  it('shutting down outranks draining, and a process not draining serves as before', () => {
    expect(servingStatus({ ...SERVING, draining: true, shuttingDown: true })).toBe('shutting-down');
    expect(servingStatus({ ...SERVING, draining: false })).toBe('ok');
  });
});

describe('servingStatus (#14533)', () => {
  it('serves once boot is complete and until shutdown begins', () => {
    expect(servingStatus(SERVING)).toBe('ok');
    expect(servingStatus({ ...SERVING, bootComplete: false })).toBe('starting');
    expect(servingStatus({ ...SERVING, shuttingDown: true })).toBe('shutting-down');
  });

  it('shutting down outranks starting', () => {
    expect(servingStatus({ shuttingDown: true, bootComplete: false })).toBe('shutting-down');
  });

  // Round 3 (the decision changed): the relay consumer is not an input. A
  // shared Redis outage at boot leaves every process without one, and gating on
  // it ejected every process for good once Redis came back. The consumer
  // recovers on its own (jobs/agentCommandRelayWorker.ts startAgentCommandRelayRecovery).
  it('reads nothing but boot and shutdown: relay state passed in by mistake changes nothing', () => {
    const withRelayDown = {
      ...SERVING,
      slotsConfigured: true,
      relayRole: true,
      relaySkippedForRedis: true,
      redisAvailable: true,
      relayConsuming: false,
    } as ServingState;
    expect(servingStatus(withRelayDown)).toBe('ok');
  });
});
