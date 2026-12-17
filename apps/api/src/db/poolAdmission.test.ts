// apps/api/src/db/poolAdmission.test.ts
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyPoolSlotSettlement,
  createPoolAdmission,
  DbPoolAdmissionCancelledError,
  getRequestPoolAdmission,
  interactiveReserveFor,
  nestedReserveFor,
  registerRequestPoolAdmission,
  requestPoolReserveWarnings,
  resolvePoolLaneConfig,
  __resetRequestPoolAdmissionForTests,
  type AcquireOptions,
  type PoolLane,
  type PoolSlot,
} from './poolAdmission';
import { DbAccessContextPrologueAbortedError } from './prologueDeadline';

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('nestedReserveFor', () => {
  it('reserves one permit for nested escalations only when the pool can spare it', () => {
    expect(nestedReserveFor(1)).toBe(0);
    expect(nestedReserveFor(2)).toBe(0);
    expect(nestedReserveFor(3)).toBe(1);
    expect(nestedReserveFor(30)).toBe(1);
  });
});

describe('classifyPoolSlotSettlement', () => {
  it('recognises driver connection loss and server-side termination', () => {
    expect(classifyPoolSlotSettlement(Object.assign(new Error('x'), { code: 'CONNECTION_CLOSED' }))).toBe('connection-closed');
    expect(classifyPoolSlotSettlement(Object.assign(new Error('x'), { code: 'CONNECTION_DESTROYED' }))).toBe('connection-closed');
    // pg_terminate_backend: the FATAL can reach the transaction before the socket close does.
    expect(classifyPoolSlotSettlement(Object.assign(new Error('terminating connection'), { code: '57P01' }))).toBe('connection-closed');
    expect(classifyPoolSlotSettlement(Object.assign(new Error('unique'), { code: '23505' }))).toBe('rejected');
    expect(classifyPoolSlotSettlement(new Error('boom'))).toBe('rejected');
    expect(classifyPoolSlotSettlement(undefined)).toBe('rejected');
  });
});

