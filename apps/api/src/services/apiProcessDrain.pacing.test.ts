/**
 * The drain and the shed, paced on what the takers report (#14773):
 * services/apiProcessDrain.ts with services/apiProcessDrainPacing.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiProcessDrain,
  DRAIN_MAX_RECONNECT_WITHIN_MS,
  DRAIN_RECONNECT_WITHIN_MS,
  DrainRefusedError,
  PROXY_CONVERGENCE_MS,
  __resetApiProcessDrainForTests,
  closeAgentSocketsForShutdown,
  installApiProcessDrain,
  type ApiProcessDrainDeps,
  type DrainableSocket,
} from './apiProcessDrain';
import { AdmissionRuntime } from './admission/admissionRuntime';
import { ADMISSION_DEFAULTS } from './admission/admissionConfig';
import { CONTINUOUS_HOLD_LIMIT_MS, FIRST_CLOSE_LIMIT_MS, RESUME_DWELL_MS, type PeerLoad } from './apiProcessDrainPacing';

interface FakeSocket extends DrainableSocket { closedAt: number | null; hint: number | null }

function fleet() {
  const sockets: FakeSocket[] = [];
  let seq = 0;
  const add = (): FakeSocket => {
    const key = `conn-${++seq}`;
    const s: FakeSocket = {
      key, agentId: `agent-${seq}`, holdsSessions: false, closedAt: null, hint: null,
      drain(reconnectWithinMs: number) {
        s.closedAt = Date.now();
        s.hint = reconnectWithinMs;
        sockets.splice(sockets.indexOf(s), 1);
        return { hinted: true, closed: true };
      },
    };
    sockets.push(s);
    return s;
  };
  const addMany = (n: number) => Array.from({ length: n }, () => add());
  return { sockets, add, addMany };
}

const peer = (slot: string, level: number | null, status = 'ok'): PeerLoad => ({ instanceId: `${slot}-id`, slot, status, level });

/** What the registry says about the other processes; settable mid-test. */
function takers(initial: PeerLoad[] = [peer('api-1', 0)]) {
  let peers = initial;
  let failing = false;
  let own: number | null = 0;
  const read = vi.fn(async () => {
    if (failing) throw new Error('redis down');
    return peers;
  });
  return {
    dep: { read, ownLevel: () => own },
    read,
    set: (next: PeerLoad[]) => { peers = next; },
    fail: (value: boolean) => { failing = value; },
    own: (level: number | null) => { own = level; },
  };
}

type Takers = ReturnType<typeof takers>;

function deps(f: ReturnType<typeof fleet>, t: Takers | null, over: Partial<ApiProcessDrainDeps> = {}): ApiProcessDrainDeps {
  return {
    sockets: () => [...f.sockets],
    survivors: 1,
    wsRatePerSec: 10,
    pendingTeardown: () => 0,
    servingRegistry: { claimDrain: vi.fn(async () => ({ servingPeers: ['api-1'] })), publish: vi.fn(async () => {}) },
    random: () => 0.5,
    ...(t ? { takers: t.dep } : {}),
    ...over,
  };
}

/** Advance one tick at a time; returns how many sockets each tick closed. */
async function ticks(n: number, f: ReturnType<typeof fleet>): Promise<number[]> {
  const perTick: number[] = [];
  for (let i = 0; i < n; i++) {
    const before = f.sockets.length;
    await vi.advanceTimersByTimeAsync(1_000);
    perTick.push(before - f.sockets.length);
  }
  return perTick;
}

const refusal = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(DrainRefusedError);
  return (err as DrainRefusedError).code;
};

