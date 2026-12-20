import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiProcessDrain,
  DRAIN_RECONNECT_WITHIN_MS,
  PROXY_CONVERGENCE_MS,
  type DrainableSocket,
} from './apiProcessDrain';

/** A fake agent socket: what the controller sees of routes/agentWs.ts. */
interface FakeSocket extends DrainableSocket {
  closedAt: number | null;
  hint: number | null;
}

function fleet() {
  const sockets: FakeSocket[] = [];
  let seq = 0;
  const add = (opts: { agentId?: string; holdsSessions?: boolean; open?: boolean; closeFails?: () => boolean } = {}): FakeSocket => {
    const key = `conn-${++seq}`;
    const s: FakeSocket = {
      key,
      agentId: opts.agentId ?? `agent-${seq}`,
      holdsSessions: opts.holdsSessions ?? false,
      closedAt: null,
      hint: null,
      drain(reconnectWithinMs: number) {
        if (opts.closeFails?.()) return { hinted: false, closed: false };
        // The socket leaves the process's map when it closes, as onClose does.
        s.closedAt = Date.now();
        sockets.splice(sockets.indexOf(s), 1);
        if (opts.open === false) return { hinted: false, closed: true };
        s.hint = reconnectWithinMs;
        return { hinted: true, closed: true };
      },
    };
    sockets.push(s);
    return s;
  };
  return { sockets, add };
}

function controller(f: ReturnType<typeof fleet>, opts: { survivors?: number; wsRatePerSec?: number; pending?: () => number; sockets?: () => DrainableSocket[] } = {}) {
  return new ApiProcessDrain({
    sockets: opts.sockets ?? (() => [...f.sockets]),
    survivors: opts.survivors ?? 1,
    wsRatePerSec: opts.wsRatePerSec ?? 10,
    pendingTeardown: opts.pending ?? (() => 0),
    random: () => 0.5,
  });
}

/** Advance one tick at a time and record how many sockets each tick closed. */
async function ticks(n: number, f: ReturnType<typeof fleet>): Promise<number[]> {
  const perTick: number[] = [];
  for (let i = 0; i < n; i++) {
    const before = f.sockets.length;
    await vi.advanceTimersByTimeAsync(1_000);
    perTick.push(before - f.sockets.length);
  }
  return perTick;
}