describe('createPoolAdmission', () => {
  it('rejects a permit count that is not a positive integer', () => {
    for (const permits of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createPoolAdmission({ permits })).toThrow(RangeError);
    }
  });

  it('rejects a nested reserve that is negative, fractional, or leaves no top-level permit', () => {
    expect(() => createPoolAdmission({ permits: 3, nestedReserve: -1 })).toThrow(RangeError);
    expect(() => createPoolAdmission({ permits: 3, nestedReserve: 0.5 })).toThrow(RangeError);
    expect(() => createPoolAdmission({ permits: 3, nestedReserve: 3 })).toThrow(RangeError);
    expect(() => createPoolAdmission({ permits: 1, nestedReserve: 1 })).toThrow(RangeError);
  });

  it('accepts the smallest valid shapes, including the derived default for tiny pools', () => {
    expect(createPoolAdmission({ permits: 1 }).snapshot()).toMatchObject({ permits: 1, nestedReserve: 0 });
    expect(createPoolAdmission({ permits: 2 }).snapshot()).toMatchObject({ permits: 2, nestedReserve: 0 });
    expect(createPoolAdmission({ permits: 3, nestedReserve: 2 }).snapshot()).toMatchObject({ permits: 3, nestedReserve: 2 });
  });

  it('grants immediately below the top-level cap and counts in-use', async () => {
    const gate = createPoolAdmission({ permits: 3 });
    const a = await gate.acquire('t');
    const b = await gate.acquire('t');
    expect(gate.snapshot()).toEqual({
      permits: 3,
      nestedReserve: 1,
      interactiveReserve: 0,
      sharedCapacity: 2,
      inUse: 2,
      waiting: 0,
      abandoned: 0,
      effectivePermits: 3,
      lanes: {
        interactive: { inUse: 0, waiting: 0 },
        agent: { inUse: 0, waiting: 0 },
        background: { inUse: 2, waiting: 0 },
      },
    });
    a.release('resolved');
    b.release('resolved');
    expect(gate.snapshot().inUse).toBe(0);
  });

  it('keeps top-level acquirers out of the nested reserve', async () => {
    const gate = createPoolAdmission({ permits: 3 });
    await gate.acquire('t');
    await gate.acquire('t');
    let third: PoolSlot | null = null;
    void gate.acquire('t').then((slot) => { third = slot; });
    await flush();
    expect(third).toBeNull();
    expect(gate.snapshot().waiting).toBe(1);
  });

  it('nested acquirers use the reserve and are served before top-level waiters', async () => {
    const gate = createPoolAdmission({ permits: 3 });
    const parentA = await gate.acquire('parent');
    await gate.acquire('parent');
    const order: string[] = [];
    void gate.acquire('top').then((slot) => { order.push('top'); return slot; });
    const nested = await gate.acquire('nested', { nested: true });
    order.push('nested');
    expect(nested.nested).toBe(true);
    expect(gate.snapshot().inUse).toBe(3);
    nested.release('resolved');
    await flush();
    // The freed permit is the reserve: the top-level waiter still cannot take it.
    expect(order).toEqual(['nested']);
    parentA.release('resolved');
    await flush();
    expect(order).toEqual(['nested', 'top']);
  });

  it('a waiter whose signal aborts leaves the queue and is never granted', async () => {
    const gate = createPoolAdmission({ permits: 1 });
    const holder = await gate.acquire('holder');
    const controller = new AbortController();
    const waiting = gate.acquire('waiter', { signal: controller.signal });
    const assertion = expect(waiting).rejects.toBeInstanceOf(DbPoolAdmissionCancelledError);
    controller.abort();
    await assertion;
    expect(gate.snapshot()).toMatchObject({ inUse: 1, waiting: 0 });
    expect(gate.totals().cancelledWaiters).toBe(1);
    holder.release('resolved');
    expect(gate.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
  });

  it('an already-aborted signal is refused without queueing', async () => {
    const gate = createPoolAdmission({ permits: 1 });
    await gate.acquire('holder');
    const controller = new AbortController();
    controller.abort();
    await expect(gate.acquire('late', { signal: controller.signal })).rejects.toBeInstanceOf(DbPoolAdmissionCancelledError);
    expect(gate.snapshot().waiting).toBe(0);
  });

  it('a granted waiter stops listening, so a later abort cannot cancel its permit', async () => {
    const gate = createPoolAdmission({ permits: 1 });
    const holder = await gate.acquire('holder');
    const controller = new AbortController();
    const waiting = gate.acquire('waiter', { signal: controller.signal });
    holder.release('resolved');
    const slot = await waiting;
    controller.abort();
    await flush();
    expect(slot.released).toBe(false);
    expect(gate.snapshot()).toMatchObject({ inUse: 1, waiting: 0 });
    expect(gate.totals().cancelledWaiters).toBe(0);
  });

  it('removes its abort listener on admission so a shared long-lived signal does not accumulate listeners', async () => {
    const gate = createPoolAdmission({ permits: 1 });
    const holder = await gate.acquire('holder');
    const shared = new AbortController();
    const add = vi.spyOn(shared.signal, 'addEventListener');
    const remove = vi.spyOn(shared.signal, 'removeEventListener');
    const waiting = gate.acquire('waiter', { signal: shared.signal });
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    holder.release('resolved');
    await waiting;
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove.mock.calls[0]?.[1]).toBe(add.mock.calls[0]?.[1]);
  });

  it('does not touch the signal on the immediate-grant fast path', async () => {
    const gate = createPoolAdmission({ permits: 2 });
    const shared = new AbortController();
    const add = vi.spyOn(shared.signal, 'addEventListener');
    await gate.acquire('t', { signal: shared.signal });
    expect(add).not.toHaveBeenCalled();
  });

  it('an abandoned permit is never re-admitted until its transaction settles', async () => {
    const gate = createPoolAdmission({ permits: 1 });
    const slot = await gate.acquire('t');
    const abandonment = expect(slot.abandonment).rejects.toThrow('prologue expired');
    slot.abandon(new Error('prologue expired'));
    await abandonment;
    expect(gate.snapshot()).toMatchObject({ inUse: 1, abandoned: 1, effectivePermits: 0 });
    let next: PoolSlot | null = null;
    void gate.acquire('t').then((granted) => { next = granted; });
    await flush();
    expect(next).toBeNull();
    slot.release('connection-closed');
    await flush();
    expect(next).not.toBeNull();
    expect(gate.snapshot()).toMatchObject({ inUse: 1, abandoned: 0, effectivePermits: 1 });
    expect(gate.totals()).toMatchObject({ abandoned: 1, abandonedReturned: { rollback: 0, 'connection-closed': 1 } });
  });

  it('abandon and release are idempotent', async () => {
    const gate = createPoolAdmission({ permits: 2 });
    const slot = await gate.acquire('t');
    slot.abandon(new Error('a'));
    slot.abandon(new Error('b'));
    slot.release('rejected');
    slot.release('rejected');
    slot.abandon(new Error('after release'));
    expect(gate.snapshot()).toMatchObject({ inUse: 0, abandoned: 0 });
    expect(gate.totals()).toMatchObject({ abandoned: 1, abandonedReturned: { rollback: 1, 'connection-closed': 0 } });
  });

  it('throwIfAbandoned throws the aborted error only once abandoned', async () => {
    const gate = createPoolAdmission({ permits: 2 });
    const slot = await gate.acquire('withDbAccessContext(scope=system)');
    expect(() => slot.throwIfAbandoned()).not.toThrow();
    slot.abandon(new Error('expired'));
    expect(() => slot.throwIfAbandoned()).toThrow(DbAccessContextPrologueAbortedError);
  });

  it('an un-awaited abandonment never becomes an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const gate = createPoolAdmission({ permits: 2 });
      const slot = await gate.acquire('t');
      slot.abandon(new Error('nobody is racing this'));
      await flush();
      await flush();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('request pool admission registry', () => {
  afterEach(() => {
    __resetRequestPoolAdmissionForTests();
  });

  it('is null until the db module registers its gate', () => {
    expect(getRequestPoolAdmission()).toBeNull();
    const gate = createPoolAdmission({ permits: 4 });
    registerRequestPoolAdmission(gate);
    expect(getRequestPoolAdmission()).toBe(gate);
  });
});

describe('waitStats (W08)', () => {
  it('reports the oldest waiter and the p95 grant wait over the last 1.5 s (1.5 admission ticks, #9353)', async () => {
    let nowMs = 0;
    const gate = createPoolAdmission({ permits: 3, nestedReserve: 0, now: () => nowMs });
    const held = [await gate.acquire('a'), await gate.acquire('b'), await gate.acquire('c')];
    // Fast-path grants waited 0 ms.
    expect(gate.waitStats()).toEqual({ oldestWaitMs: 0, grantWaitP95Ms: 0, grantsInWindow: 3 });

    const first = gate.acquire('waiter-1');
    nowMs += 400;
    const second = gate.acquire('waiter-2');
    nowMs += 100;
    expect(gate.waitStats().oldestWaitMs).toBe(500);

    held[0]!.release('resolved');   // grants waiter-1 after 500 ms
    held[1]!.release('resolved');   // grants waiter-2 after 100 ms
    await Promise.all([first, second]);
    // waits [0, 0, 0, 100, 500]: ceil(0.95 * 5) = 5th smallest = 500
    expect(gate.waitStats()).toEqual({ oldestWaitMs: 0, grantWaitP95Ms: 500, grantsInWindow: 5 });

    nowMs += 1_500;
    // 1.5 s after the waiter grants: the t=0 fast-path grants have aged out, the two waiters are on the edge.
    expect(gate.waitStats()).toMatchObject({ grantWaitP95Ms: 500, grantsInWindow: 2 });
    nowMs += 1;
    expect(gate.waitStats()).toEqual({ oldestWaitMs: 0, grantWaitP95Ms: 0, grantsInWindow: 0 });
  });
});

// ---------------------------------------------------------------------------
// #8840 PR-A: lanes and the interactive reserve.
// permits 10 -> N (nested reserve) 1, R (interactive reserve) 2, S (shared) 7.
// ---------------------------------------------------------------------------

type Granted = { slot: PoolSlot | null; label: string };

function track(gate: ReturnType<typeof createPoolAdmission>, label: string, options?: AcquireOptions): Granted {
  const entry: Granted = { slot: null, label };
  void gate.acquire(label, options).then((slot) => { entry.slot = slot; });
  return entry;
}

describe('interactiveReserveFor (#8840)', () => {
  it('interactiveReserveFor sizes the reserve from the permit count', () => {
    const cases: Array<[number, number]> = [[35, 7], [30, 6], [10, 2], [9, 1], [5, 1], [4, 0], [1, 0]];
    for (const [permits, reserve] of cases) {
      expect(interactiveReserveFor(permits), `permits ${permits}`).toBe(reserve);
    }
  });
});

describe('pool lanes (#8840)', () => {
  it('agent and background acquirers never take the interactive reserve', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    expect(gate.snapshot()).toMatchObject({ nestedReserve: 1, interactiveReserve: 2, sharedCapacity: 7 });
    for (let i = 0; i < 7; i += 1) await gate.acquire(`agent-${i}`, { lane: 'agent' });
    const eighthAgent = track(gate, 'agent-7', { lane: 'agent' });
    const background = track(gate, 'background');
    await flush();
    expect(eighthAgent.slot).toBeNull();
    expect(background.slot).toBeNull();
    const a = await gate.acquire('ui-1', { lane: 'interactive' });
    const b = await gate.acquire('ui-2', { lane: 'interactive' });
    expect(a.lane).toBe('interactive');
    expect(b.lane).toBe('interactive');
    expect(gate.snapshot().lanes.interactive.inUse).toBe(2);
    expect(gate.snapshot().lanes).toMatchObject({
      agent: { inUse: 7, waiting: 1 },
      background: { inUse: 0, waiting: 1 },
    });
  });

  it('interactive can use idle shared capacity', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    for (let i = 0; i < 9; i += 1) await gate.acquire(`ui-${i}`, { lane: 'interactive' });
    const tenth = track(gate, 'ui-9', { lane: 'interactive' });
    await flush();
    // The nested reserve is kept.
    expect(tenth.slot).toBeNull();
    expect(gate.snapshot()).toMatchObject({ inUse: 9, waiting: 1 });
  });

  it('a released permit goes to a waiting interactive acquirer before a waiting agent acquirer', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    const held: PoolSlot[] = [];
    for (let i = 0; i < 9; i += 1) held.push(await gate.acquire(`ui-${i}`, { lane: 'interactive' }));
    const agent = track(gate, 'agent', { lane: 'agent' });
    const ui = track(gate, 'ui-late', { lane: 'interactive' });
    await flush();
    held[0]!.release('resolved');
    await flush();
    expect(ui.slot).not.toBeNull();
    expect(agent.slot).toBeNull();
  });

  it('agent-lane nested escalations borrow only the nested reserve, never the interactive reserve', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    for (let i = 0; i < 7; i += 1) await gate.acquire(`agent-${i}`, { lane: 'agent' });
    const firstNested = await gate.acquire('agent-nested-1', { lane: 'agent', nested: true });
    expect(firstNested.lane).toBe('agent');
    const secondNested = track(gate, 'agent-nested-2', { lane: 'agent', nested: true });
    await flush();
    expect(gate.snapshot().inUse).toBe(8);
    expect(secondNested.slot).toBeNull();
    const ui = await gate.acquire('ui', { lane: 'interactive' });
    expect(ui.lane).toBe('interactive');
  });

  it('a nested acquisition is granted from the nested reserve even when its lane is at cap', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    // Shared lane at its cap S, and the whole top-level capacity in use.
    for (let i = 0; i < 7; i += 1) await gate.acquire(`agent-${i}`, { lane: 'agent' });
    for (let i = 0; i < 2; i += 1) await gate.acquire(`ui-${i}`, { lane: 'interactive' });
    expect(gate.snapshot().inUse).toBe(9);
    const nestedAgent = await gate.acquire('agent-nested', { lane: 'agent', nested: true });
    expect(nestedAgent.nested).toBe(true);
    expect(gate.snapshot().inUse).toBe(10);
  });

  it('interactiveReserve 0 restores today\'s single-lane behaviour', async () => {
    const gate = createPoolAdmission({ permits: 4, interactiveReserve: 0 });
    expect(gate.snapshot()).toMatchObject({ nestedReserve: 1, interactiveReserve: 0, sharedCapacity: 3 });
    const held = [
      await gate.acquire('h1', { lane: 'agent' }),
      await gate.acquire('h2', { lane: 'background' }),
      await gate.acquire('h3', { lane: 'interactive' }),
    ];
    const order: string[] = [];
    const arrivals: Array<[string, AcquireOptions]> = [
      ['agent-1', { lane: 'agent' }],
      ['ui-1', { lane: 'interactive' }],
      ['bg-1', { lane: 'background' }],
      ['ui-2', { lane: 'interactive' }],
      ['agent-2', { lane: 'agent' }],
      ['ui-3', { lane: 'interactive', unauthenticated: true }],
    ];
    const slots: PoolSlot[] = [];
    for (const [label, options] of arrivals) {
      void gate.acquire(label, options).then((slot) => { order.push(label); slots.push(slot); });
    }
    await flush();
    expect(order).toEqual([]);
    held.shift()!.release('resolved');
    held.shift()!.release('resolved');
    held.shift()!.release('resolved');
    await flush();
    for (let i = 0; i < 3; i += 1) {
      slots.shift()!.release('resolved');
      await flush();
    }
    expect(order).toEqual(arrivals.map(([label]) => label));

    // The existing "keeps top-level acquirers out of the nested reserve" scenario, unchanged.
    const small = createPoolAdmission({ permits: 3, interactiveReserve: 0 });
    await small.acquire('t', { lane: 'interactive' });
    await small.acquire('t', { lane: 'agent' });
    const third = track(small, 't', { lane: 'interactive' });
    await flush();
    expect(third.slot).toBeNull();
    expect(small.snapshot().waiting).toBe(1);
  });

  it('a sustained interactive queue cannot starve the shared lane', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    const held: PoolSlot[] = [];
    for (let i = 0; i < 9; i += 1) held.push(await gate.acquire(`ui-held-${i}`, { lane: 'interactive' }));
    const order: string[] = [];
    void gate.acquire('agent', { lane: 'agent' }).then((slot) => { order.push('agent'); held.push(slot); });
    for (let i = 0; i < 12; i += 1) {
      void gate.acquire(`ui-${i}`, { lane: 'interactive' }).then((slot) => { order.push(`ui-${i}`); held.push(slot); });
    }
    await flush();
    for (let i = 0; i < 9; i += 1) {
      held.shift()!.release('resolved');
      await flush();
    }
    expect(order).toEqual(['ui-0', 'ui-1', 'ui-2', 'ui-3', 'ui-4', 'ui-5', 'ui-6', 'ui-7', 'agent']);
  });

  it('unauthenticated interactive slots are capped at floor(R/2)', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    const first = await gate.acquire('login-1', { lane: 'interactive', unauthenticated: true });
    expect(first.lane).toBe('interactive');
    const second = track(gate, 'login-2', { lane: 'interactive', unauthenticated: true });
    await flush();
    expect(second.slot).toBeNull();
    const authed = await gate.acquire('ui', { lane: 'interactive' });
    expect(authed.lane).toBe('interactive');
    expect(second.slot).toBeNull();
    first.release('resolved');
    await flush();
    expect(second.slot).not.toBeNull();
  });

  it('the fast path does not jump an eligible queued waiter', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    const held: PoolSlot[] = [];
    for (let i = 0; i < 9; i += 1) held.push(await gate.acquire(`ui-${i}`, { lane: 'interactive' }));
    const queuedUi = track(gate, 'ui-queued', { lane: 'interactive' });
    await flush();
    // Release and acquire in the same turn: the queued waiter is served, the newcomer waits.
    held[0]!.release('resolved');
    const newcomer = track(gate, 'ui-newcomer', { lane: 'interactive' });
    await flush();
    expect(queuedUi.slot).not.toBeNull();
    expect(newcomer.slot).toBeNull();
  });

  it('rejects an interactive reserve that leaves the shared lanes no permit', () => {
    expect(() => createPoolAdmission({ permits: 10, nestedReserve: 1, interactiveReserve: 9 })).toThrow(RangeError);
    expect(() => createPoolAdmission({ permits: 10, nestedReserve: 1, interactiveReserve: -1 })).toThrow(RangeError);
    expect(() => createPoolAdmission({ permits: 10, nestedReserve: 1, interactiveReserve: 1.5 })).toThrow(RangeError);
    expect(createPoolAdmission({ permits: 10, nestedReserve: 1, interactiveReserve: 8 }).snapshot().sharedCapacity).toBe(1);
  });

  it('laneWaitStats reports each lane\'s oldest waiter and grant-wait p95', async () => {
    let nowMs = 0;
    const gate = createPoolAdmission({ permits: 10, now: () => nowMs });
    const held: PoolSlot[] = [];
    for (let i = 0; i < 7; i += 1) held.push(await gate.acquire(`agent-${i}`, { lane: 'agent' }));
    const agent = gate.acquire('agent-late', { lane: 'agent' });
    nowMs += 300;
    expect(gate.laneWaitStats().agent.oldestWaitMs).toBe(300);
    expect(gate.laneWaitStats().interactive).toEqual({ grantWaitP95Ms: 0, oldestWaitMs: 0 });
    held[0]!.release('resolved');
    await agent;
    expect(gate.laneWaitStats().agent).toEqual({ grantWaitP95Ms: 300, oldestWaitMs: 0 });
  });
});

