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

  it('starts the refill clock at the burst, not at an old sighting', () => {
    const throttle = createEventThrottle({ burst: 2, refillMs: 60_000 });
    expect(throttle(errorEvent('a', 1))).not.toBeNull();
    vi.advanceTimersByTime(5 * 60_000 - 1);
    expect(throttle(errorEvent('a', 1))).not.toBeNull();
    expect(throttle(errorEvent('a', 1))).not.toBeNull();
    vi.advanceTimersByTime(59_999);
    expect(throttle(errorEvent('a', 1))).toBeNull();
    vi.advanceTimersByTime(1);
    expect(throttle(errorEvent('a', 1))).not.toBeNull();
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
    for (let i = 0; i < 5000; i += 1) if (budget.tryCharge()) sent += 1;
    expect(sent).toBe(100);
    // One log line, not 4,900.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('[sentry]');
  });

  it('logs every refused event in a count, at most hourly', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const budget = createEventBudget({ perDay: 1 });
    const lines = () => warn.mock.calls.map(([line]) => /; (\d+) event/.exec(String(line))?.[1]);
    budget.tryCharge();
    for (let i = 0; i < 10; i += 1) budget.tryCharge();
    expect(lines()).toEqual(['1']);
    vi.advanceTimersByTime(60 * 60_000);
    budget.tryCharge();
    expect(lines()).toEqual(['1', '10']);
    for (let i = 0; i < 7; i += 1) budget.tryCharge();
    // Then quiet until there is room: the event that is sent reports the rest.
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(budget.tryCharge()).toBe(true);
    expect(lines()).toEqual(['1', '10', '7']);
  });

  it('gives each send back exactly 24 hours after it, never above the cap', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const budget = createEventBudget({ perDay: 100 });
    const take = (attempts: number) => {
      let sent = 0;
      for (let i = 0; i < attempts; i += 1) if (budget.tryCharge()) sent += 1;
      return sent;
    };
    const HOUR = 60 * 60_000;
    expect(take(60)).toBe(60);
    vi.advanceTimersByTime(12 * HOUR);
    expect(take(200)).toBe(40);
    vi.advanceTimersByTime(12 * HOUR - 1);
    expect(take(200)).toBe(0);
    vi.advanceTimersByTime(1);
    expect(take(200)).toBe(60);
    vi.advanceTimersByTime(12 * HOUR);
    expect(take(200)).toBe(40);
    // A long quiet spell does not save up more than one day's worth.
    vi.advanceTimersByTime(10 * 24 * HOUR);
    expect(take(200)).toBe(100);
  });

  it('is not charged for an event the per-error limit refused', () => {
    const budget = createEventBudget({ perDay: 2 });
    const throttle = createEventThrottle({ burst: 1, refillMs: 60_000, budget });
    expect(throttle(errorEvent('a', 1))).not.toBeNull();
    for (let i = 0; i < 10; i += 1) expect(throttle(errorEvent('a', 1))).toBeNull();
    expect(throttle(errorEvent('b', 2))).not.toBeNull();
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
      // The burst of 5, then one at each 6 h mark; the last tick is 5 min short of day 7.
      expect(sent).toBe(5 + 27);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps the whole process when every event is a different error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const beforeSend = await wiredBeforeSend();
      const sent = Array.from({ length: 3000 }, (_, i) => beforeSend(errorEvent(`site${i}`, i))).filter(Boolean);
      expect(sent.length).toBe(100);
    } finally {
      warn.mockRestore();
    }
  });

  describe('both limits together', () => {
    const HOUR = 60 * 60_000;
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    const drain = (beforeSend: (e: unknown) => unknown, count: number) => {
      for (let i = 0; i < count; i += 1) expect(beforeSend(errorEvent(`drain${i}`, i))).not.toBeNull();
    };

    it('never sends more than 100 events in any 24 hours', async () => {
      const beforeSend = await wiredBeforeSend();
      const sentAt: number[] = [];
      // Three days of new errors every minute, so the per-error limit never helps.
      for (let i = 0; i < 3 * 24 * 60; i += 1) {
        if (beforeSend(errorEvent(`site${i}`, i))) sentAt.push(Date.now());
        vi.advanceTimersByTime(60_000);
      }
      const busiest = Math.max(...sentAt.map((from) => sentAt.filter((t) => t >= from && t < from + 24 * HOUR).length));
      expect(busiest).toBe(100);
      expect(sentAt.length).toBe(300);
    });

    it('does not charge an error for events the process budget refused', async () => {
      const beforeSend = await wiredBeforeSend();
      const fresh = () => beforeSend(errorEvent('fresh', 1)) as Record<string, any> | null;
      drain(beforeSend, 100);
      // Under 6 h before the budget returns, so no per-error refill can hide a lost burst.
      vi.advanceTimersByTime(23 * HOUR);
      for (let i = 0; i < 5; i += 1) expect(fresh()).toBeNull();
      vi.advanceTimersByTime(HOUR);
      const first = fresh();
      expect(first).not.toBeNull();
      expect(first!.tags).toEqual({ throttled_prior: '1-9' });
      // One of its five was spent just now: four more go out, untagged, then it is held.
      for (let i = 0; i < 4; i += 1) {
        const next = fresh();
        expect(next).not.toBeNull();
        expect(next!.tags?.throttled_prior).toBeUndefined();
      }
      expect(fresh()).toBeNull();
    });

    it('counts occurrences held back by either limit until one is sent', async () => {
      const beforeSend = await wiredBeforeSend();
      const hot = () => beforeSend(errorEvent('hot', 1)) as Record<string, any> | null;
      drain(beforeSend, 95);
      for (let i = 0; i < 5; i += 1) expect(hot()).not.toBeNull();
      // Five held by the error's own limit, then, refilled, five by the process budget.
      for (let i = 0; i < 5; i += 1) expect(hot()).toBeNull();
      vi.advanceTimersByTime(23 * HOUR);
      for (let i = 0; i < 5; i += 1) expect(hot()).toBeNull();
      vi.advanceTimersByTime(HOUR);
      expect(hot()!.tags).toEqual({ throttled_prior: '10-99' });
    });
  });
});

describe('OAuth errorId tag', () => {
  it('survives scrubbing so OAuth warnings group by errorId (BREEZE-4D)', async () => {
    const { scrubEvent } = await import('./sentry');
    const event = scrubEvent({ tags: { errorId: 'OAUTH_PROVIDER_GRANT_ERROR' } });
    expect(event.tags).toEqual({ errorId: 'OAUTH_PROVIDER_GRANT_ERROR' });
  });
});
