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
    agents[0]!.release('rollback');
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