describe('pool lanes: cancellation, abandonment and ordering (#8840)', () => {
  it('an aborted waiter leaves its own lane queue and its lane waiting count, in every queue', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    for (let i = 0; i < 9; i += 1) await gate.acquire(`ui-${i}`, { lane: 'interactive' });
    // The whole pool: the shared parents' nested escalations wait too.
    await gate.acquire('nested-fill', { lane: 'interactive', nested: true });
    const queued: Array<[string, AcquireOptions]> = [
      ['ui', { lane: 'interactive' }],
      ['login', { lane: 'interactive', unauthenticated: true }],
      ['agent', { lane: 'agent' }],
      ['bg', { lane: 'background' }],
      ['nested-agent', { lane: 'agent', nested: true }],
    ];
    const controllers = queued.map(([label, options]) => {
      const controller = new AbortController();
      void gate.acquire(label, { ...options, signal: controller.signal }).catch(() => {});
      return controller;
    });
    await flush();
    expect(gate.snapshot().lanes).toMatchObject({
      interactive: { waiting: 2 },
      agent: { waiting: 2 },
      background: { waiting: 1 },
    });
    for (const controller of controllers) controller.abort();
    await flush();
    expect(gate.snapshot()).toMatchObject({
      waiting: 0,
      lanes: { interactive: { waiting: 0 }, agent: { waiting: 0 }, background: { waiting: 0 } },
    });
    expect(gate.totals().cancelledWaiters).toBe(5);
  });

  it('an abandoned slot keeps its lane counts until it is released', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    const login = await gate.acquire('login', { lane: 'interactive', unauthenticated: true });
    const agents: PoolSlot[] = [];
    for (let i = 0; i < 7; i += 1) agents.push(await gate.acquire(`agent-${i}`, { lane: 'agent' }));
    login.abandon(new Error('prologue expired'));
    agents[0]!.abandon(new Error('prologue expired'));
    const nextLogin = track(gate, 'login-2', { lane: 'interactive', unauthenticated: true });
    const nextAgent = track(gate, 'agent-7', { lane: 'agent' });
    await flush();
    // Still charged: the sub-cap and the shared cap both hold.
    expect(nextLogin.slot).toBeNull();
    expect(nextAgent.slot).toBeNull();
    expect(gate.snapshot().lanes).toMatchObject({ interactive: { inUse: 1 }, agent: { inUse: 7 } });
    login.release('connection-closed');
    agents[0]!.release('rejected');
    await flush();
    expect(nextLogin.slot).not.toBeNull();
    expect(nextAgent.slot).not.toBeNull();
  });

  it('with a reserve of 1, one pre-auth slot may run', async () => {
    const gate = createPoolAdmission({ permits: 6 });
    expect(gate.snapshot().interactiveReserve).toBe(1);
    await gate.acquire('login-1', { lane: 'interactive', unauthenticated: true });
    const second = track(gate, 'login-2', { lane: 'interactive', unauthenticated: true });
    await flush();
    expect(second.slot).toBeNull();
  });

  it('pre-auth and authenticated interactive waiters are served in arrival order when both may go', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    const held: PoolSlot[] = [];
    for (let i = 0; i < 9; i += 1) held.push(await gate.acquire(`agent-or-ui-${i}`, { lane: 'interactive' }));
    const order: string[] = [];
    void gate.acquire('login', { lane: 'interactive', unauthenticated: true }).then((slot) => { order.push('login'); held.push(slot); });
    void gate.acquire('ui', { lane: 'interactive' }).then((slot) => { order.push('ui'); held.push(slot); });
    await flush();
    held.shift()!.release('resolved');
    await flush();
    expect(order).toEqual(['login']);
    held.shift()!.release('resolved');
    await flush();
    expect(order).toEqual(['login', 'ui']);
  });

  it('an interactive-parent escalation passes a shared-parent escalation blocked at S + N', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    for (let i = 0; i < 7; i += 1) await gate.acquire(`agent-${i}`, { lane: 'agent' });
    await gate.acquire('agent-nested-1', { lane: 'agent', nested: true }); // borrows N
    const blocked = track(gate, 'agent-nested-2', { lane: 'agent', nested: true });
    const interactiveNested = track(gate, 'ui-nested', { lane: 'interactive', nested: true });
    await flush();
    expect(blocked.slot).toBeNull();
    expect(interactiveNested.slot).not.toBeNull();
  });

  it('interactive grants with no shared waiter queued do not count toward the starvation streak', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    const held: PoolSlot[] = [];
    for (let i = 0; i < 9; i += 1) held.push(await gate.acquire(`ui-held-${i}`, { lane: 'interactive' }));
    const order: string[] = [];
    const acquire = (label: string, lane: PoolLane) =>
      void gate.acquire(label, { lane }).then((slot) => { order.push(label); held.push(slot); });
    for (let i = 0; i < 20; i += 1) acquire(`ui-${i}`, 'interactive');
    await flush();
    // 9 queued interactive grants, no shared waiter at any of them.
    for (let i = 0; i < 9; i += 1) {
      held.shift()!.release('resolved');
      await flush();
    }
    expect(order).toHaveLength(9);
    // A shared arrival now waits the full 8 interactive grants.
    acquire('agent', 'agent');
    await flush();
    for (let i = 0; i < 9; i += 1) {
      held.shift()!.release('resolved');
      await flush();
    }
    expect(order.slice(9)).toEqual(['ui-9', 'ui-10', 'ui-11', 'ui-12', 'ui-13', 'ui-14', 'ui-15', 'ui-16', 'agent']);
  });
});

