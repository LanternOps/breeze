import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * A device's elevation-capture setting is decided by the `pam` link of the
 * winning assignment among active policies. So every service write that adds
 * or removes an assignment, changes its precedence, moves a policy into or out
 * of the active set, or deletes it, changes that setting on devices when the
 * policy carries a `pam` link (own or inherited). Each one judges the caller's
 * authority itself: pam.manage_policy with MFA. A caller that passes no
 * authority is refused, and a policy with no `pam` link needs nothing extra.
 */

// The order of the row locks is checked against Postgres (configPolicyChangeLockOrder.integration.test.ts).
vi.mock('./configPolicyRowLock', () => ({ lockConfigPolicies: vi.fn(async () => undefined) }));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  getCurrentDbAccessContext: vi.fn(() => undefined),
  runAfterDbContextExit: vi.fn(),
  runAfterDbContextCommit: vi.fn(),
}));

vi.mock('./peripheralLinkReconcileTrigger', () => ({
  capturePeripheralLinkDeleteScope: vi.fn(async () => null),
  schedulePeripheralLinkReconcile: vi.fn(),
}));

import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../db/schema';
import {
  assignPolicy,
  deleteConfigPolicy,
  unassignPolicy,
  updateAssignment,
  updateConfigPolicy,
} from './configurationPolicy';
import { codeAuthorityFor, type ConfigPolicyCodeAuthority } from './configPolicyCodeAuthoring';

const ORG = '11111111-1111-4111-8111-111111111111';
const POLICY = '33333333-3333-4333-8333-333333333333';
const SITE = '55555555-5555-4555-8555-555555555555';
const ASSIGNMENT = '66666666-6666-4666-8666-666666666666';
const PAM_LINK = { id: 'c1111111-1111-4111-8111-111111111111', configPolicyId: POLICY, featureType: 'pam' };

const auth: any = {
  scope: 'organization', orgId: ORG, partnerId: null, accessibleOrgIds: [ORG],
  canAccessOrg: (o: string) => o === ORG, orgCondition: () => undefined, user: { id: 'user-1' },
  token: { mfa: true },
};

/** The authority a session with these permissions and MFA state carries. */
function authority(perms: Array<{ resource: string; action: string }>, mfa = true): ConfigPolicyCodeAuthority {
  return codeAuthorityFor(
    { ...auth, token: { mfa } },
    { permissions: perms, partnerId: null, orgId: ORG, roleId: 'r', scope: 'organization' } as any,
  );
}
const WRITE = [{ resource: 'devices', action: 'write' }];
const WRITE_AND_PAM = [...WRITE, { resource: 'pam', action: 'manage_policy' }];

let tables: Map<unknown, unknown[][]>;
const writes: { insert: unknown[]; update: unknown[]; delete: unknown[] } = { insert: [], update: [], delete: [] };

function rowsFor(table: unknown): unknown[] {
  const sets = tables.get(table);
  if (!sets || sets.length === 0) return [];
  return sets.length > 1 ? sets.shift()! : sets[0]!;
}

function fakeExecutor(): any {
  return {
    select: vi.fn(() => {
      let table: unknown;
      const chain: any = {};
      chain.from = vi.fn((t: unknown) => { table = t; return chain; });
      chain.innerJoin = vi.fn(() => chain);
      chain.where = vi.fn(() => {
        const rows = rowsFor(table);
        const result: any = Promise.resolve(rows);
        // updateAssignment reads its row with .limit(1).for('update').
        result.limit = vi.fn(() => Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) }));
        result.for = vi.fn(() => Promise.resolve(rows));
        return result;
      });
      return chain;
    }),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((values: unknown) => {
        writes.insert.push({ table, values });
        const returning = vi.fn().mockResolvedValue([{ id: ASSIGNMENT, ...(values as object) }]);
        return { onConflictDoNothing: vi.fn(() => ({ returning })), returning };
      }),
    })),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((values: unknown) => ({
        where: vi.fn(() => {
          writes.update.push({ table, values });
          return { returning: vi.fn().mockResolvedValue([{ id: POLICY, level: 'site', targetId: SITE, ...(values as object) }]) };
        }),
      })),
    })),
    delete: vi.fn((table: unknown) => ({
      where: vi.fn(() => {
        writes.delete.push({ table });
        const result: any = Promise.resolve([]);
        result.returning = vi.fn().mockResolvedValue([{ id: table === configurationPolicies ? POLICY : ASSIGNMENT, orgId: ORG, level: 'site', targetId: SITE, name: 'P' }]);
        return result;
      }),
    })),
  };
}

