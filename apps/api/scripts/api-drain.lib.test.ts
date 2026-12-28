import { describe, expect, it, vi } from 'vitest';
import { parseApiDrainArgs, runApiDrain } from './api-drain.lib';

const TOKEN = 'drain-token-0123456789abcdef0123456789abcdef';

function fakeFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.length > 1 ? responses.shift()! : responses[0]!;
    return new Response(JSON.stringify(next.body), { status: next.status });
  });
  return { fetchFn, calls };
}

const status = (over: Record<string, unknown>) => ({ slot: 'api-2', status: { state: 'draining', sockets: 3, done: false, expectedDoneBy: new Date(60_000).toISOString(), ...over } });

describe('api-drain CLI (#14262)', () => {
  it('parses its commands', () => {
    expect(parseApiDrainArgs(['drain', '--window-ms', '60000', '--wait'])).toEqual({ command: 'drain', windowMs: 60_000, wait: true });
    expect(parseApiDrainArgs(['shed', '25'])).toEqual({ command: 'shed', count: 25, wait: false });
    expect(parseApiDrainArgs(['status'])).toEqual({ command: 'status', wait: false });
    expect(() => parseApiDrainArgs(['shed'])).toThrow(/count/);
    expect(() => parseApiDrainArgs(['drain', '--window-ms', 'soon'])).toThrow(/window/);
    expect(() => parseApiDrainArgs(['reboot'])).toThrow(/usage/);
  });

  it('refuses to run without the token, and never sends it anywhere but this container\'s loopback', async () => {
    const { fetchFn, calls } = fakeFetch([{ status: 202, body: status({}) }]);
    const out: string[] = [];
    expect(await runApiDrain({ command: 'drain', wait: false }, { env: {}, fetch: fetchFn, log: (l) => out.push(l) })).toBe(1);
    expect(calls).toHaveLength(0);
    expect(await runApiDrain({ command: 'drain', wait: false }, { env: { BREEZE_API_DRAIN_TOKEN: TOKEN, API_PORT: '3001' }, fetch: fetchFn, log: (l) => out.push(l) })).toBe(0);
    expect(calls[0]!.url).toBe('http://127.0.0.1:3001/ops/api-process/drain');
    expect(calls[0]!.init.redirect).toBe('manual');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(out.join('\n')).not.toContain(TOKEN);
  });

  it('waits until the drain is done', async () => {
    let now = 0;
    const { fetchFn } = fakeFetch([
      { status: 202, body: status({}) },
      { status: 200, body: status({ sockets: 1 }) },
      { status: 200, body: status({ state: 'drained', sockets: 0, pendingTeardown: 1, done: false }) },
      { status: 200, body: status({ state: 'drained', sockets: 0, pendingTeardown: 0, done: true }) },
    ]);
    const code = await runApiDrain({ command: 'drain', wait: true }, {
      env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: fetchFn, log: () => {}, now: () => now, sleep: async (ms) => { now += ms; },
    });
    expect(code).toBe(0);
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it('gives up with exit 2 a minute after the drain\'s expected end', async () => {
    let now = 0;
    const { fetchFn } = fakeFetch([{ status: 202, body: status({}) }, { status: 200, body: status({}) }]);
    const code = await runApiDrain({ command: 'drain', wait: true }, {
      env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: fetchFn, log: () => {}, now: () => now, sleep: async (ms) => { now += ms; },
    });
    expect(code).toBe(2);
    expect(now).toBeGreaterThanOrEqual(120_000);
    expect(now).toBeLessThan(130_000);
  });

  it('waits for a shed to end, and reports a refusal with exit 1', async () => {
    let now = 0;
    const shed = fakeFetch([
      { status: 202, body: status({ state: 'shedding' }) },
      { status: 200, body: status({ state: 'shedding' }) },
      { status: 200, body: status({ state: 'idle', shed: { requested: 5, closed: 5, remaining: 0 } }) },
    ]);
    expect(await runApiDrain({ command: 'shed', count: 5, wait: true }, {
      env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: shed.fetchFn, log: () => {}, now: () => now, sleep: async (ms) => { now += ms; },
    })).toBe(0);
    expect(JSON.parse(String(shed.calls[0]!.init.body))).toEqual({ count: 5 });
    const refused = fakeFetch([{ status: 409, body: { error: 'draining' } }]);
    expect(await runApiDrain({ command: 'shed', count: 5, wait: false }, {
      env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: refused.fetchFn, log: () => {},
    })).toBe(1);
  });

  it('a shed that ended short of its count, a process shutting down, or an answer with no status is a failure', async () => {
    const run = (responses: Array<{ status: number; body: unknown }>, args: Parameters<typeof runApiDrain>[0]) => {
      let now = 0;
      return runApiDrain(args, {
        env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: fakeFetch(responses).fetchFn, log: () => {}, now: () => now, sleep: async (ms) => { now += ms; },
      });
    };
    expect(await run([
      { status: 202, body: status({ state: 'shedding' }) },
      { status: 200, body: status({ state: 'idle', shed: { requested: 5, closed: 3, remaining: 2 } }) },
    ], { command: 'shed', count: 5, wait: true })).toBe(1);
    expect(await run([
      { status: 202, body: status({}) },
      { status: 200, body: status({ state: 'shutdown' }) },
    ], { command: 'drain', wait: true })).toBe(1);
    expect(await run([{ status: 200, body: { slot: 'api-2' } }], { command: 'status', wait: false })).toBe(1);
  });

  it('parses cancel and drain --force', () => {
    expect(parseApiDrainArgs(['cancel'])).toEqual({ command: 'cancel', wait: false });
    expect(parseApiDrainArgs(['drain', '--force'])).toEqual({ command: 'drain', force: true, wait: false });
    expect(parseApiDrainArgs(['drain', '--force', '--wait', '--window-ms', '0'])).toEqual({ command: 'drain', force: true, windowMs: 0, wait: true });
    expect(() => parseApiDrainArgs(['cancel', 'now'])).toThrow(/usage/);
    expect(() => parseApiDrainArgs(['shed', '3', '--force'])).toThrow(/usage/);
  });

  it('cancel posts to /cancel on loopback and exits 0; the process serves again', async () => {
    const { fetchFn, calls } = fakeFetch([{ status: 200, body: { slot: 'api-2', cancelled: true, from: 'draining', status: { state: 'idle', draining: false } } }]);
    const out: string[] = [];
    expect(await runApiDrain({ command: 'cancel', wait: false }, { env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: fetchFn, log: (l) => out.push(l) })).toBe(0);
    expect(calls[0]!.url).toBe('http://127.0.0.1:3001/ops/api-process/cancel');
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({});
    expect(out.join('\n')).not.toContain(TOKEN);
  });

  it('drain --force sends force; a drain refused as the last serving process exits 1 and says what to do', async () => {
    const forced = fakeFetch([{ status: 202, body: status({ state: 'withdrawing' }) }]);
    expect(await runApiDrain({ command: 'drain', force: true, wait: false }, { env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: forced.fetchFn, log: () => {} })).toBe(0);
    expect(JSON.parse(String(forced.calls[0]!.init.body))).toEqual({ force: true });

    const out: string[] = [];
    const refused = fakeFetch([{ status: 409, body: { error: 'last_serving_process', message: 'no other live API process serves' } }]);
    expect(await runApiDrain({ command: 'drain', wait: true }, { env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: refused.fetchFn, log: (l) => out.push(l) })).toBe(1);
    expect(refused.calls).toHaveLength(1);
    expect(out.join('\n')).toMatch(/nothing was drained/);
    expect(out.join('\n')).toMatch(/--force/);
  });

  it('a drain --wait that gives up or fails says the process stays withdrawn: restart it or cancel to undrain', async () => {
    let now = 0;
    const out: string[] = [];
    const { fetchFn } = fakeFetch([{ status: 202, body: status({}) }, { status: 200, body: status({}) }]);
    expect(await runApiDrain({ command: 'drain', wait: true }, {
      env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: fetchFn, log: (l) => out.push(l), now: () => now, sleep: async (ms) => { now += ms; },
    })).toBe(2);
    expect(out.join('\n')).toMatch(/restart it or run `api-drain cancel` to undrain/);

    const lost: string[] = [];
    const broken = fakeFetch([{ status: 202, body: status({}) }, { status: 500, body: 'oops' }]);
    expect(await runApiDrain({ command: 'drain', wait: true }, {
      env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: broken.fetchFn, log: (l) => lost.push(l), now: () => now, sleep: async (ms) => { now += ms; },
    })).toBe(1);
    expect(lost.join('\n')).toMatch(/restart it or run `api-drain cancel` to undrain/);

    // Someone else cancelled the drain being waited on: not done, and it says so.
    const cancelled: string[] = [];
    const undone = fakeFetch([{ status: 202, body: status({}) }, { status: 200, body: status({ state: 'idle', draining: false }) }]);
    expect(await runApiDrain({ command: 'drain', wait: true }, {
      env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: undone.fetchFn, log: (l) => cancelled.push(l), now: () => now, sleep: async (ms) => { now += ms; },
    })).toBe(1);
    expect(cancelled.join('\n')).toMatch(/the drain is no longer running: it was cancelled/);
  });

  describe('pacing on the takers (#14773)', () => {
    it('parses --ignore-load (drain only) and --max-hold-ms (drain and shed), and sends them', async () => {
      expect(parseApiDrainArgs(['drain', '--ignore-load', '--max-hold-ms', '60000', '--wait'])).toEqual({ command: 'drain', ignoreLoad: true, maxHoldMs: 60_000, wait: true });
      expect(parseApiDrainArgs(['shed', '5', '--max-hold-ms', '0'])).toEqual({ command: 'shed', count: 5, maxHoldMs: 0, wait: false });
      expect(() => parseApiDrainArgs(['shed', '5', '--ignore-load'])).toThrow(/usage/);
      expect(() => parseApiDrainArgs(['drain', '--max-hold-ms', 'long'])).toThrow(/max-hold/);
      const sent = fakeFetch([{ status: 202, body: status({ state: 'withdrawing' }) }]);
      await runApiDrain({ command: 'drain', ignoreLoad: true, maxHoldMs: 60_000, wait: false }, { env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: sent.fetchFn, log: () => {} });
      expect(JSON.parse(String(sent.calls[0]!.init.body))).toEqual({ ignoreLoad: true, maxHoldMs: 60_000 });
    });

    it('a drain refused because the survivors shed exits 1 and says what to do', async () => {
      const out: string[] = [];
      const refused = fakeFetch([{ status: 409, body: { error: 'survivors_overloaded', message: 'api-1 level 2' } }]);
      expect(await runApiDrain({ command: 'drain', wait: true }, { env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: refused.fetchFn, log: (l) => out.push(l) })).toBe(1);
      expect(out.join('\n')).toMatch(/nothing was drained/);
      expect(out.join('\n')).toMatch(/--ignore-load/);
      // Under --ignore-load a process with no level is paced, not held on (#14773 review).
      expect(out.join('\n')).toMatch(/no admission level is paced at the configured rate/);
    });

    it('waits longer by the time the server reports held, and no longer', async () => {
      let now = 0;
      // Expected end 60 s; held 90 s so far, then still held: gives up at 60 + 90 + 60 s.
      const { fetchFn } = fakeFetch([
        { status: 202, body: status({}) },
        { status: 200, body: status({ expectedDoneBy: new Date(10_000_000).toISOString(), hold: { held: true, reason: 'takers_overloaded', heldMs: 90_000 } }) },
      ]);
      const out: string[] = [];
      expect(await runApiDrain({ command: 'drain', wait: true }, {
        env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: fetchFn, log: (l) => out.push(l), now: () => now, sleep: async (ms) => { now += ms; },
      })).toBe(2);
      expect(now).toBeGreaterThanOrEqual(210_000);
      expect(now).toBeLessThan(215_000);
    });

    it('keeps the held time it saw once the pacing ends, so a drain held long and then nearly done is not given up on', async () => {
      let now = 0;
      const { fetchFn } = fakeFetch([
        { status: 202, body: status({}) },
        { status: 200, body: status({ hold: { held: true, reason: 'takers_overloaded', heldMs: 200_000 } }) },
        ...Array.from({ length: 60 }, () => ({ status: 200, body: status({ state: 'drained', sockets: 0, pendingTeardown: 1, done: false, hold: null }) })),
        { status: 200, body: status({ state: 'drained', sockets: 0, pendingTeardown: 0, done: true, hold: null }) },
      ]);
      expect(await runApiDrain({ command: 'drain', wait: true }, {
        env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: fetchFn, log: () => {}, now: () => now, sleep: async (ms) => { now += ms; },
      })).toBe(0);
      expect(now).toBeGreaterThan(120_000); // past the first estimate plus the minute
    });

    it('a drain that stopped at its hold bound exits 1 and says the process serves again', async () => {
      let now = 0;
      const startedAt = new Date(0).toISOString();
      const out: string[] = [];
      const { fetchFn } = fakeFetch([
        { status: 202, body: status({ startedAt }) },
        { status: 200, body: status({ state: 'idle', draining: false, lastStop: { reason: 'hold_limit', limit: 'continuous', holdReason: 'takers_overloaded', mode: 'drain', startedAt, closed: 3, remaining: 7, heldMs: 120_000 } }) },
      ]);
      expect(await runApiDrain({ command: 'drain', wait: true }, {
        env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: fetchFn, log: (l) => out.push(l), now: () => now, sleep: async (ms) => { now += ms; },
      })).toBe(1);
      const text = out.join('\n');
      expect(text).toMatch(/stopped/);
      expect(text).toMatch(/takers_overloaded/);
      expect(text).toMatch(/serves again/);
      expect(text).not.toMatch(/the drain is no longer running/);
    });

    it('a shed that stopped at its hold bound says why', async () => {
      let now = 0;
      const out: string[] = [];
      const { fetchFn } = fakeFetch([
        { status: 202, body: status({ state: 'shedding', startedAt: new Date(0).toISOString() }) },
        { status: 200, body: status({ state: 'idle', shed: { requested: 5, closed: 2, remaining: 3 }, lastStop: { reason: 'hold_limit', limit: 'cumulative', holdReason: 'registry_unreadable', mode: 'shed', startedAt: new Date(0).toISOString(), closed: 2, remaining: 3, heldMs: 300_000 } }) },
      ]);
      expect(await runApiDrain({ command: 'shed', count: 5, wait: true }, {
        env: { BREEZE_API_DRAIN_TOKEN: TOKEN }, fetch: fetchFn, log: (l) => out.push(l), now: () => now, sleep: async (ms) => { now += ms; },
      })).toBe(1);
      expect(out.join('\n')).toMatch(/registry_unreadable/);
    });
  });
});