describe('pool lanes: nested permits never eat the interactive reserve (#8840)', () => {
  // The field states from review: one permit is free, and only nested work keeps
  // the gate-wide count at P - N.
  it.each([
    { permits: 5, agents: 3, nestedAgents: 1, interactive: 0, unauthenticated: true },
    { permits: 6, agents: 4, nestedAgents: 1, interactive: 0, unauthenticated: true },
    { permits: 10, agents: 7, nestedAgents: 1, interactive: 1, unauthenticated: false },
    { permits: 30, agents: 23, nestedAgents: 1, interactive: 5, unauthenticated: false },
    { permits: 35, agents: 27, nestedAgents: 1, interactive: 6, unauthenticated: false },
  ])('P=$permits: the last reserved permit is granted while a nested agent escalation holds the nested reserve', async (scenario) => {
    const gate = createPoolAdmission({ permits: scenario.permits });
    for (let i = 0; i < scenario.agents; i += 1) await gate.acquire(`agent-${i}`, { lane: 'agent' });
    for (let i = 0; i < scenario.nestedAgents; i += 1) await gate.acquire(`agent-nested-${i}`, { lane: 'agent', nested: true });
    for (let i = 0; i < scenario.interactive; i += 1) await gate.acquire(`ui-${i}`, { lane: 'interactive' });
    expect(gate.snapshot().inUse).toBe(scenario.permits - 1);
    const last = track(gate, 'ui-last', { lane: 'interactive', unauthenticated: scenario.unauthenticated });
    await flush();
    expect(last.slot?.lane).toBe('interactive');
    expect(gate.snapshot().inUse).toBe(scenario.permits);
    // The pool is full: nobody else gets in, nested or not.
    const over = [
      track(gate, 'over-ui', { lane: 'interactive' }),
      track(gate, 'over-nested', { lane: 'interactive', nested: true }),
      track(gate, 'over-agent', { lane: 'agent' }),
    ];
    await flush();
    expect(over.map((entry) => entry.slot)).toEqual([null, null, null]);
  });

  it('a shared waiter still gets its turn when a nested slot is always held and interactive load is sustained', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    await gate.acquire('long-parent', { lane: 'interactive' });
    await gate.acquire('long-nested', { lane: 'interactive', nested: true });
    const held: PoolSlot[] = [];
    for (let i = 0; i < 8; i += 1) held.push(await gate.acquire(`ui-held-${i}`, { lane: 'interactive' }));
    expect(gate.snapshot().inUse).toBe(10);
    const order: string[] = [];
    const acquire = (label: string, lane: PoolLane) =>
      void gate.acquire(label, { lane }).then((slot) => { order.push(label); held.push(slot); });
    acquire('agent', 'agent');
    for (let i = 0; i < 20; i += 1) acquire(`ui-${i}`, 'interactive');
    await flush();
    for (let i = 0; i < 9; i += 1) {
      held.shift()!.release('resolved');
      await flush();
    }
    expect(order).toEqual(['ui-0', 'ui-1', 'ui-2', 'ui-3', 'ui-4', 'ui-5', 'ui-6', 'ui-7', 'agent']);
  });
});