describe('ApiProcessDrain', () => {
  let drain: ApiProcessDrain | null = null;
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => { drain?.stop(); drain = null; vi.useRealTimers(); });

  it('withdraws serving at once and closes nothing until the proxy has had two checks', async () => {
    const f = fleet();
    for (let i = 0; i < 20; i++) f.add();
    drain = controller(f);
    expect(drain.isDraining()).toBe(false);
    const { started } = drain.startDrain({ windowMs: 0 }); // as fast as the safe rate allows
    expect(started).toBe(true);
    expect(drain.isDraining()).toBe(true);
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS - 1);
    expect(f.sockets).toHaveLength(20);
    expect(drain.status().state).toBe('withdrawing');
    await vi.advanceTimersByTimeAsync(1_001);
    expect(f.sockets.length).toBeLessThan(20);
  });

  it('spreads the closes over the window when the survivors can take them', async () => {
    const f = fleet();
    for (let i = 0; i < 100; i++) f.add();
    drain = controller(f); // safe rate 0.5 x 1 x 10 = 5/s
    drain.startDrain({ windowMs: 50_000 });
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS);
    const perTick = await ticks(50, f); // to the end of the window
    expect(Math.max(...perTick)).toBeLessThanOrEqual(2); // 100 over 50 s, not 5/s
    expect(Math.min(...perTick.slice(0, 45))).toBeGreaterThanOrEqual(1); // spread, not front-loaded
    expect(f.sockets).toHaveLength(0);
    expect(drain.status()).toMatchObject({ state: 'drained', sockets: 0, closed: 100, hinted: 100, done: true });
  });

  it('spreads a few sockets over the whole window instead of closing one a tick', async () => {
    const f = fleet();
    const three = Array.from({ length: 3 }, () => f.add());
    drain = controller(f);
    drain.startDrain({ windowMs: 21_000 });
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS + 22_000);
    const at = three.map((s) => s.closedAt! - PROXY_CONVERGENCE_MS).sort((a, b) => a - b);
    expect(f.sockets).toHaveLength(0);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(5_000);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(5_000);
  });

  it('never closes faster than half the survivors\' accept rate, overrunning the window instead', async () => {
    const f = fleet();
    for (let i = 0; i < 300; i++) f.add();
    drain = controller(f, { survivors: 2, wsRatePerSec: 10 }); // 10/s
    drain.startDrain({ windowMs: 10_000 });
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS);
    const perTick = await ticks(35, f);
    expect(Math.max(...perTick)).toBe(10);
    expect(f.sockets).toHaveLength(0);
    expect(perTick.slice(0, 29).reduce((a, b) => a + b, 0)).toBe(290); // still closing past the 10 s window
  });

  it('paces a fractional safe rate across ticks', async () => {
    const f = fleet();
    for (let i = 0; i < 3; i++) f.add();
    drain = controller(f, { survivors: 1, wsRatePerSec: 0.5 }); // 0.25/s: one close every 4 s
    drain.startDrain({ windowMs: 0 });
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS);
    expect(f.sockets).toHaveLength(2); // the first batch goes as closing starts
    const perTick = await ticks(12, f);
    expect(Math.max(...perTick)).toBe(1);
    expect(f.sockets).toHaveLength(0);
    expect(perTick.filter((n) => n === 1).length).toBe(2);
    const firstGap = perTick.indexOf(1, perTick.indexOf(1) + 1) - perTick.indexOf(1);
    expect(firstGap).toBe(4);
  });

  it('sends every paced socket the drain hint and closes one whose write failed all the same', async () => {
    const f = fleet();
    const ok = f.add();
    const notOpen = f.add({ open: false });
    drain = controller(f);
    drain.startDrain({ windowMs: 0 });
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS + 5_000);
    expect(ok.hint).toBe(DRAIN_RECONNECT_WITHIN_MS);
    expect(notOpen.closedAt).not.toBeNull();
    expect(notOpen.hint).toBeNull();
    expect(drain.status()).toMatchObject({ closed: 2, hinted: 1 });
  });

  it('closes the agents that hold remote sessions here last', async () => {
    const f = fleet();
    const withSessions = f.add({ holdsSessions: true });
    const others = Array.from({ length: 9 }, () => f.add());
    drain = controller(f, { wsRatePerSec: 2 }); // one close a second
    drain.startDrain({ windowMs: 0 });
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS + 12_000);
    expect(f.sockets).toHaveLength(0);
    expect(withSessions.closedAt!).toBeGreaterThan(Math.max(...others.map((s) => s.closedAt!)));
  });

  it('accepts and later drains a socket that arrives during the drain, and reports done only when teardown has settled', async () => {
    const f = fleet();
    f.add();
    let pending = 2;
    drain = controller(f, { pending: () => pending });
    drain.startDrain({ windowMs: 0 });
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS + 2_000);
    expect(f.sockets).toHaveLength(0);
    expect(drain.status()).toMatchObject({ sockets: 0, pendingTeardown: 2, done: false });
    const late = f.add();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(late.closedAt).not.toBeNull();
    pending = 0;
    expect(drain.status().done).toBe(true);
  });

  it('is idempotent: a second drain request reports the drain already running', async () => {
    const f = fleet();
    f.add();
    drain = controller(f);
    expect(drain.startDrain({ windowMs: 5_000 }).started).toBe(true);
    expect(drain.startDrain({ windowMs: 600_000 }).started).toBe(false);
    expect(drain.status().windowMs).toBe(5_000);
  });

  it('refuses to drain when no other process is configured', () => {
    const f = fleet();
    drain = controller(f, { survivors: 0 });
    expect(() => drain!.startDrain({ windowMs: 5_000 })).toThrow(/no other API process/);
    expect(drain.isDraining()).toBe(false);
  });

  it('sheds a count of the sockets it held when asked, once each, and keeps serving', async () => {
    const f = fleet();
    const original = Array.from({ length: 10 }, (_, i) => f.add({ agentId: `a${i}` }));
    drain = controller(f, { survivors: 1, wsRatePerSec: 10 }); // shed: all 2 slots take returners, 10/s
    expect(drain.startShed({ count: 6, windowMs: 3_000 }).started).toBe(true);
    expect(drain.isDraining()).toBe(false);
    // Returners on this process and newcomers are never shed in this pass.
    await vi.advanceTimersByTimeAsync(1_000);
    const shedSoFar = original.filter((s) => s.closedAt !== null);
    for (const s of shedSoFar) f.add({ agentId: s.agentId });
    f.add({ agentId: 'newcomer' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(original.filter((s) => s.closedAt !== null)).toHaveLength(6);
    expect(f.sockets).toHaveLength(4 + shedSoFar.length + 1);
    expect(drain.status()).toMatchObject({ state: 'idle', closed: 6 });
  });

  it('refuses a shed while draining, and a drain takes over a shed', async () => {
    const f = fleet();
    for (let i = 0; i < 10; i++) f.add();
    drain = controller(f);
    drain.startShed({ count: 2, windowMs: 60_000 });
    expect(drain.startShed({ count: 5, windowMs: 1_000 })).toMatchObject({ started: false, status: { windowMs: 60_000, shed: { requested: 2 } } });
    drain.startDrain({ windowMs: 5_000 });
    expect(drain.isDraining()).toBe(true);
    expect(drain.status()).toMatchObject({ state: 'withdrawing', shed: null });
    expect(() => drain!.startShed({ count: 1, windowMs: 1_000 })).toThrow(/draining/);
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS + 10_000);
    expect(f.sockets).toHaveLength(0);
  });

  it('closes everything at once at shutdown, with a window the survivors can absorb, and every late arrival after it', async () => {
    const f = fleet();
    const first = Array.from({ length: 50 }, () => f.add());
    drain = controller(f); // 5/s: 50 sockets need 10 s
    expect(drain.closeAllForShutdown()).toBe(50);
    expect(f.sockets).toHaveLength(0);
    expect(new Set(first.map((s) => s.hint))).toEqual(new Set([10_000]));
    const many = fleet();
    const fleet400 = Array.from({ length: 400 }, () => many.add());
    const d2 = controller(many);
    d2.closeAllForShutdown();
    d2.stop();
    expect(many.sockets).toHaveLength(0);
    // 400 at 5/s: their redials are spread over 80 s.
    expect(new Set(fleet400.map((s) => s.hint))).toEqual(new Set([80_000]));
    const late = f.add();
    await vi.advanceTimersByTimeAsync(300);
    expect(late.closedAt).not.toBeNull();
  });

  it('closes nothing and starts no timer until asked', async () => {
    const f = fleet();
    f.add();
    drain = controller(f);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.sockets).toHaveLength(1);
  });
});

