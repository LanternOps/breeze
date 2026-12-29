import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {} }));

import { commandsBehindOlder, holdBehindOlder } from './commandOlderInFlight';
import { COMMAND_RECONCILE_POLICY_REGISTRY, TYPES_DELIVERED_IN_ORDER, typesDeliveredInOrder } from './commandReconcilePolicy';

const ORDERED = [
  'apply_browser_policy', 'peripheral_policy_sync', 'peripheral_policy_sync_v2', 'schedule_reboot', 'set_auto_update', 'set_log_level',
];

// What the rule holds and for how long: commandOlderInFlight.integration.test.ts.
describe('the types the order rule is for', () => {
  const types = Object.keys(COMMAND_RECONCILE_POLICY_REGISTRY);

  // Each one more waits up to 45 s and a heartbeat behind a lost command: too long for a script or anything a person waits for.
  it('are those the agent keeps the last command of', () => {
    expect(types.filter((type) => typesDeliveredInOrder(type).length > 0).sort()).toEqual(ORDERED);
    expect([...TYPES_DELIVERED_IN_ORDER].sort()).toEqual(ORDERED);
  });

  it('every other type, and one nobody classified, costs no statement', async () => {
    const reader = { select: vi.fn(() => { throw new Error('a statement'); }) };
    const others = [...types.filter((type) => !ORDERED.includes(type)), 'a_new_type'].map((type, i) => ({ id: `command-${i}`, type }));
    expect(others.length).toBeGreaterThan(100);
    expect(holdBehindOlder(reader as never, others, new Date())).toBeUndefined();
    expect(await commandsBehindOlder(reader as never, others, { now: new Date() })).toEqual(new Set());
    expect(reader.select).not.toHaveBeenCalled();
  });
});