/** mulberry32: a small seeded PRNG, so a failing run can be replayed from its seed. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('pool lanes: randomized load (#8840)', () => {
  interface Job {
    options: AcquireOptions;
    escalates: boolean;
    top: Granted;
    child?: Granted;
    stage: 'top' | 'child' | 'done';
  }

  // Each job holds its permit until its own nested escalation (if any) has been
  // granted and released: the #1105 shape that deadlocks a gate with no reserve.
  it.each([5, 6, 10, 30, 35])('P=%i: every job finishes, the pool is never exceeded and the interactive reserve is never taken', async (permits) => {
    for (let seed = 1; seed <= 12; seed += 1) {
      const random = seeded(seed * 1_000 + permits);
      const gate = createPoolAdmission({ permits });
      const { interactiveReserve: reserve, nestedReserve } = gate.snapshot();
      expect(reserve).toBeGreaterThan(0);
      const jobs: Job[] = [];
      const total = permits * 8;
      let started = 0;
      let finished = 0;
      const check = () => {
        const { inUse, lanes } = gate.snapshot();
        const where = `seed ${seed}, started ${started}, finished ${finished}`;
        expect(inUse, where).toBeLessThanOrEqual(permits);
        expect(lanes.agent.inUse + lanes.background.inUse, where).toBeLessThanOrEqual(permits - reserve);
        const topHeld = jobs.filter((job) => job.top.slot && !job.top.slot.released).length;
        expect(topHeld, where).toBeLessThanOrEqual(permits - nestedReserve);
        // The guarantee: with part of the reserve unused, no signed-in console request waits.
        const waitingConsole = jobs.some((job) =>
          job.options.lane === 'interactive' && !job.options.unauthenticated && !job.top.slot);
        if (waitingConsole) expect(lanes.interactive.inUse, where).toBeGreaterThanOrEqual(reserve);
      };
      while (finished < total) {
        // A job may move when it has been granted what it last asked for.
        const movable = jobs.filter((job) =>
          (job.stage === 'top' && job.top.slot) || (job.stage === 'child' && job.child!.slot));
        if (started < total && (movable.length === 0 || random() < 0.6)) {
          const lane = (['interactive', 'agent', 'agent', 'background'] as const)[Math.floor(random() * 4)]!;
          const options: AcquireOptions = { lane, unauthenticated: lane === 'interactive' && random() < 0.3 };
          started += 1;
          jobs.push({ options, escalates: random() < 0.6, top: track(gate, `job-${started}`, options), stage: 'top' });
        } else {
          const job = movable[Math.floor(random() * movable.length)];
          if (!job) throw new Error(`deadlock at P=${permits}, seed ${seed}: ${JSON.stringify(gate.snapshot())}`);
          if (job.stage === 'top' && job.escalates) {
            job.child = track(gate, 'nested', { lane: job.top.slot!.lane, nested: true });
            job.stage = 'child';
          } else {
            job.child?.slot!.release('resolved');
            job.top.slot!.release('resolved');
            job.stage = 'done';
            finished += 1;
          }
        }
        await flush();
        check();
      }
      expect(gate.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
    }
  }, 60_000);

  // The gate as it was before lanes (#8143): two FIFO queues, nested first.
  function gateBeforeLanes(permits: number, nestedReserve: number) {
    const queues: Record<'nested' | 'top', string[]> = { nested: [], top: [] };
    const order: string[] = [];
    let inUse = 0;
    const drain = () => {
      for (;;) {
        const next = queues.nested.length > 0 && inUse < permits ? queues.nested.shift()
          : queues.top.length > 0 && inUse < permits - nestedReserve ? queues.top.shift()
            : undefined;
        if (next === undefined) return;
        inUse += 1;
        order.push(next);
      }
    };
    return {
      order,
      inUse: () => inUse,
      acquire(label: string, nested: boolean) { queues[nested ? 'nested' : 'top'].push(label); drain(); },
      release() { inUse -= 1; drain(); },
    };
  }

  it.each([5, 6, 10, 30, 35])('P=%i, reserve 0: grant order and capacity equal the gate before lanes', async (permits) => {
    for (let seed = 1; seed <= 12; seed += 1) {
      const random = seeded(seed * 7_919 + permits);
      const gate = createPoolAdmission({ permits, interactiveReserve: 0 });
      const before = gateBeforeLanes(permits, gate.snapshot().nestedReserve);
      const order: string[] = [];
      const held: PoolSlot[] = [];
      const owners = [{}, {}, {}];
      for (let step = 0; step < permits * 20; step += 1) {
        if (held.length === 0 || random() < 0.6) {
          const nested = random() < 0.25;
          const lane = (['interactive', 'agent', 'background'] as const)[Math.floor(random() * 3)]!;
          const label = `${step}:${lane}${nested ? ':nested' : ''}`;
          const parent = nested ? held[Math.floor(random() * held.length)] : undefined;
          void gate.acquire(label, {
            lane, nested, parent, unauthenticated: random() < 0.5, laneOwner: owners[Math.floor(random() * owners.length)],
          }).then((slot) => { order.push(label); held.push(slot); });
          before.acquire(label, nested);
        } else {
          held.splice(Math.floor(random() * held.length), 1)[0]!.release('resolved');
          before.release();
        }
        // Settling a response relabels its queued work; it must not move anyone.
        if (random() < 0.1) gate.demoteLaneOwner(owners[Math.floor(random() * owners.length)]!);
        await flush();
        expect(order, `seed ${seed}, step ${step}`).toEqual(before.order);
        expect(gate.snapshot().inUse).toBe(before.inUse());
      }
    }
  }, 60_000);

  /**
   * Three console requests at P 5, each replacing its one nested escalation as soon
   * as it finishes, so one is always queued; an agent waits from the start. Returns
   * the grant order over `cycles` releases.
   */
  async function renewEscalations(gate: ReturnType<typeof createPoolAdmission>, cycles: number) {
    const order: string[] = [];
    const running: Array<{ parent: PoolSlot; slot: PoolSlot }> = [];
    const parents: PoolSlot[] = [];
    for (let i = 0; i < 3; i += 1) parents.push(await gate.acquire(`parent-${i}`, { lane: 'interactive' }));
    const escalate = (parent: PoolSlot) =>
      void gate.acquire('nested', { lane: 'interactive', nested: true, parent }).then((slot) => {
        order.push('nested');
        running.push({ parent, slot });
      });
    escalate(parents[0]!);
    escalate(parents[1]!);
    await flush();
    expect(gate.snapshot()).toMatchObject({ inUse: 5, waiting: 0 });
    order.length = 0;
    const agents: PoolSlot[] = [];
    void gate.acquire('agent', { lane: 'agent' }).then((slot) => { order.push('agent'); agents.push(slot); });
    escalate(parents[2]!);
    for (let i = 0; i < cycles; i += 1) {
      const done = running.shift()!;
      done.slot.release('resolved');
      await flush();
      escalate(done.parent);
      await flush();
    }
    return { order, agents };
  }

  it('P=5: renewing nested escalations pass a waiting agent at most 8 times, and then go on', async () => {
    const { order, agents } = await renewEscalations(createPoolAdmission({ permits: 5 }), 12);
    expect(agents).toMatchObject([{ lane: 'agent', nested: false }]);
    const nested = (count: number) => Array.from({ length: count }, () => 'nested');
    expect(order).toEqual([...nested(8), 'agent', ...nested(3)]);
  });

  it('P=5, reserve 0: renewing nested escalations are granted exactly as before lanes', async () => {
    const { order } = await renewEscalations(createPoolAdmission({ permits: 5, interactiveReserve: 0 }), 40);
    const before = gateBeforeLanes(5, 1);
    for (let i = 0; i < 3; i += 1) before.acquire('parent', false);
    for (let i = 0; i < 2; i += 1) before.acquire('nested', true);
    before.order.length = 0;
    before.acquire('agent', false);
    before.acquire('nested', true);
    for (let i = 0; i < 40; i += 1) {
      before.release();
      before.acquire('nested', true);
    }
    expect(order).toEqual(before.order);
  });

  // P - N - 1 console parents hold their permits and renew a nested escalation for
  // as long as any agent or background job is unfinished: the load never stops by
  // itself, so an unbounded bypass fails here instead of ending with the load.
  it.each([5, 6, 10, 30, 35])('P=%i: every waiter is granted while nested escalations renew without end', async (permits) => {
    for (let seed = 1; seed <= 12; seed += 1) {
      const random = seeded(seed * 6_101 + permits);
      const gate = createPoolAdmission({ permits });
      const { interactiveReserve: reserve, nestedReserve, sharedCapacity } = gate.snapshot();
      const all: Granted[] = [];
      const ask = (label: string, options: AcquireOptions): Granted => {
        const entry = track(gate, label, options);
        all.push(entry);
        return entry;
      };
      const renewers: Array<{ top: Granted; child?: Granted }> = [];
      for (let i = 0; i < permits - nestedReserve - 1; i += 1) renewers.push({ top: ask('renewer', { lane: 'interactive' }) });
      await flush();
      const escalate = (renewer: { top: Granted; child?: Granted }) => {
        renewer.child = ask('renewed', { lane: 'interactive', nested: true, parent: renewer.top.slot! });
      };
      renewers.forEach(escalate);
      await flush();

      const jobs: Job[] = [];
      const total = permits * 3;
      const shared = (job: Job) => job.options.lane !== 'interactive';
      const sharedLeft = () => jobs.length < total || jobs.some((job) => shared(job) && job.stage !== 'done');
      let passed = 0;
      for (let step = 0; ; step += 1) {
        const where = `P=${permits}, seed ${seed}, step ${step}: ${JSON.stringify(gate.snapshot())}`;
        if (step > total * permits * 40) throw new Error(`starved, ${where}`);
        const renewing = sharedLeft();
        const grantedBefore = new Set(all.filter((entry) => entry.slot));
        const actions: Array<() => void> = [];
        for (const renewer of renewers) {
          if (renewer.child?.slot) {
            actions.push(() => {
              renewer.child!.slot!.release('resolved');
              renewer.child = undefined;
              if (renewing) escalate(renewer);
              else renewer.top.slot!.release('resolved');
            });
          }
        }
        for (const job of jobs) {
          if (job.stage === 'top' && job.top.slot) {
            actions.push(() => {
              if (job.escalates) {
                job.child = ask('nested', { lane: job.top.slot!.lane, nested: true, parent: job.top.slot! });
                job.stage = 'child';
              } else {
                job.top.slot!.release('resolved');
                job.stage = 'done';
              }
            });
          } else if (job.stage === 'child' && job.child!.slot) {
            actions.push(() => {
              job.child!.slot!.release('resolved');
              job.top.slot!.release('resolved');
              job.stage = 'done';
            });
          }
        }
        if (jobs.length < total && random() < 0.3) {
          const lane = (['interactive', 'agent', 'agent', 'background'] as const)[Math.floor(random() * 4)]!;
          jobs.push({ options: { lane }, escalates: random() < 0.6, top: ask('job', { lane }), stage: 'top' });
        } else if (actions.length > 0) {
          actions[Math.floor(random() * actions.length)]!();
        } else if (jobs.length === total) {
          break;
        }
        await flush();

        const held = all.flatMap((entry) => (entry.slot && !entry.slot.released ? [entry.slot] : []));
        const topHeld = held.filter((slot) => !slot.nested).length;
        const { inUse, lanes } = gate.snapshot();
        const sharedHeld = lanes.agent.inUse + lanes.background.inUse;
        expect(inUse, where).toBe(held.length);
        expect(inUse, where).toBeLessThanOrEqual(permits);
        expect(topHeld, where).toBeLessThanOrEqual(permits - nestedReserve);
        expect(sharedHeld, where).toBeLessThanOrEqual(permits - reserve);
        // Interactive grants made past a shared waiter that could have gone instead.
        const granted = all.flatMap((entry) => (entry.slot && !grantedBefore.has(entry) ? [entry.slot] : []));
        const sharedReady = topHeld < permits - nestedReserve && sharedHeld < sharedCapacity
          && jobs.some((job) => shared(job) && !job.top.slot);
        if (!sharedReady || granted.some((slot) => !slot.nested && slot.lane !== 'interactive')) passed = 0;
        else passed += granted.filter((slot) => slot.lane === 'interactive').length;
        expect(passed, where).toBeLessThanOrEqual(8);
      }
      const end = `P=${permits}, seed ${seed}: ${JSON.stringify(gate.snapshot())}`;
      expect(all.every((entry) => entry.slot), `stalled, ${end}`).toBe(true);
      expect(gate.snapshot(), end).toMatchObject({ inUse: 0, waiting: 0 });
    }
  }, 60_000);
});

