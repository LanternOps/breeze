import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { servingProbe, servingStatus, type ServingState } from './servingProbe';

/** A process past boot, its relay consumer running, slots configured. */
const SERVING: ServingState = {
  shuttingDown: false,
  bootComplete: true,
  slotsConfigured: true,
  relayExpected: true,
  relayConsuming: true,
};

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

  it('answers 503 `starting` until boot has started the relay consumer, with or without slots', async () => {
    for (const slotsConfigured of [true, false]) {
      const res = await app(() => ({ ...SERVING, slotsConfigured, bootComplete: false, relayConsuming: false }))
        .request('/health/serving');
      expect(res.status, `slots configured: ${slotsConfigured}`).toBe(503);
      expect(await res.json()).toEqual({ status: 'starting' });
    }
  });

  it('answers 503 `unavailable` when the relay consumer is not running and slots are configured', async () => {
    const res = await app(() => ({ ...SERVING, relayConsuming: false })).request('/health/serving');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'unavailable' });
  });
});

describe('servingStatus (#14533)', () => {
  it('serves', () => {
    expect(servingStatus(SERVING)).toBe('ok');
  });

  it('shutting down outranks every other state', () => {
    expect(servingStatus({ ...SERVING, shuttingDown: true, bootComplete: false, relayConsuming: false })).toBe('shutting-down');
  });

  it('a relay consumer that failed to start takes the process out only while slots are configured', () => {
    expect(servingStatus({ ...SERVING, relayConsuming: false })).toBe('unavailable');
    // No slots: as before this change, a failed relay start does not stop the process serving.
    expect(servingStatus({ ...SERVING, slotsConfigured: false, relayConsuming: false })).toBe('ok');
  });

  it('a process whose relay consumer is not meant to run serves (worker role, or Redis down at worker start)', () => {
    // Redis down for every process at once is a shared fault: it must not empty the pool.
    expect(servingStatus({ ...SERVING, relayExpected: false, relayConsuming: false })).toBe('ok');
  });

  it('nothing latches: a relay consumer that starts later makes the process serve again', () => {
    let state: ServingState = { ...SERVING, relayConsuming: false };
    expect(servingStatus(state)).toBe('unavailable');
    state = { ...state, relayConsuming: true };
    expect(servingStatus(state)).toBe('ok');
  });
});
