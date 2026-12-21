/**
 * The pure parts of keep removing / stop removing (#8959 W4a). The database
 * behaviour (the Default Blocklist write, the lock, the cancel, RLS) is in
 * __tests__/integration/softwareKeepRemoving.integration.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {},
  withDbTransaction: vi.fn(),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_c: unknown, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../jobs/softwareComplianceWorker', () => ({ scheduleSoftwareComplianceCheck: vi.fn() }));
vi.mock('./softwareInventoryPolicy', () => ({ writeInventoryDefaultLists: vi.fn() }));
vi.mock('./commandCancelPropagation', () => ({ cancelDeviceCommands: vi.fn() }));

import { keepRemovingTitleRefusal, planRuleFlags } from './softwareKeepRemoving';

describe('keepRemovingTitleRefusal', () => {
  it('refuses a wildcard name KEEP_REMOVING_WILDCARD', () => {
    expect(keepRemovingTitleRefusal([{ name: 'Fine', vendor: null }, { name: 'Bad*Name', vendor: null }]))
      .toMatchObject({ status: 400, body: { code: 'KEEP_REMOVING_WILDCARD' } });
  });
  it('refuses a protected title with the queue\'s code', () => {
    expect(keepRemovingTitleRefusal([{ name: 'Breeze Agent', vendor: 'Breeze' }]))
      .toMatchObject({ status: 400, body: { code: 'SOFTWARE_REMOVAL_PROTECTED_TITLE' } });
  });
  it('accepts ordinary titles', () => {
    expect(keepRemovingTitleRefusal([{ name: 'Example Toolbar', vendor: 'Example' }])).toBeNull();
  });
});

describe('planRuleFlags', () => {
  const rules = {
    software: [
      { name: 'Example Toolbar', vendor: 'Example' },
      { name: 'Example*' },
      { name: 'Other', autoRemove: true },
    ],
    allowUnknown: false,
  };

  it('sets autoRemove on the title\'s own literal rule only, never on a wildcard pattern', () => {
    const plan = planRuleFlags(rules, [{ name: 'example toolbar', vendor: 'EXAMPLE' }], true);
    expect(plan.changed).toEqual([{ name: 'example toolbar', vendor: 'EXAMPLE' }]);
    expect(plan.rules.software).toEqual([
      { name: 'Example Toolbar', vendor: 'Example', autoRemove: true },
      { name: 'Example*' },
      { name: 'Other', autoRemove: true },
    ]);
    expect(plan.rules.allowUnknown).toBe(false);
  });

  it('a title already flagged is unchanged', () => {
    expect(planRuleFlags(rules, [{ name: 'Other', vendor: null }], true).changed).toEqual([]);
  });

  it('clearing removes the key and keeps the rule', () => {
    const plan = planRuleFlags(rules, [{ name: 'Other', vendor: null }], false);
    expect(plan.changed).toHaveLength(1);
    expect(plan.rules.software[2]).toEqual({ name: 'Other' });
  });

  it('does not mutate its input', () => {
    planRuleFlags(rules, [{ name: 'Example Toolbar', vendor: 'Example' }], true);
    expect(rules.software[0]).toEqual({ name: 'Example Toolbar', vendor: 'Example' });
  });
});