describe('pool lanes: queued work that outlives its response (#8840)', () => {
  /** P 10 with all 9 top-level permits held by live console work. */
  async function fullGate() {
    const gate = createPoolAdmission({ permits: 10 });
    const held: PoolSlot[] = [];
    for (let i = 0; i < 9; i += 1) held.push(await gate.acquire(`ui-held-${i}`, { lane: 'interactive' }));
    const order: string[] = [];
    const granted: PoolSlot[] = [];
    const acquire = (label: string, options: AcquireOptions) =>
      void gate.acquire(label, options).then((slot) => { order.push(label); granted.push(slot); });
    const releaseOne = async () => {
      held.shift()!.release('resolved');
      await flush();
    };
    return { gate, order, granted, acquire, releaseOne };
  }

  it('moves the owner\'s queued interactive waiters to the shared queue as background, in arrival order', async () => {
    const { gate, order, granted, acquire, releaseOne } = await fullGate();
    const settled = {};
    const live = {};
    acquire('bg-1', { lane: 'background' });
    acquire('detached-audit', { lane: 'interactive', laneOwner: settled });
    acquire('agent-2', { lane: 'agent' });
    acquire('detached-login-audit', { lane: 'interactive', unauthenticated: true, laneOwner: settled });
    acquire('agent-3', { lane: 'agent' });
    acquire('live-ui', { lane: 'interactive', laneOwner: live });
    await flush();

    gate.demoteLaneOwner(settled);
    await flush();
    expect(order).toEqual([]);
    expect(gate.snapshot()).toMatchObject({
      waiting: 6,
      lanes: { interactive: { waiting: 1 }, background: { waiting: 3 }, agent: { waiting: 2 } },
    });

    for (let i = 0; i < 6; i += 1) await releaseOne();
    expect(order).toEqual(['live-ui', 'bg-1', 'detached-audit', 'agent-2', 'detached-login-audit', 'agent-3']);
    expect(granted.map((slot) => slot.lane)).toEqual(['interactive', 'background', 'background', 'agent', 'background', 'agent']);
  });

  it('does not hand a demoted waiter the reserve while the shared lane is full', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    for (let i = 0; i < 7; i += 1) await gate.acquire(`agent-${i}`, { lane: 'agent' });
    await gate.acquire('login', { lane: 'interactive', unauthenticated: true });
    const owner = {};
    // Sub-capped, so it waits although a reserved permit is free.
    const detached = track(gate, 'login-audit', { lane: 'interactive', unauthenticated: true, laneOwner: owner });
    await flush();
    gate.demoteLaneOwner(owner);
    await flush();
    expect(detached.slot).toBeNull();
    const ui = track(gate, 'ui', { lane: 'interactive' });
    await flush();
    expect(ui.slot).not.toBeNull();
  });

  it('serves a demoted waiter at once when the shared lane has room', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    await gate.acquire('login', { lane: 'interactive', unauthenticated: true });
    const owner = {};
    const detached = track(gate, 'login-audit', { lane: 'interactive', unauthenticated: true, laneOwner: owner });
    await flush();
    expect(detached.slot).toBeNull();
    gate.demoteLaneOwner(owner);
    await flush();
    expect(detached.slot?.lane).toBe('background');
  });

  it('leaves nested work of the same owner on its live parent\'s lane', async () => {
    const { gate, acquire, releaseOne } = await fullGate();
    const owner = {};
    await releaseOne();
    const parent = await gate.acquire('parent', { lane: 'interactive', laneOwner: owner });
    await gate.acquire('nested-held', { lane: 'interactive', nested: true });
    acquire('nested', { lane: 'interactive', nested: true, parent });
    await flush();
    gate.demoteLaneOwner(owner);
    expect(gate.snapshot().lanes).toMatchObject({ interactive: { waiting: 1 }, background: { waiting: 0 } });
  });

  it('a demoted waiter whose acquire budget expires leaves the shared queue and its counts', async () => {
    const { gate, order, acquire, releaseOne } = await fullGate();
    const owner = {};
    const controller = new AbortController();
    void gate.acquire('detached', { lane: 'interactive', laneOwner: owner, signal: controller.signal }).catch(() => {});
    acquire('agent', { lane: 'agent' });
    await flush();
    gate.demoteLaneOwner(owner);
    controller.abort();
    await flush();
    expect(gate.snapshot()).toMatchObject({
      waiting: 1,
      lanes: { interactive: { waiting: 0 }, background: { waiting: 0 }, agent: { waiting: 1 } },
    });
    expect(gate.totals().cancelledWaiters).toBe(1);
    await releaseOne();
    expect(order).toEqual(['agent']);
  });
});

