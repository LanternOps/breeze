// apps/api/src/db/poolLane.test.ts
import { describe, expect, it } from 'vitest';
import {
  effectivePoolLane,
  getPoolLaneStore,
  markPoolLaneSettled,
  runWithPoolLane,
  type PoolLaneStore,
} from './poolLane';

describe('pool lane store (#8840)', () => {
  it('no store means background', () => {
    expect(getPoolLaneStore()).toBeUndefined();
    expect(effectivePoolLane(getPoolLaneStore())).toBe('background');
    expect(effectivePoolLane(undefined)).toBe('background');
  });

  it('a settled interactive store is charged as background', () => {
    runWithPoolLane('interactive', () => {
      const store = getPoolLaneStore();
      expect(effectivePoolLane(store)).toBe('interactive');
      markPoolLaneSettled();
      expect(store?.settled).toBe(true);
      expect(effectivePoolLane(store)).toBe('background');
    });
  });

  it('an agent store keeps its lane after it settles', () => {
    runWithPoolLane('agent', () => {
      markPoolLaneSettled();
      const store = getPoolLaneStore();
      expect(store).toMatchObject({ lane: 'agent', settled: true, tenantKey: 'org-1' });
      expect(effectivePoolLane(store)).toBe('agent');
    }, { tenantKey: 'org-1' });
  });

  it('markPoolLaneSettled(store) settles the captured store from outside its ALS scope', async () => {
    let captured: PoolLaneStore | undefined;
    let detachedLane: string | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const detached = runWithPoolLane('interactive', async () => {
      captured = getPoolLaneStore();
      // Fire-and-forget work that outlives the request: it reads the store later.
      await gate;
      detachedLane = effectivePoolLane(getPoolLaneStore());
    });
    expect(getPoolLaneStore()).toBeUndefined();
    markPoolLaneSettled(captured);
    release();
    await detached;
    expect(detachedLane).toBe('background');
    // Outside any scope with no argument: a no-op, never a throw.
    expect(() => markPoolLaneSettled()).not.toThrow();
  });

  it('runWithPoolLane gives each call a fresh store', () => {
    runWithPoolLane('interactive', () => {
      const outer = getPoolLaneStore();
      runWithPoolLane('interactive', () => {
        const inner = getPoolLaneStore();
        expect(inner).not.toBe(outer);
        markPoolLaneSettled();
        expect(inner?.settled).toBe(true);
      }, { unauthenticated: true });
      expect(outer).toMatchObject({ lane: 'interactive', settled: false, unauthenticated: false, tenantKey: null });
    });
    // unauthenticated only means something on the interactive lane.
    runWithPoolLane('agent', () => {
      expect(getPoolLaneStore()?.unauthenticated).toBe(false);
    }, { unauthenticated: true });
  });
});