describe('ApiProcessDrain: edges (#14262 review)', () => {
  let drain: ApiProcessDrain | null = null;
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => { drain?.stop(); drain = null; vi.useRealTimers(); });

  it('sheds at half the rate of every process, its own included: one survivor at 10/s gives 10 a tick', async () => {
    const f = fleet();
    for (let i = 0; i < 300; i++) f.add();
    drain = controller(f, { survivors: 1, wsRatePerSec: 10 });
    drain.startShed({ count: 300, windowMs: 0 });
    expect(drain.status().safeRatePerSec).toBe(10);
    const perTick = await ticks(5, f);
    expect(perTick).toEqual([10, 10, 10, 10, 10]);
  });

  it('clamps a shed to the sockets it holds, and a shed of nothing changes nothing, the last report included', async () => {
    const f = fleet();
    for (let i = 0; i < 3; i++) f.add();
    drain = controller(f);
    drain.startShed({ count: 50.7, windowMs: 0 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(drain.status()).toMatchObject({ state: 'idle', closed: 3, shed: { requested: 3, closed: 3, remaining: 0 } });
    expect(vi.getTimerCount()).toBe(0);
    expect(drain.startShed({ count: 0, windowMs: 1_000 }).started).toBe(false);
    expect(drain.status()).toMatchObject({ closed: 3, shed: { requested: 3, closed: 3 } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a shed that ended short when the sockets it was to close went away by themselves', async () => {
    const f = fleet();
    const a = f.add();
    f.add();
    drain = controller(f, { wsRatePerSec: 0.5 }); // one close every 2 s with both processes taking
    drain.startShed({ count: 2, windowMs: 0 });
    f.sockets.splice(f.sockets.indexOf(a), 1); // the agent left on its own
    await vi.advanceTimersByTimeAsync(10_000);
    expect(drain.status()).toMatchObject({ state: 'idle', shed: { requested: 2, closed: 1, remaining: 1 } });
  });

  it('an empty process is done once the proxy withdrawal is over, not before', async () => {
    const f = fleet();
    drain = controller(f);
    drain.startDrain({ windowMs: 0 });
    expect(drain.status()).toMatchObject({ state: 'withdrawing', sockets: 0, done: false });
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS + 1_000);
    expect(drain.status()).toMatchObject({ state: 'drained', done: true });
  });

  it('a close that fails is counted, not reported closed, and tried again; a shed keeps it in its snapshot', async () => {
    const f = fleet();
    let fail = true;
    const stuck = f.add({ closeFails: () => fail });
    drain = controller(f);
    drain.startShed({ count: 1, windowMs: 0 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(stuck.closedAt).toBeNull();
    expect(drain.status()).toMatchObject({ state: 'shedding', closed: 0, shed: { remaining: 1 } });
    expect(drain.status().closeFailures).toBeGreaterThanOrEqual(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stuck.closedAt).not.toBeNull();
    expect(drain.status()).toMatchObject({ state: 'idle', closed: 1, shed: { remaining: 0 } });
  });

  it('a tick that throws is counted and the next one runs', async () => {
    const f = fleet();
    f.add();
    let throwOnce = true;
    drain = controller(f, {
      sockets: () => {
        if (throwOnce && Date.now() >= PROXY_CONVERGENCE_MS) { throwOnce = false; throw new Error('boom'); }
        return [...f.sockets];
      },
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    drain.startDrain({ windowMs: 1_000 });
    await vi.advanceTimersByTimeAsync(PROXY_CONVERGENCE_MS + 3_000);
    expect(drain.status()).toMatchObject({ tickFailures: 1, state: 'drained', closed: 1 });
    errorSpy.mockRestore();
  });

  it('a shutdown during the withdrawal closes everything at once; the drain closes nothing after it, and no new drain or shed starts', async () => {
    const f = fleet();
    for (let i = 0; i < 5; i++) f.add();
    const modes: string[] = [];
    drain = new ApiProcessDrain({
      sockets: () => [...f.sockets], survivors: 1, wsRatePerSec: 10, pendingTeardown: () => 0,
      onClosed: (mode) => { modes.push(mode); },
    });
    drain.startDrain({ windowMs: 60_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(drain.closeAllForShutdown()).toBe(5);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(modes).toEqual(['shutdown', 'shutdown', 'shutdown', 'shutdown', 'shutdown']);
    expect(() => drain!.startDrain({ windowMs: 1_000 })).toThrow(/shutting down/);
    expect(() => drain!.startShed({ count: 1, windowMs: 1_000 })).toThrow(/shutting down/);
  });
});