let executor: any;
const policyRow = (status: string) => ({ id: POLICY, orgId: ORG, partnerId: null, parentPolicyId: null, status, name: 'P' });
const assignmentRow = { id: ASSIGNMENT, configPolicyId: POLICY, level: 'site', targetId: SITE, priority: 5, roleFilter: null, osFilter: null };

/** The policy carries a `pam` link of its own (or not). */
function carriesPam(yes: boolean) {
  tables.set(configPolicyFeatureLinks, [yes ? [PAM_LINK] : []]);
}

beforeEach(() => {
  vi.clearAllMocks();
  tables = new Map();
  writes.insert = []; writes.update = []; writes.delete = [];
  // No code-running links: only the PAM reading decides in this file.
  tables.set(configPolicyEffectiveFeatureLinks, [[]]);
  tables.set(configurationPolicies, [[policyRow('active')]]);
  executor = fakeExecutor();
  for (const key of ['select', 'insert', 'update', 'delete'] as const) {
    vi.mocked(db[key]).mockImplementation(executor[key]);
  }
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(executor));
});

const writesTo = (kind: 'insert' | 'update' | 'delete', table: unknown) =>
  writes[kind].filter((w: any) => w.table === table);

describe('assignPolicy', () => {
  it('refuses a policy carrying PAM settings without pam.manage_policy, without MFA, and with no authority at all', async () => {
    carriesPam(true);
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1', undefined, undefined, db, { codeAuthority: authority(WRITE) }))
      .rejects.toMatchObject({ status: 403, code: 'PAM_MANAGE_POLICY_REQUIRED' });
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1', undefined, undefined, db, { codeAuthority: authority(WRITE_AND_PAM, false) }))
      .rejects.toMatchObject({ status: 403, code: 'MFA_REQUIRED' });
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1'))
      .rejects.toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(writesTo('insert', configPolicyAssignments)).toHaveLength(0);
  });

  it('assigns it for pam.manage_policy with MFA', async () => {
    carriesPam(true);
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1', undefined, undefined, db, { codeAuthority: authority(WRITE_AND_PAM) }))
      .resolves.toMatchObject({ id: ASSIGNMENT });
  });

  it('a policy with no PAM settings needs nothing extra', async () => {
    carriesPam(false);
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1')).resolves.toMatchObject({ id: ASSIGNMENT });
  });
});

describe('updateAssignment', () => {
  it('refuses a precedence change on a policy carrying PAM settings without pam.manage_policy, raised or lowered', async () => {
    carriesPam(true);
    tables.set(configPolicyAssignments, [[assignmentRow]]);
    await expect(updateAssignment(ASSIGNMENT, POLICY, { priority: 1 }, db, { codeAuthority: authority(WRITE) }))
      .rejects.toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    await expect(updateAssignment(ASSIGNMENT, POLICY, { priority: 9 }, db, { codeAuthority: authority(WRITE) }))
      .rejects.toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(writesTo('update', configPolicyAssignments)).toHaveLength(0);
  });

  it('writes it for pam.manage_policy with MFA; a policy with no PAM settings needs nothing extra', async () => {
    carriesPam(true);
    tables.set(configPolicyAssignments, [[assignmentRow]]);
    await expect(updateAssignment(ASSIGNMENT, POLICY, { priority: 9 }, db, { codeAuthority: authority(WRITE_AND_PAM) }))
      .resolves.toMatchObject({ changed: true });
    carriesPam(false);
    await expect(updateAssignment(ASSIGNMENT, POLICY, { priority: 9 }, db)).resolves.toMatchObject({ changed: true });
  });
});

