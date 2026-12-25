import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const initMock = vi.fn();
vi.mock('@sentry/node', () => ({
  init: (...args: unknown[]) => initMock(...args),
  setTag: vi.fn(),
}));

import { createEventBudget, createEventThrottle, eventThrottleSignature } from './sentry';

function errorEvent(fn: string, lineno: number, extra: Record<string, unknown> = {}) {
  return {
    level: 'error',
    exception: { values: [{ type: 'Error', value: '[redacted]', stacktrace: { frames: [
      { function: 'processTicksAndRejections', lineno: 104 },
      { function: fn, lineno, colno: 85 },
    ] } }] },
    ...extra,
  };
}

describe('eventThrottleSignature', () => {
  it('separates call sites whose scrubbed messages are identical', () => {
    // BREEZE-4B/4C: every exception value is '[redacted]', so the message cannot
    // be the key — the throw site has to be.
    expect(eventThrottleSignature(errorEvent('planCanonicalCluster', 396661)))
      .not.toBe(eventThrottleSignature(errorEvent('planCanonicalMerge', 396620)));
  });

  function dbErrorEvent(outer: string, extra: Record<string, unknown> = {}, value = '[redacted]') {
    return {
      level: 'error',
      exception: { values: [{ type: 'PostgresError', value, stacktrace: { frames: [
        { function: outer, lineno: 10, colno: 3 },
        { function: 'handler', lineno: 1, colno: 1 },
        { function: 'query', lineno: 2, colno: 2 },
        { function: 'execute', lineno: 3, colno: 3 },
      ] } }] },
      ...extra,
    };
  }

  it('separates DB errors sharing innermost frames and type but differing in outer frames', () => {
    expect(eventThrottleSignature(dbErrorEvent('routeA'))).not.toBe(eventThrottleSignature(dbErrorEvent('routeB')));
  });

  it('separates identical stacks that differ by transaction or route_template', () => {
    const base = eventThrottleSignature(dbErrorEvent('r'));
    expect(eventThrottleSignature(dbErrorEvent('r', { transaction: 'GET /a' }))).not.toBe(eventThrottleSignature(dbErrorEvent('r', { transaction: 'GET /b' })));
    expect(eventThrottleSignature(dbErrorEvent('r', { tags: { route_template: '/a/:id' } }))).not.toBe(base);
  });

  it('does not let one saturated DB-error storm throttle an unrelated caller', () => {
    vi.useFakeTimers();
    const throttle = createEventThrottle({ burst: 1, refillMs: 300_000 });
    expect(throttle(dbErrorEvent('routeA'))).not.toBeNull();
    expect(throttle(dbErrorEvent('routeA'))).toBeNull();
    expect(throttle(dbErrorEvent('routeB'))).not.toBeNull();
    vi.useRealTimers();
  });

  it('collapses messages that differ only by uuid/digits/quoted strings', () => {
    const a = dbErrorEvent('r', {}, 'duplicate key "x_1" id 6f1c2a3e-1111-4222-8333-444455556666 at 12');
    const b = dbErrorEvent('r', {}, 'duplicate key "x_2" id aaaaaaaa-1111-4222-8333-444455556666 at 99');
    expect(eventThrottleSignature(a)).toBe(eventThrottleSignature(b));
    expect(eventThrottleSignature(dbErrorEvent('r', {}, 'deadlock detected'))).not.toBe(eventThrottleSignature(a));
  });

  it('produces a bounded key', () => {
    expect(eventThrottleSignature(dbErrorEvent('r', { transaction: 'x'.repeat(5000) })).length).toBeLessThanOrEqual(80);
  });

  it('keys message events on their event_code', () => {
    const a = eventThrottleSignature({ level: 'warning', tags: { event_code: 'db_context_held_too_long' } });
    const b = eventThrottleSignature({ level: 'warning', tags: { event_code: 'pool_saturated' } });
    expect(a).not.toBe(b);
  });

  it('prefers an explicit fingerprint', () => {
    const a = eventThrottleSignature(errorEvent('x', 1, { fingerprint: ['topology', 'reconcile'] }));
    const b = eventThrottleSignature(errorEvent('y', 2, { fingerprint: ['topology', 'reconcile'] }));
    expect(a).toBe(b);
  });
});