describe('pool lanes: orphaned nested waiters (#8840)', () => {
  /**
   * The review's sequence at P 5 (N 1, R 1, S 3). Three agents, one nested agent
   * and an interactive bulk request hold every permit. The request fired two audit
   * writes it does not await, and a live console request waits.
   */
  async function bulkRequest() {
    const gate = createPoolAdmission({ permits: 5 });
    const agents: PoolSlot[] = [];
    for (let i = 0; i < 3; i += 1) agents.push(await gate.acquire(`agent-${i}`, { lane: 'agent' }));
    const agentNested = await gate.acquire('agent-nested', { lane: 'agent', nested: true, parent: agents[0] });
    const response = {};
    const parent = await gate.acquire('bulk', { lane: 'interactive', laneOwner: response });
    const nested = { lane: 'interactive', nested: true, parent } as const;
    const auditOne = track(gate, 'audit-1', nested);
    const auditTwo = track(gate, 'audit-2', nested);
    const consoleRequest = track(gate, 'console', { lane: 'interactive', laneOwner: {} });
    await flush();
    expect(gate.snapshot()).toMatchObject({ inUse: 5, waiting: 3, lanes: { interactive: { waiting: 3 } } });
    return { gate, agents, agentNested, response, parent, auditOne, auditTwo, consoleRequest };
  }

  it('P=5, parent released, then response settled: the live console goes before the second audit', async () => {
    const { gate, agents, response, parent, auditOne, auditTwo, consoleRequest } = await bulkRequest();
    parent.release('resolved');
    await flush();
    // Granted while the response was live: the accepted race.
    expect(auditOne.slot?.lane).toBe('interactive');
    gate.demoteLaneOwner(response);
    expect(gate.snapshot().lanes).toMatchObject({ interactive: { waiting: 1 }, background: { waiting: 1 } });
    auditOne.slot!.release('resolved');
    await flush();
    expect(consoleRequest.slot?.lane).toBe('interactive');
    expect(auditTwo.slot).toBeNull();
    // It runs as ordinary shared work, on a top-level permit.
    agents[1]!.release('resolved');
    await flush();
    expect(auditTwo.slot).toBeNull(); // shared occupancy 3 = S: one agent nested, two agents
    agents[2]!.release('resolved');
    await flush();
    expect(auditTwo.slot).toMatchObject({ lane: 'background', nested: false });
  });

  it('P=5, response settled, then parent released: both audits wait behind the live console', async () => {
    const { gate, agents, agentNested, response, parent, auditOne, auditTwo, consoleRequest } = await bulkRequest();
    gate.demoteLaneOwner(response);
    // The parent still runs, and may be waiting for them.
    expect(gate.snapshot().lanes).toMatchObject({ interactive: { waiting: 3 }, background: { waiting: 0 } });
    parent.release('resolved');
    await flush();
    expect(consoleRequest.slot?.lane).toBe('interactive');
    expect([auditOne.slot, auditTwo.slot]).toEqual([null, null]);
    expect(gate.snapshot().lanes).toMatchObject({ interactive: { inUse: 1, waiting: 0 }, background: { waiting: 2 } });
    for (const slot of [...agents, agentNested]) slot.release('resolved');
    await flush();
    expect(auditOne.slot?.lane).toBe('background');
    expect(auditTwo.slot?.lane).toBe('background');
    for (const entry of [auditOne, auditTwo, consoleRequest]) entry.slot!.release('resolved');
    expect(gate.snapshot()).toMatchObject({
      inUse: 0,
      waiting: 0,
      lanes: { interactive: { inUse: 0, waiting: 0 }, agent: { inUse: 0, waiting: 0 }, background: { inUse: 0, waiting: 0 } },
    });
  });

  it('keeps the lane while the response is live, although the parent has released', async () => {
    const { gate, parent, auditOne } = await bulkRequest();
    parent.release('resolved');
    await flush();
    auditOne.slot!.release('resolved');
    await flush();
    expect(gate.snapshot().lanes.background.waiting).toBe(0);
  });

  it('keeps the lane while any ancestor still holds a permit: it may be waiting for this waiter', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    const response = {};
    const root = await gate.acquire('root', { lane: 'interactive', laneOwner: response });
    for (let i = 0; i < 8; i += 1) await gate.acquire(`ui-${i}`, { lane: 'interactive' });
    const middle = await gate.acquire('middle', { lane: 'interactive', nested: true, parent: root });
    const console1 = track(gate, 'console', { lane: 'interactive' });
    const leaf = track(gate, 'leaf', { lane: 'interactive', nested: true, parent: middle });
    const leafTwo = track(gate, 'leaf-2', { lane: 'interactive', nested: true, parent: middle });
    await flush();
    gate.demoteLaneOwner(response);
    middle.release('resolved');
    await flush();
    expect(leaf.slot).toMatchObject({ lane: 'interactive', nested: true });
    expect(gate.snapshot().lanes.background.waiting).toBe(0);
    // The root goes too: the one still queued has nobody waiting for it.
    root.release('resolved');
    await flush();
    expect(console1.slot?.lane).toBe('interactive');
    expect(leafTwo.slot).toBeNull();
    expect(gate.snapshot().lanes.background.waiting).toBe(1);
  });

  it('a reclassified waiter whose acquire budget expires leaves the shared queue and its counts', async () => {
    const { gate, response, parent } = await bulkRequest();
    const controller = new AbortController();
    void gate.acquire('audit-3', { lane: 'interactive', nested: true, parent, signal: controller.signal }).catch(() => {});
    gate.demoteLaneOwner(response);
    parent.release('resolved');
    expect(gate.snapshot().lanes.background.waiting).toBe(3);
    controller.abort();
    expect(gate.snapshot()).toMatchObject({ waiting: 2, lanes: { background: { waiting: 2 } } });
  });

  // Requests that await one child and fire others, with the parent release and the
  // response settlement in random order.
  it.each([5, 6, 10, 30, 35])('P=%i: no awaited escalation stalls and no permit is lost when orphans are reclassified at random', async (permits) => {
    let reclassified = 0;
    for (let seed = 1; seed <= 12; seed += 1) {
      const random = seeded(seed * 4_241 + permits);
      const gate = createPoolAdmission({ permits });
      const { interactiveReserve: reserve, nestedReserve } = gate.snapshot();
      interface Request { owner: object; settled: boolean; top: Granted; awaited?: Granted; done: boolean }
      const requests: Request[] = [];
      const loose: Granted[] = [];
      const total = permits * 6;
      for (let step = 0; ; step += 1) {
        const where = `P=${permits}, seed ${seed}, step ${step}`;
        const actions: Array<() => void> = [];
        for (const request of requests) {
          if (!request.settled && request.top.slot) {
            actions.push(() => { request.settled = true; gate.demoteLaneOwner(request.owner); });
          }
          const slot = request.top.slot;
          if (!slot || request.done) continue;
          const nested = { lane: slot.lane, nested: true, parent: slot };
          if (!request.awaited) {
            actions.push(() => {
              const fire = () => {
                for (let i = Math.floor(random() * 3); i > 0; i -= 1) loose.push(track(gate, 'fired', nested));
              };
              fire();
              request.awaited = track(gate, 'awaited', nested);
              fire(); // behind the awaited one, so these can outlive the request in the queue
            });
          } else if (request.awaited.slot) {
            actions.push(() => {
              request.awaited!.slot!.release('resolved');
              slot.release('resolved');
              request.done = true;
            });
          }
        }
        for (const entry of loose) {
          if (entry.slot && !entry.slot.released) actions.push(() => entry.slot!.release('resolved'));
        }
        if (requests.length < total && (actions.length === 0 || random() < 0.4)) {
          const lane = (['interactive', 'interactive', 'agent', 'background'] as const)[Math.floor(random() * 4)]!;
          const owner = {};
          requests.push({ owner, settled: false, top: track(gate, 'top', { lane, laneOwner: owner }), done: false });
        } else if (actions.length > 0) {
          actions[Math.floor(random() * actions.length)]!();
        } else {
          break;
        }
        await flush();
        const held = [...requests.flatMap((request) => [request.top, request.awaited]), ...loose]
          .flatMap((entry) => (entry?.slot && !entry.slot.released ? [entry.slot] : []));
        const { inUse, lanes } = gate.snapshot();
        expect(inUse, where).toBe(held.length);
        expect(inUse, where).toBeLessThanOrEqual(permits);
        expect(held.filter((slot) => !slot.nested).length, where).toBeLessThanOrEqual(permits - nestedReserve);
        expect(lanes.agent.inUse + lanes.background.inUse, where).toBeLessThanOrEqual(permits - reserve);
        expect(lanes.interactive.inUse, where).toBe(held.filter((slot) => slot.lane === 'interactive').length);
      }
      expect(requests.length, `seed ${seed}: ${JSON.stringify(gate.snapshot())}`).toBe(total);
      expect(requests.every((request) => request.done), `deadlock, seed ${seed}: ${JSON.stringify(gate.snapshot())}`).toBe(true);
      expect(gate.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
      reclassified += loose.filter((entry) => entry.slot && !entry.slot.nested).length;
    }
    expect(reclassified).toBeGreaterThan(0); // or the run exercised nothing
  }, 60_000);
});