describe('ApiProcessDrain paced on its takers (#14773)', () => {
  let drain: ApiProcessDrain | null = null;
  let quiet: ReturnType<typeof vi.spyOn>[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    quiet = [vi.spyOn(console, 'log').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {})];
  });
  afterEach(() => {
    drain?.stop(); drain = null;
    __resetApiProcessDrainForTests();
    for (const spy of quiet) spy.mockRestore();
    vi.useRealTimers();
  });

  describe('pre-flight', () => {
    it('refuses while a survivor reports a level above 0, and nothing changes', async () => {
      const f = fleet(); f.addMany(3);
      const t = takers([peer('api-1', 0), peer('api-3', 1)]);
      const d = deps(f, t, { survivors: 2 });
      drain = new ApiProcessDrain(d);
      expect(await refusal(drain.startDrain({ windowMs: 0 }))).toBe('survivors_overloaded');
      expect(d.servingRegistry.claimDrain).not.toHaveBeenCalled();
      expect(drain.isDraining()).toBe(false);
      expect(drain.servingGeneration()).toBe(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.sockets).toHaveLength(3);
    });

    it('refuses while a survivor has no load record; an unreadable registry is serving_state_unknown', async () => {
      const f = fleet();
      const t = takers([peer('api-1', null)]);
      drain = new ApiProcessDrain(deps(f, t));
      expect(await refusal(drain.startDrain({ windowMs: 0 }))).toBe('survivor_load_unknown');
      t.fail(true);
      expect(await refusal(drain.startDrain({ windowMs: 0 }))).toBe('serving_state_unknown');
      expect(drain.isDraining()).toBe(false);
    });

    it('a survivor at level 2 in observe mode neither refuses nor holds; in enforce mode it does (#14773 review)', async () => {
      const make = (mode: 'observe' | 'enforce') => {
        const rt = new AdmissionRuntime({ ...ADMISSION_DEFAULTS, mode }, {
          sampler: {
            sample: () => ({
              lagMs: 300, lagFresh: true, peakLagMs: 300, dbWaitMs: 2, oldestDbWaitMs: 0, msSinceLastDbTimeout: null, eluRatio: 0.3,
              pool: { available: true, inUse: 1, waiting: 0, effectivePermits: 30, oldestWaitMs: 0, grantWaitP95Ms: 2, dbTimeoutsTotal: 0 },
            }),
          },
          now: () => Date.now(),
          log: () => {},
        });
        for (let i = 0; i < rt.config.riseTicks; i += 1) { vi.advanceTimersByTime(1_000); rt.tick(); }
        expect(rt.level).toBe(2);
        return rt;
      };
      // What each would publish (index.ts publishes currentRefusingLevel()).
      const observe = make('observe');
      const f = fleet(); f.addMany(50);
      drain = new ApiProcessDrain(deps(f, takers([peer('api-1', observe.refusingLevel)])));
      expect((await drain.startDrain({ windowMs: 0 })).started).toBe(true);
      await ticks(RESUME_DWELL_MS / 1_000 + 3, f);
      expect(f.sockets.length).toBeLessThan(50);
      drain.stop();
      const enforce = make('enforce');
      const g = fleet(); g.addMany(50);
      const t = takers([peer('api-1', 0)]);
      drain = new ApiProcessDrain(deps(g, takers([peer('api-1', enforce.refusingLevel)])));
      expect(await refusal(drain.startDrain({ windowMs: 0 }))).toBe('survivors_overloaded');
      drain.stop();
      drain = new ApiProcessDrain(deps(g, t));
      await drain.startDrain({ windowMs: 0 });
      t.set([peer('api-1', enforce.refusingLevel)]);
      await ticks(RESUME_DWELL_MS / 1_000 + 3, g);
      expect(g.sockets).toHaveLength(50);
      expect(drain.status().hold).toMatchObject({ held: true, reason: 'takers_overloaded' });
    });

    it('ignoreLoad overrides only the load refusals: the last-serving guard still refuses', async () => {
      const f = fleet();
      const t = takers([peer('api-1', 2)]);
      const d = deps(f, t);
      drain = new ApiProcessDrain(d);
      expect((await drain.startDrain({ windowMs: 0, ignoreLoad: true })).started).toBe(true);
      await drain.cancel();
      vi.mocked(d.servingRegistry.claimDrain).mockResolvedValueOnce({ servingPeers: [] });
      expect(await refusal(drain.startDrain({ windowMs: 0, ignoreLoad: true }))).toBe('last_serving_process');
    });

    it('force skips the pre-flight, as it skips the other refusals', async () => {
      const f = fleet();
      const t = takers([peer('api-1', 3)]);
      t.fail(true);
      drain = new ApiProcessDrain(deps(f, t));
      expect((await drain.startDrain({ windowMs: 0, force: true })).started).toBe(true);
    });

    it('with no serving survivor the claim decides (last_serving_process), as before', async () => {
      const f = fleet();
      const t = takers([peer('api-1', 0, 'draining')]);
      const d = deps(f, t);
      vi.mocked(d.servingRegistry.claimDrain).mockResolvedValueOnce({ servingPeers: [] });
      drain = new ApiProcessDrain(d);
      expect(await refusal(drain.startDrain({ windowMs: 0 }))).toBe('last_serving_process');
    });
  });

  it('the first close waits for a full dwell of clear reads from the drain call', async () => {
    const f = fleet(); f.addMany(4);
    drain = new ApiProcessDrain(deps(f, takers()));
    await drain.startDrain({ windowMs: 0 });
    const perTick = await ticks(14, f);
    const first = perTick.findIndex((n) => n > 0) + 1; // seconds after the call
    expect(first).toBeGreaterThanOrEqual(RESUME_DWELL_MS / 1_000);
    expect(first).toBeLessThanOrEqual(RESUME_DWELL_MS / 1_000 + 1);
    expect(perTick.slice(0, PROXY_CONVERGENCE_MS / 1_000).every((n) => n === 0)).toBe(true);
    expect(f.sockets).toHaveLength(0);
  });

  it('holds while a survivor reports a level above 0, resumes after the dwell, and moves the window instead of bursting', async () => {
    const f = fleet(); f.addMany(60);
    const t = takers();
    const holds: Array<string | null> = [];
    const held: number[] = [];
    drain = new ApiProcessDrain(deps(f, t, { onHold: (_m, r) => holds.push(r), onHeld: (_m, s) => held.push(s) }));
    await drain.startDrain({ windowMs: 60_000 }); // 1 a second at most here: the window binds, not the rate (5/s)
    await ticks(15, f); // past the dwell: closing
    const closedBefore = 60 - f.sockets.length;
    expect(closedBefore).toBeGreaterThan(0);
    const deadlineBefore = Date.parse(drain.status().expectedDoneBy!);

    t.set([peer('api-1', 2)]);
    await ticks(2, f); // the read that sees it, then the tick that holds
    const atHold = f.sockets.length;
    expect(drain.status().hold).toMatchObject({ held: true, reason: 'takers_overloaded', takers: [{ slot: 'api-1', level: 2 }] });
    expect(await ticks(20, f)).toEqual(Array(20).fill(0));
    expect(f.sockets).toHaveLength(atHold);
    // The window moved by the held time: the even spread is paused, not compressed.
    expect(Date.parse(drain.status().expectedDoneBy!) - deadlineBefore).toBeGreaterThanOrEqual(20_000);

    t.set([peer('api-1', 0)]);
    const resumed = await ticks(RESUME_DWELL_MS / 1_000 + 3, f);
    expect(resumed.slice(0, RESUME_DWELL_MS / 1_000 - 1).every((n) => n === 0)).toBe(true); // the dwell
    expect(resumed.some((n) => n > 0)).toBe(true);
    expect(Math.max(...resumed)).toBeLessThanOrEqual(5); // never above the rate after a hold
    expect(drain.status().hold).toMatchObject({ held: false, reason: null });
    expect(holds).toContain('takers_overloaded');
    expect(holds[holds.length - 1]).toBeNull();
    expect(held.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(20);
  });

  it('a failed read holds; closes resume only after a full dwell of fresh reads', async () => {
    const f = fleet(); f.addMany(200);
    const t = takers();
    drain = new ApiProcessDrain(deps(f, t));
    await drain.startDrain({ windowMs: 0 });
    await ticks(12, f);
    t.fail(true);
    await ticks(2, f);
    const atHold = f.sockets.length;
    expect(drain.status().hold).toMatchObject({ held: true, reason: 'registry_unreadable' });
    await ticks(10, f);
    expect(f.sockets).toHaveLength(atHold);
    t.fail(false);
    expect((await ticks(RESUME_DWELL_MS / 1_000 - 1, f)).every((n) => n === 0)).toBe(true);
    await ticks(3, f);
    expect(f.sockets.length).toBeLessThan(atHold);
  });

  it('a survivor whose record lapses mid-drain holds; once it leaves the listing, the remaining clear survivor takes them', async () => {
    const f = fleet(); f.addMany(200);
    const t = takers([peer('api-1', 0), peer('api-3', 0)]);
    drain = new ApiProcessDrain(deps(f, t, { survivors: 2 }));
    await drain.startDrain({ windowMs: 0 });
    t.set([peer('api-1', 0), peer('api-3', null)]); // its level record expired after the pre-flight
    await ticks(15, f);
    expect(f.sockets).toHaveLength(200);
    expect(drain.status().hold).toMatchObject({ held: true, reason: 'taker_load_unknown' });
    t.set([peer('api-1', 0)]); // its owner key expired
    await ticks(RESUME_DWELL_MS / 1_000 + 3, f);
    expect(f.sockets.length).toBeLessThan(200);
  });

  it('ignoreLoad paces a survivor with no level record at the configured rate instead of holding on it', async () => {
    const f = fleet(); f.addMany(200);
    // Two survivors configured at 10/s each: 0.5 × 2 × 10 = 10 a second.
    const t = takers([peer('api-1', 0), peer('api-3', null)]);
    drain = new ApiProcessDrain(deps(f, t, { survivors: 2 }));
    await drain.startDrain({ windowMs: 0, ignoreLoad: true });
    const perTick = await ticks(RESUME_DWELL_MS / 1_000 + 4, f);
    expect(f.sockets.length).toBeLessThan(200);
    expect(Math.max(...perTick)).toBe(10);
    expect(drain.status().hold).toMatchObject({ held: false, reason: null });
    // A level known to be above 0 still holds under ignoreLoad.
    t.set([peer('api-1', 2), peer('api-3', null)]);
    await ticks(2, f);
    const atHold = f.sockets.length;
    await ticks(3, f);
    expect(f.sockets).toHaveLength(atHold);
    expect(drain.status().hold).toMatchObject({ held: true, reason: 'takers_overloaded' });
  });

  it('closes at the rate of the takers that are live, not of the configured slots', async () => {
    const f = fleet(); f.addMany(200);
    // Two survivors configured (10/s at level 0), one serving.
    drain = new ApiProcessDrain(deps(f, takers([peer('api-1', 0), peer('api-3', 0, 'starting')]), { survivors: 2 }));
    await drain.startDrain({ windowMs: 0 });
    const perTick = await ticks(16, f);
    expect(Math.max(...perTick)).toBe(5);
    expect(drain.status().safeRatePerSec).toBe(5);
  });

  it('stops at the continuous limit: nothing more closes, nothing is forced, and the process serves again', async () => {
    const f = fleet(); f.addMany(50);
    const t = takers();
    const limits: string[] = [];
    const d = deps(f, t, { onHoldLimit: (stop) => limits.push(stop.mode) });
    drain = new ApiProcessDrain(d);
    await drain.startDrain({ windowMs: 300_000 });
    await ticks(12, f);
    const closed = 50 - f.sockets.length;
    t.set([peer('api-1', 3)]);
    await ticks(CONTINUOUS_HOLD_LIMIT_MS / 1_000 + 3, f);
    expect(50 - f.sockets.length).toBe(closed);
    const status = drain.status();
    expect(status).toMatchObject({ state: 'idle', draining: false, hold: null });
    expect(status.lastStop).toMatchObject({ reason: 'hold_limit', limit: 'continuous', holdReason: 'takers_overloaded', mode: 'drain', closed, remaining: 50 - closed });
    expect(status.lastStop!.startedAt).toBe(new Date(0).toISOString());
    expect(drain.servingGeneration()).toBe(2); // the claim's 1, then the stop's
    expect(d.servingRegistry.publish).toHaveBeenCalled();
    expect(limits).toEqual(['drain']);
    expect(vi.getTimerCount()).toBe(0);
    // Nothing closes later, and a new drain starts fresh.
    t.set([peer('api-1', 0)]);
    await ticks(30, f);
    expect(50 - f.sockets.length).toBe(closed);
    expect((await drain.startDrain({ windowMs: 0 })).status.lastStop).toBeNull();
  });

  it('a drain that closed nothing in a minute of holds stops, and the process serves again (#14833)', async () => {
    const f = fleet(); f.addMany(50);
    const t = takers();
    const stops: unknown[] = [];
    drain = new ApiProcessDrain(deps(f, t, { onHoldLimit: (stop) => stops.push(stop) }));
    await drain.startDrain({ windowMs: 300_000 });
    // The withdrawal moves this process's plain HTTP to the taker, which goes above level 0 before the first close.
    await ticks(3, f);
    t.set([peer('api-1', 1)]);
    await ticks((PROXY_CONVERGENCE_MS + FIRST_CLOSE_LIMIT_MS) / 1_000 - 4, f);
    expect(drain.status().state).toBe('draining');
    await ticks(2, f);
    expect(f.sockets).toHaveLength(50);
    expect(drain.status()).toMatchObject({ state: 'idle', draining: false, lastStop: { limit: 'first_close', holdReason: 'takers_overloaded', closed: 0, remaining: 50 } });
    expect(stops).toEqual([drain.status().lastStop]);
  });

  it('a clear moment too short for a close does not restart that minute', async () => {
    const f = fleet(); f.addMany(50);
    const t = takers([peer('api-1', 0)]);
    drain = new ApiProcessDrain(deps(f, t));
    await drain.startDrain({ windowMs: 300_000 });
    t.set([peer('api-1', 1)]);
    for (let i = 0; i < 8; i += 1) {
      await ticks(5, f);
      t.set([peer('api-1', i % 2 === 0 ? 0 : 1)]);
    }
    await ticks(30, f);
    // 5 s clear, 5 s not: never the 10 s the first close needs.
    expect(drain.status().lastStop).toMatchObject({ limit: 'first_close', closed: 0 });
  });

  it('after its first close a drain may wait as long as before, and a shed has no such limit', async () => {
    const f = fleet(); f.addMany(50);
    const t = takers();
    drain = new ApiProcessDrain(deps(f, t));
    await drain.startDrain({ windowMs: 300_000 });
    while (f.sockets.length === 50) await ticks(1, f);
    t.set([peer('api-1', 1)]);
    await ticks(FIRST_CLOSE_LIMIT_MS / 1_000 + 20, f);
    expect(drain.status()).toMatchObject({ state: 'draining', hold: { held: true } });
    await drain.cancel();
    drain.startShed({ count: 5, windowMs: 0 });
    await ticks(FIRST_CLOSE_LIMIT_MS / 1_000 + 20, f);
    expect(drain.status()).toMatchObject({ state: 'shedding', hold: { held: true } });
  });

  it('stops at maxHoldMs, all holds together', async () => {
    const f = fleet(); f.addMany(50);
    drain = new ApiProcessDrain(deps(f, takers([peer('api-1', 1)])));
    await drain.startDrain({ windowMs: 0, ignoreLoad: true, maxHoldMs: 20_000 });
    await ticks(PROXY_CONVERGENCE_MS / 1_000 + 21, f);
    expect(drain.status()).toMatchObject({ state: 'idle', lastStop: { limit: 'cumulative', holdReason: 'takers_overloaded' } });
    expect(f.sockets).toHaveLength(50);
  });

  it('force keeps today\'s pacing: no hold, the level-0 safe rate, from the end of the withdrawal', async () => {
    const f = fleet(); f.addMany(20);
    drain = new ApiProcessDrain(deps(f, takers([peer('api-1', 3)])));
    await drain.startDrain({ windowMs: 0, force: true });
    const perTick = await ticks(PROXY_CONVERGENCE_MS / 1_000 + 3, f);
    expect(perTick.slice(0, PROXY_CONVERGENCE_MS / 1_000 - 1).every((n) => n === 0)).toBe(true);
    expect(perTick.slice(PROXY_CONVERGENCE_MS / 1_000)).toEqual([5, 5, 5]);
    expect(drain.status().hold).toBeNull();
  });

  it('a finished drain never returns to serving by itself: a late socket closes without a hold', async () => {
    const f = fleet(); f.addMany(2);
    const t = takers();
    drain = new ApiProcessDrain(deps(f, t));
    await drain.startDrain({ windowMs: 0 });
    await ticks(14, f);
    expect(drain.status()).toMatchObject({ state: 'drained', done: true });
    t.set([peer('api-1', 3)]);
    await ticks(2, f);
    const late = f.add();
    await ticks(2, f);
    expect(late.closedAt).not.toBeNull();
    await ticks(CONTINUOUS_HOLD_LIMIT_MS / 1_000 + 5, f);
    expect(drain.status()).toMatchObject({ state: 'drained', draining: true, lastStop: null });
  });

  it('a read that completes after a cancel is dropped, and does not block the next drain\'s reads', async () => {
    const f = fleet(); f.addMany(5);
    const t = takers();
    let answer!: (peers: PeerLoad[]) => void;
    drain = new ApiProcessDrain(deps(f, t));
    await drain.startDrain({ windowMs: 0 });
    t.read.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await ticks(1, f);
    await drain.cancel();
    t.set([peer('api-1', 2)]);
    await drain.startDrain({ windowMs: 0, ignoreLoad: true });
    await ticks(PROXY_CONVERGENCE_MS / 1_000 + 2, f); // past the withdrawal: the pacer steps
    // The new drain reads for itself: it holds on what it read, not for want of a read.
    expect(drain.status().hold).toMatchObject({ held: true, reason: 'takers_overloaded' });
    answer([peer('api-1', 0)]); // the old drain's read, clear
    await ticks(1, f);
    expect(drain.status().hold).toMatchObject({ held: true, reason: 'takers_overloaded' });
    expect(f.sockets).toHaveLength(5);
  });

  it('a shed holds while this process or another reports a level above 0, and stops at its limit with the rest unshed', async () => {
    const f = fleet(); f.addMany(40);
    const t = takers();
    drain = new ApiProcessDrain(deps(f, t, { wsRatePerSec: 1 })); // 1 a second: this process and api-1
    drain.startShed({ count: 30, windowMs: 0 });
    await ticks(RESUME_DWELL_MS / 1_000 + 2, f);
    expect(f.sockets.length).toBeLessThan(40);
    t.own(2);
    await ticks(2, f);
    const atHold = f.sockets.length;
    expect(drain.status().hold).toMatchObject({ held: true, reason: 'takers_overloaded' });
    await ticks(CONTINUOUS_HOLD_LIMIT_MS / 1_000 + 2, f);
    expect(f.sockets).toHaveLength(atHold);
    expect(drain.status()).toMatchObject({ state: 'idle', draining: false, lastStop: { reason: 'hold_limit', mode: 'shed' } });
    expect(drain.status().shed!.remaining).toBeGreaterThan(0);
  });

  it('a shed whose own level cannot be read holds as on a failed read, and nothing is left unhandled', async () => {
    const f = fleet(); f.addMany(10);
    const t = takers();
    const warn = vi.mocked(console.warn);
    drain = new ApiProcessDrain(deps(f, t, { takers: { read: t.read, ownLevel: () => { throw new Error('admission runtime gone'); } } }));
    drain.startShed({ count: 5, windowMs: 0 });
    await ticks(RESUME_DWELL_MS / 1_000 + 5, f);
    expect(f.sockets).toHaveLength(10);
    expect(drain.status().hold).toMatchObject({ held: true, reason: 'registry_unreadable' });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('reading the other processes\' load failed'))).toBe(true);
  });

  describe('shutdown (SIGTERM)', () => {
    it('sizes the redial hint for the weakest taker at its current level', async () => {
      const f = fleet(); const all = f.addMany(100);
      // Two takers, one at level 2 (scale 0.2): 0.5 × 2 × 10 × 0.2 = 2/s, so 100 sockets → 50 s.
      installApiProcessDrain(deps(f, takers([peer('api-1', 0), peer('api-3', 2)]), { survivors: 2 }));
      expect(await closeAgentSocketsForShutdown(1_000)).toBe(100);
      expect(new Set(all.map((s) => s.hint))).toEqual(new Set([50_000]));
    });

    it('with the registry unreadable, or no taker known, gives the hint of the configured slots, as before (#14773 review)', async () => {
      // 0.5 × 1 survivor × 10/s = 5 a second: 10 sockets fit the 10 s floor, 200 take 40 s.
      const f = fleet(); const all = f.addMany(10);
      const t = takers(); t.fail(true);
      installApiProcessDrain(deps(f, t));
      await closeAgentSocketsForShutdown(1_000);
      expect(new Set(all.map((s) => s.hint))).toEqual(new Set([DRAIN_RECONNECT_WITHIN_MS]));
      __resetApiProcessDrainForTests();
      const g = fleet(); const others = g.addMany(200);
      installApiProcessDrain(deps(g, takers([])));
      await closeAgentSocketsForShutdown(1_000);
      expect(new Set(others.map((s) => s.hint))).toEqual(new Set([40_000]));
      __resetApiProcessDrainForTests();
      const h = fleet(); const rest = h.addMany(10);
      installApiProcessDrain(deps(h, takers([peer('api-1', 0, 'draining')])));
      await closeAgentSocketsForShutdown(1_000);
      expect(new Set(rest.map((s) => s.hint))).toEqual(new Set([DRAIN_RECONNECT_WITHIN_MS]));
    });

    it('keeps the longest hint only when the takers are known and loaded', async () => {
      const f = fleet(); const all = f.addMany(200);
      // One taker at level 3 (scale 0.05): 0.5 × 1 × 10 × 0.05 = 0.25/s → 800 s, capped at the agent's maximum.
      installApiProcessDrain(deps(f, takers([peer('api-1', 3)])));
      await closeAgentSocketsForShutdown(1_000);
      expect(new Set(all.map((s) => s.hint))).toEqual(new Set([DRAIN_MAX_RECONNECT_WITHIN_MS]));
    });

    it('lets a held drain wait for its takers inside the shutdown wait, refuses cancel meanwhile, and never returns to serving', async () => {
      const f = fleet(); f.addMany(30);
      const t = takers();
      const d = installApiProcessDrain(deps(f, t));
      await d.startDrain({ windowMs: 600_000 });
      await ticks(12, f);
      t.set([peer('api-1', 3)]);
      await ticks(2, f);
      const atHold = f.sockets.length;
      const done = closeAgentSocketsForShutdown(CONTINUOUS_HOLD_LIMIT_MS + 60_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await refusal(d.cancel())).toBe('shutting_down');
      expect(await refusal(d.startDrain({ windowMs: 0 }))).toBe('shutting_down');
      expect(() => d.startShed({ count: 1, windowMs: 0 })).toThrow(DrainRefusedError);
      expect(f.sockets).toHaveLength(atHold);
      // The continuous limit ends the wait early; the process stays withdrawn and closes the rest.
      await vi.advanceTimersByTimeAsync(CONTINUOUS_HOLD_LIMIT_MS + 5_000);
      expect(await done).toBe(atHold);
      expect(f.sockets).toHaveLength(0);
      expect(d.isDraining()).toBe(false);
      expect(d.status().state).toBe('shutdown');
    });
  });

  it('without the takers dependency the pacing is today\'s (first close at the end of the withdrawal)', async () => {
    const f = fleet(); f.addMany(5);
    drain = new ApiProcessDrain(deps(f, null));
    await drain.startDrain({ windowMs: 0 });
    const perTick = await ticks(PROXY_CONVERGENCE_MS / 1_000 + 1, f);
    expect(perTick.slice(0, PROXY_CONVERGENCE_MS / 1_000 - 1).every((n) => n === 0)).toBe(true);
    expect(perTick[PROXY_CONVERGENCE_MS / 1_000 - 1]).toBeGreaterThan(0);
    expect(drain.status().hold).toBeNull();
  });
});
