/**
 * The engine imports the device facts, and a fact family may import what the
 * engine shares: none of these modules may need another before it is loaded,
 * whichever is loaded first. Nothing of the facts is mocked here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACT_KEYS } from '@breeze/shared';

vi.mock('../db', () => ({ db: {} }));

const FIRST: Record<string, () => Promise<unknown>> = {
  filterSqlBase: () => import('./filterSqlBase'),
  filterFieldCatalog: () => import('./filterFieldCatalog'),
  filterEngine: () => import('./filterEngine'),
  deviceFacts: () => import('./deviceFacts'),
  'deviceFacts/security': () => import('./deviceFacts/security'),
  projections: () => import('./deviceListQuery/projections'),
  'projections/securityStatus': () => import('./deviceListQuery/projections/securityStatus'),
  'projections/securityStatusListFields': () => import('./deviceListQuery/projections/securityStatusListFields'),
  'projections/securityStatusValues': () => import('./deviceListQuery/projections/securityStatusValues'),
  'deviceListQuery/filter': () => import('./deviceListQuery/filter'),
};

describe('the engine and the device facts load in any order', () => {
  beforeEach(() => { vi.resetModules(); });

  it.each(Object.keys(FIRST))('%s first', async (name) => {
    await FIRST[name]!();
    const engine = await import('./filterEngine');
    const base = await import('./filterSqlBase');
    expect(engine.FilterValueError).toBe(base.FilterValueError);
    expect(engine.jsTrimSql).toBe(base.jsTrimSql);
    expect(DEVICE_FACT_KEYS.every(engine.isExecutionRefusedFilterField)).toBe(true);
    for (const load of Object.values(FIRST)) await expect(load()).resolves.toBeDefined();
  }, 60_000); // Each order loads the real modules anew.
});