describe('createEventThrottle', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-23T00:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('lets a burst through, then bounds a permanent failure retried every 2 s', () => {
    const throttle = createEventThrottle({ burst: 10, refillMs: 5 * 60_000 });
    let sent = 0;
    // One hour of a site that fails on every 2 s tick (BREEZE-4B shape).
    for (let i = 0; i < 1800; i += 1) {
      if (throttle(errorEvent('planCanonicalCluster', 396661))) sent += 1;
      vi.advanceTimersByTime(2000);
    }
    // 10 burst + one refill at each of 5, 10, … 55 min (the last tick is 59:58).
    expect(sent).toBe(10 + 11);
  });

  it('throttles each signature independently', () => {
    const throttle = createEventThrottle({ burst: 1, refillMs: 60_000 });
    expect(throttle(errorEvent('a', 1))).not.toBeNull();
    expect(throttle(errorEvent('a', 1))).toBeNull();
    expect(throttle(errorEvent('b', 2))).not.toBeNull();
  });

  it('bounds its memory by evicting the oldest signatures', () => {
    const throttle = createEventThrottle({ burst: 1, refillMs: 60_000, maxKeys: 2 });
    throttle(errorEvent('a', 1));
    throttle(errorEvent('b', 2));
    throttle(errorEvent('c', 3));
    // 'a' was evicted, so it starts with a fresh bucket.
    expect(throttle(errorEvent('a', 1))).not.toBeNull();
  });

  it('tags the next event it lets through with how many it held back', () => {
    const throttle = createEventThrottle({ burst: 1, refillMs: 60_000 });
    const event = (): Record<string, unknown> => errorEvent('a', 1, { tags: { worker: 'w' } });
    expect(throttle(event())!.tags).toEqual({ worker: 'w' });
    for (let i = 0; i < 42; i += 1) expect(throttle(event())).toBeNull();
    vi.advanceTimersByTime(60_000);
    // Bucketed, never the raw count: a tag value must stay low-cardinality.
    expect(throttle(event())!.tags).toEqual({ worker: 'w', throttled_prior: '10-99' });
    // The count restarts once it has been reported.
    vi.advanceTimersByTime(60_000);
    expect(throttle(event())!.tags).toEqual({ worker: 'w' });
  });
});

describe('createEventBudget', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-19T00:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('caps a process at its daily budget however many distinct errors arrive', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const budget = createEventBudget({ perDay: 100 });
    let sent = 0;
    // An outage: 5,000 DIFFERENT failures, which the per-signature throttle
    // cannot bound because every one of them is new to it.
    for (let i = 0; i < 5000; i += 1) if (budget(errorEvent(`site${i}`, i))) sent += 1;
    expect(sent).toBe(100);
    // Dropping silently would hide the outage's size; the log says it once.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('[sentry]');
  });

  it('earns the budget back over the day, never above the cap', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const budget = createEventBudget({ perDay: 100 });
    for (let i = 0; i < 200; i += 1) budget(errorEvent('a', i));
    vi.advanceTimersByTime(12 * 60 * 60_000);
    let sent = 0;
    for (let i = 0; i < 200; i += 1) if (budget(errorEvent('b', i))) sent += 1;
    expect(sent).toBe(50);
    vi.advanceTimersByTime(10 * 24 * 60 * 60_000);
    sent = 0;
    for (let i = 0; i < 200; i += 1) if (budget(errorEvent('c', i))) sent += 1;
    expect(sent).toBe(100);
  });

  it('passes through an event the throttle already dropped without charging for it', () => {
    const budget = createEventBudget({ perDay: 1 });
    expect(budget(null)).toBeNull();
    expect(budget(errorEvent('a', 1))).not.toBeNull();
  });
});

describe('initSentry wiring', () => {
  const ORIGINAL_ENV = { ...process.env };
  afterEach(() => { process.env = { ...ORIGINAL_ENV }; vi.resetModules(); initMock.mockClear(); });

  it('throttles in beforeSend, after scrubbing', async () => {
    vi.resetModules();
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry } = await import('./sentry');
    initSentry();
    const { beforeSend } = initMock.mock.calls[0]![0] as { beforeSend: (e: unknown) => unknown };
    const results = Array.from({ length: 50 }, () => beforeSend(errorEvent('loop', 7, { message: 'secret' })));
    const sent = results.filter(Boolean) as Array<Record<string, unknown>>;
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThan(50);
    expect(sent[0]!.message).toBeUndefined();
  });

  async function wiredBeforeSend() {
    vi.resetModules();
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry } = await import('./sentry');
    initSentry();
    return (initMock.mock.calls[0]![0] as { beforeSend: (e: unknown) => unknown }).beforeSend;
  }

  it('holds a condition that never clears to a few events a day (BREEZE-18)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    try {
      const beforeSend = await wiredBeforeSend();
      let sent = 0;
      // Seven days of a warning raised every 5 minutes: the shape that drained
      // the monthly quota with no storm anywhere in it.
      for (let i = 0; i < 7 * 288; i += 1) {
        if (beforeSend({ level: 'warning', tags: { event_code: 'db_context_held_too_long' } })) sent += 1;
        vi.advanceTimersByTime(5 * 60_000);
      }
      expect(sent).toBeGreaterThanOrEqual(7);
      expect(sent).toBeLessThanOrEqual(40);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps the whole process when every event is a different error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const beforeSend = await wiredBeforeSend();
      const sent = Array.from({ length: 3000 }, (_, i) => beforeSend(errorEvent(`site${i}`, i))).filter(Boolean);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.length).toBeLessThanOrEqual(200);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('OAuth errorId tag', () => {
  it('survives scrubbing so OAuth warnings group by errorId (BREEZE-4D)', async () => {
    const { scrubEvent } = await import('./sentry');
    const event = scrubEvent({ tags: { errorId: 'OAUTH_PROVIDER_GRANT_ERROR' } });
    expect(event.tags).toEqual({ errorId: 'OAUTH_PROVIDER_GRANT_ERROR' });
  });
});