describe('pool lanes: anti-starvation streak after a cancel (#8840)', () => {
  it('starts again when the last shared waiter leaves, so the next shared arrival has no head start', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    const held: PoolSlot[] = [];
    for (let i = 0; i < 9; i += 1) held.push(await gate.acquire(`ui-held-${i}`, { lane: 'interactive' }));
    const order: string[] = [];
    const acquire = (label: string, lane: PoolLane) =>
      void gate.acquire(label, { lane }).then((slot) => { order.push(label); held.push(slot); });
    const controller = new AbortController();
    void gate.acquire('agent-leaves', { lane: 'agent', signal: controller.signal }).catch(() => {});
    for (let i = 0; i < 20; i += 1) acquire(`ui-${i}`, 'interactive');
    await flush();
    const releaseOne = async () => {
      held.shift()!.release('resolved');
      await flush();
    };
    for (let i = 0; i < 8; i += 1) await releaseOne(); // the streak is at its limit
    controller.abort();
    await flush();
    acquire('agent', 'agent');
    await flush();
    for (let i = 0; i < 9; i += 1) await releaseOne();
    expect(order.slice(8)).toEqual(['ui-8', 'ui-9', 'ui-10', 'ui-11', 'ui-12', 'ui-13', 'ui-14', 'ui-15', 'agent']);
  });
});

describe('resolvePoolLaneConfig (#8840)', () => {
  it('resolvePoolLaneConfig: \'\' and garbage fall back to the default with a warning naming DB_POOL_INTERACTIVE_RESERVE; \'0\' is honoured', () => {
    expect(resolvePoolLaneConfig({}, 35, 1)).toEqual({ interactiveReserve: 7, warnings: [] });
    expect(resolvePoolLaneConfig({ DB_POOL_INTERACTIVE_RESERVE: '' }, 35, 1)).toEqual({ interactiveReserve: 7, warnings: [] });
    for (const raw of ['abc', '-1', '2.5', '34', '1e3']) {
      const resolved = resolvePoolLaneConfig({ DB_POOL_INTERACTIVE_RESERVE: raw }, 35, 1);
      expect(resolved.interactiveReserve, raw).toBe(7);
      expect(resolved.warnings).toHaveLength(1);
      expect(resolved.warnings[0]).toContain('DB_POOL_INTERACTIVE_RESERVE');
    }
    expect(resolvePoolLaneConfig({ DB_POOL_INTERACTIVE_RESERVE: '0' }, 35, 1)).toEqual({ interactiveReserve: 0, warnings: [] });
    expect(resolvePoolLaneConfig({ DB_POOL_INTERACTIVE_RESERVE: ' 12 ' }, 35, 1)).toEqual({ interactiveReserve: 12, warnings: [] });
    // The largest legal value leaves the shared lanes one permit.
    expect(resolvePoolLaneConfig({ DB_POOL_INTERACTIVE_RESERVE: '33' }, 35, 1).interactiveReserve).toBe(33);
  });

  it('a worker-role process keeps no interactive reserve: it serves no console traffic', () => {
    expect(resolvePoolLaneConfig({ BREEZE_ROLE: 'worker' }, 35, 1)).toEqual({ interactiveReserve: 0, warnings: [] });
    const explicit = resolvePoolLaneConfig({ BREEZE_ROLE: ' Worker ', DB_POOL_INTERACTIVE_RESERVE: '5' }, 35, 1);
    expect(explicit.interactiveReserve).toBe(0);
    expect(explicit.warnings[0]).toContain('DB_POOL_INTERACTIVE_RESERVE');
    expect(resolvePoolLaneConfig({ BREEZE_ROLE: 'api' }, 35, 1).interactiveReserve).toBe(7);
    expect(resolvePoolLaneConfig({ BREEZE_ROLE: 'all' }, 35, 1).interactiveReserve).toBe(7);
  });
});

describe('requestPoolReserveWarnings (#13656 W5p)', () => {
  function warningsFor(env: NodeJS.ProcessEnv, permits: number): string[] {
    const nestedReserve = nestedReserveFor(permits);
    const { interactiveReserve } = resolvePoolLaneConfig(env, permits, nestedReserve);
    return requestPoolReserveWarnings({ env, permits, nestedReserve, interactiveReserve });
  }
  const smallPool = (lines: string[]) => lines.filter((l) => l.includes('console-serving process'));

  it('a non-worker process with DB_POOL_MAX below 10 warns that the pre-auth cap is 1 and R is below 2', () => {
    for (const role of [undefined, 'api', 'all']) {
      const lines = smallPool(warningsFor(role ? { BREEZE_ROLE: role } : {}, 9));
      expect(lines, `role ${role ?? '(unset)'}`).toHaveLength(1);
      expect(lines[0]).toContain('DB_POOL_MAX=9');
      expect(lines[0]).toContain('pre-auth cap 1');
      expect(lines[0]).toMatch(/interactive reserve 1\b/);
      expect(lines[0]).toContain('reserve is below 2');
      expect(lines[0]).toContain('below 10');
    }
  });

  it('a worker with P below 10 does not warn', () => {
    expect(warningsFor({ BREEZE_ROLE: 'worker' }, 9)).toEqual([]);
    expect(warningsFor({ BREEZE_ROLE: ' Worker ' }, 5)).toEqual([]);
  });

  it('warns on P below 10 even when an explicit reserve is 2 or more', () => {
    const lines = smallPool(warningsFor({ DB_POOL_INTERACTIVE_RESERVE: '3' }, 9));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('below 10');
    expect(lines[0]).not.toContain('reserve is below 2');
  });

  it('warns when an explicit reserve gives R below 2 on a pool of 10 or more', () => {
    const lines = smallPool(warningsFor({ DB_POOL_INTERACTIVE_RESERVE: '1' }, 15));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('interactive reserve 1');
    expect(lines[0]).not.toContain('below 10');
  });

  it('is silent at the default pool size and at P = 10', () => {
    expect(warningsFor({}, 30)).toEqual([]);
    expect(warningsFor({ BREEZE_ROLE: 'api' }, 10)).toEqual([]);
  });

  it('R = 0 keeps its own warning and does not claim a pre-auth cap of 1 (R = 0 removes the cap)', () => {
    const tiny = warningsFor({}, 4);
    expect(tiny.some((l) => l.includes('leaves no interactive reserve'))).toBe(true);
    expect(smallPool(tiny)).toEqual([]);
    const killSwitch = warningsFor({ DB_POOL_INTERACTIVE_RESERVE: '0' }, 9);
    expect(killSwitch.some((l) => l.includes('kill switch'))).toBe(true);
    expect(smallPool(killSwitch)).toEqual([]);
  });

  it('keeps the nested-reserve warning for pools below 3', () => {
    expect(warningsFor({}, 2).some((l) => l.includes('no nested-escalation reserve'))).toBe(true);
  });
});

describe('scripts/check-db-connection-budget.mjs mirrors the lane rule (#13656 W5p)', () => {
  it('computes the same nested reserve, default reserve and effective reserve as the API', async () => {
    const scriptUrl = new URL('../../../../scripts/check-db-connection-budget.mjs', import.meta.url).href;
    const script = (await import(scriptUrl)) as {
      nestedReserveFor: (p: number) => number;
      interactiveReserveFor: (p: number) => number;
      effectiveInteractiveReserve: (p: number, raw: string, role: string) => { reserve: number };
    };
    for (let permits = 1; permits <= 80; permits += 1) {
      expect(script.nestedReserveFor(permits), `nested P=${permits}`).toBe(nestedReserveFor(permits));
      expect(script.interactiveReserveFor(permits), `default P=${permits}`).toBe(interactiveReserveFor(permits));
      for (const raw of ['', '0', '1', '2', '3', '7', String(permits - 2), String(permits), 'x', '-1', ' 4 ']) {
        for (const role of ['api', 'all', 'worker']) {
          const api = resolvePoolLaneConfig({ DB_POOL_INTERACTIVE_RESERVE: raw, BREEZE_ROLE: role }, permits, nestedReserveFor(permits));
          expect(script.effectiveInteractiveReserve(permits, raw, role).reserve, `P=${permits} raw=${raw} role=${role}`)
            .toBe(api.interactiveReserve);
        }
      }
    }
  });
});