describe('unassignPolicy', () => {
  it('refuses removing an assignment of a policy carrying PAM settings without pam.manage_policy or with no authority', async () => {
    carriesPam(true);
    await expect(unassignPolicy(ASSIGNMENT, POLICY, { codeAuthority: authority(WRITE) }))
      .rejects.toMatchObject({ status: 403, code: 'PAM_MANAGE_POLICY_REQUIRED' });
    await expect(unassignPolicy(ASSIGNMENT, POLICY, { codeAuthority: authority(WRITE_AND_PAM, false) }))
      .rejects.toMatchObject({ code: 'MFA_REQUIRED' });
    await expect(unassignPolicy(ASSIGNMENT, POLICY)).rejects.toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(writesTo('delete', configPolicyAssignments)).toHaveLength(0);
  });

  it('removes it for pam.manage_policy with MFA; a policy with no PAM settings needs nothing extra', async () => {
    carriesPam(true);
    await expect(unassignPolicy(ASSIGNMENT, POLICY, { codeAuthority: authority(WRITE_AND_PAM) })).resolves.toMatchObject({ id: ASSIGNMENT });
    carriesPam(false);
    await expect(unassignPolicy(ASSIGNMENT, POLICY)).resolves.toMatchObject({ id: ASSIGNMENT });
    expect(writesTo('delete', configPolicyAssignments)).toHaveLength(2);
  });
});

describe('updateConfigPolicy status', () => {
  it.each(['inactive', 'archived'] as const)('refuses taking an active policy carrying PAM settings to %s without pam.manage_policy', async (status) => {
    carriesPam(true);
    await expect(updateConfigPolicy(POLICY, { status }, auth, db, { codeAuthority: authority(WRITE) }))
      .rejects.toMatchObject({ status: 403, code: 'PAM_MANAGE_POLICY_REQUIRED' });
    await expect(updateConfigPolicy(POLICY, { status }, auth)).rejects.toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(writesTo('update', configurationPolicies)).toHaveLength(0);
  });

  it('refuses activating a policy carrying PAM settings without pam.manage_policy', async () => {
    carriesPam(true);
    tables.set(configurationPolicies, [[policyRow('inactive')]]);
    await expect(updateConfigPolicy(POLICY, { status: 'active' }, auth, db, { codeAuthority: authority(WRITE) }))
      .rejects.toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(writesTo('update', configurationPolicies)).toHaveLength(0);
  });

  it('deactivates it for pam.manage_policy with MFA', async () => {
    carriesPam(true);
    await expect(updateConfigPolicy(POLICY, { status: 'inactive' }, auth, db, { codeAuthority: authority(WRITE_AND_PAM) }))
      .resolves.toMatchObject({ status: 'inactive' });
  });

  it('a rename, or a move between two inactive states, is not gated', async () => {
    carriesPam(true);
    await expect(updateConfigPolicy(POLICY, { name: 'Renamed' }, auth)).resolves.toBeTruthy();
    tables.set(configurationPolicies, [[policyRow('inactive')]]);
    await expect(updateConfigPolicy(POLICY, { status: 'archived' }, auth)).resolves.toBeTruthy();
  });

  it('a policy with no PAM settings deactivates with no extra authority', async () => {
    carriesPam(false);
    await expect(updateConfigPolicy(POLICY, { status: 'inactive' }, auth)).resolves.toMatchObject({ status: 'inactive' });
  });
});

describe('deleteConfigPolicy', () => {
  it('refuses deleting a policy carrying PAM settings without pam.manage_policy or with no authority', async () => {
    carriesPam(true);
    tables.set(configurationPolicies, [[policyRow('active')], [], [policyRow('active')]]);
    await expect(deleteConfigPolicy(POLICY, auth, { codeAuthority: authority(WRITE) }))
      .rejects.toMatchObject({ status: 403, code: 'PAM_MANAGE_POLICY_REQUIRED' });
    tables.set(configurationPolicies, [[policyRow('active')], [], [policyRow('active')]]);
    await expect(deleteConfigPolicy(POLICY, auth)).rejects.toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(writesTo('delete', configurationPolicies)).toHaveLength(0);
  });

  it('deletes it for pam.manage_policy with MFA; a policy with no PAM settings needs nothing extra', async () => {
    carriesPam(true);
    tables.set(configurationPolicies, [[policyRow('active')], [], [policyRow('active')]]);
    await expect(deleteConfigPolicy(POLICY, auth, { codeAuthority: authority(WRITE_AND_PAM) })).resolves.toMatchObject({ id: POLICY });
    carriesPam(false);
    tables.set(configurationPolicies, [[policyRow('active')], [], [policyRow('active')]]);
    await expect(deleteConfigPolicy(POLICY, auth)).resolves.toMatchObject({ id: POLICY });
    expect(writesTo('delete', configurationPolicies)).toHaveLength(2);
  });
});
