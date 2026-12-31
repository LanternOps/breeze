import { beforeEach, expect, it, vi } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
const mocks = vi.hoisted(() => ({ transaction: vi.fn(), outside: vi.fn(), system: vi.fn(), lockPolicies: vi.fn() }));
// The order of the row locks is checked against Postgres (configPolicyChangeLockOrder.integration.test.ts).
vi.mock('./configPolicyRowLock', () => ({ lockConfigPolicies: mocks.lockPolicies }));
vi.mock('../db', () => ({
  db: { transaction: mocks.transaction },
  runOutsideDbContext: mocks.outside,
  withSystemDbAccessContext: mocks.system,
}));
const judge = vi.hoisted(() => ({ handoff: vi.fn(), pam: vi.fn() }));
vi.mock('./configPolicyCodeAuthoring', async (importOriginal) => ({
  ...await importOriginal<typeof import('./configPolicyCodeAuthoring')>(),
  assertCodeHandoffAllowed: judge.handoff,
}));
vi.mock('./configPolicyPamLink', async (importOriginal) => ({
  ...await importOriginal<typeof import('./configPolicyPamLink')>(),
  assertPamInEffectChangeAuthorized: judge.pam,
}));
import { ConfigPolicyCodeAuthoringError } from './configPolicyCodeAuthoring';
import { PamLinkWriteError } from './configPolicyPamLink';
import { deleteDeviceGroup, DeviceGroupDeleteError, groupDeleteAuthorityRefusal } from './deviceGroupDelete';

const codeAuthority = { scriptsExecute: false, canAccessOrg: () => false };

const GROUP = '10000000-0000-4000-8000-000000000001';
const PARTNER = '20000000-0000-4000-8000-000000000001';
const dialect = new PgDialect();
beforeEach(() => {
  vi.resetAllMocks();
  mocks.outside.mockImplementation((fn) => fn());
  mocks.system.mockImplementation((fn) => fn());
});

it('locks partner group FOR UPDATE, then the policies assigned to it, prelocks the complete sorted org union, then deletes in order', async () => {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const events: string[] = [];
  const rows = [
    [{ id: GROUP, name: 'Partner', orgId: null, partnerId: PARTNER }],
    [{ id: 'policy-1' }],
    [{ deviceId: 'device-1' }],
  ];
  const tx = {
    select: () => {
      const result = rows.shift();
      const chain = {
        from: () => chain,
        where: (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
          statements.push(dialect.sqlToQuery(query));
          return chain;
        },
        for: async (mode: string) => { events.push(`group:${mode}`); return result; },
        then: (resolve: (value: unknown) => unknown) => resolve(result),
      };
      return chain;
    },
    execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
      events.push('export-lock');
      statements.push(dialect.sqlToQuery(query));
      return [];
    },
    delete: (table: Parameters<typeof getTableName>[0]) => ({
      where: () => {
        events.push(`delete:${getTableName(table)}`);
        return Object.assign(Promise.resolve(undefined), { returning: async () => [] });
      },
    }),
  };
  mocks.lockPolicies.mockImplementation(async (_tx, ids: string[]) => { events.push(`policies:${ids.join()}`); });
  mocks.transaction.mockImplementation((fn) => fn(tx));
  const result = await deleteDeviceGroup(GROUP, { partnerId: PARTNER }, { codeAuthority });
  expect(result).toEqual({ group: { id: GROUP, name: 'Partner', orgId: null, partnerId: PARTNER }, affectedDeviceIds: ['device-1'] });
  expect(mocks.outside).toHaveBeenCalledOnce();
  expect(mocks.system).toHaveBeenCalledOnce();
  expect(statements[0]?.sql).toMatch(/"device_groups"\."org_id" is null/);
  expect(statements[0]?.sql).toMatch(/"device_groups"\."partner_id" =/);
  expect(statements[0]?.params).toEqual([GROUP, PARTNER]);
  expect(statements[1]?.sql).toMatch(/"config_policy_assignments"\."target_id" =/);
  expect(statements[2]?.sql).toMatch(/breeze_partner_export_lock_orgs_exclusive/);
  expect(statements[2]?.sql).toMatch(/UNION/);
  expect(statements[2]?.sql).toMatch(/ORDER BY/);
  expect(statements[2]?.sql).toMatch(/organizations/);
  expect(statements[2]?.sql).toMatch(/device_group_memberships/);
  expect(statements[2]?.sql).not.toMatch(/status|is_quick_support|is_holding/);
  expect(statements[2]?.params).toEqual([PARTNER, GROUP]);
  expect(events).toEqual(['group:update', 'policies:policy-1', 'export-lock', 'delete:config_policy_assignments', 'delete:group_membership_log', 'delete:device_group_memberships', 'delete:device_groups']);
});

it('missing partner group fails before export locks or deletes', async () => {
  const execute = vi.fn();
  const del = vi.fn();
  mocks.transaction.mockImplementation((fn) => fn({
    select: () => ({ from: () => ({ where: () => ({ for: async () => [] }) }) }),
    execute, delete: del,
  }));
  await expect(deleteDeviceGroup(GROUP, { partnerId: PARTNER }, { codeAuthority })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(execute).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();
});

const ORG = '30000000-0000-4000-8000-000000000001';

/** An org-owned group's delete transaction: the selects answer in order. */
function orgDeleteTx(assignmentPolicyIds: string[], left: unknown[] = []) {
  const events: string[] = [];
  let scope = 'organization';
  const rows: unknown[][] = [
    [{ id: GROUP, name: 'Org group', orgId: ORG, partnerId: null }], // group FOR UPDATE
    [], // child groups
    [], // contracts billing the group
    [], // quotes pricing the group
    [{ deviceId: 'device-1' }], // members
    left, // assignments still there, read in the system scope
  ];
  const tx = {
    select: () => {
      const result = rows.shift();
      if (rows.length === 0) events.push(`left:${scope}`);
      const chain: Record<string, unknown> = {};
      for (const m of ['from', 'where', 'innerJoin', 'groupBy', 'orderBy']) chain[m] = () => chain;
      chain.for = async () => result;
      chain.limit = async () => result;
      chain.then = (resolve: (value: unknown) => unknown) => resolve(result);
      return chain;
    },
    execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
      const { sql, params } = dialect.sqlToQuery(query);
      if (sql.includes('current_setting')) return [{ scope }];
      scope = sql.includes("set_config('breeze.scope', 'system', true)") ? 'system' : String(params[0]);
      return [];
    },
    delete: (table: Parameters<typeof getTableName>[0]) => ({
      where: () => {
        const name = getTableName(table);
        events.push(scope === 'organization' ? `delete:${name}` : `delete:${name}:${scope}`);
        return Object.assign(Promise.resolve(undefined), {
          returning: async () => {
            events.push(`returning:${name}`);
            return name === 'config_policy_assignments'
              ? assignmentPolicyIds.map((configPolicyId, priority) => ({ configPolicyId, level: 'device_group', targetId: GROUP, priority }))
              : [];
          },
        });
      },
    }),
  };
  return { tx, events };
}

it('refuses, inside the delete, when the group carries an assignment of a policy outside the allowed set', async () => {
  const { tx, events } = orgDeleteTx(['p-own', 'p-other']);
  mocks.transaction.mockImplementation((fn) => fn(tx));

  await expect(deleteDeviceGroup(GROUP, { orgId: ORG }, { codeAuthority, allowAssignmentsOf: new Set(['p-own']) }))
    .rejects.toMatchObject({ name: 'DeviceGroupDeleteError', code: 'HAS_OTHER_ASSIGNMENTS' });
  // The assignment delete itself is the check: nothing after it runs, and the
  // thrown error rolls the transaction back.
  expect(events).toEqual(['delete:config_policy_assignments', 'returning:config_policy_assignments']);
});

it('deletes a group whose assignments are all of allowed policies', async () => {
  const { tx, events } = orgDeleteTx(['p-own']);
  mocks.transaction.mockImplementation((fn) => fn(tx));

  const result = await deleteDeviceGroup(GROUP, { orgId: ORG }, { codeAuthority, allowAssignmentsOf: new Set(['p-own']) });

  expect(result.affectedDeviceIds).toEqual(['device-1']);
  expect(events).toEqual([
    'delete:config_policy_assignments', 'returning:config_policy_assignments', 'left:system',
    'delete:group_membership_log', 'delete:device_group_memberships', 'delete:device_groups',
  ]);
});

it('refuses when an assignment is left that the caller does not see, before anything else goes', async () => {
  const { tx, events } = orgDeleteTx(['p1'], [{ id: 'a-hidden' }]);
  mocks.transaction.mockImplementation((fn) => fn(tx));

  await expect(deleteDeviceGroup(GROUP, { orgId: ORG }, { codeAuthority }))
    .rejects.toMatchObject({ name: 'DeviceGroupDeleteError', code: 'HAS_OTHER_ASSIGNMENTS', message: expect.stringMatching(/^The group is not deleted/) });
  expect(events).toEqual(['delete:config_policy_assignments', 'returning:config_policy_assignments', 'left:system']);
  expect(judge.handoff).not.toHaveBeenCalled();
});

it('judges every removed assignment with the caller\'s authority, before the members go', async () => {
  const { tx, events } = orgDeleteTx(['p1', 'p2']);
  mocks.transaction.mockImplementation((fn) => fn(tx));
  judge.pam.mockImplementation(async (_tx, id) => { events.push(`pam:${id}`); });
  judge.handoff.mockImplementation(async (_tx, id) => { events.push(`handoff:${id}`); });

  await deleteDeviceGroup(GROUP, { orgId: ORG }, { codeAuthority });

  expect(judge.handoff.mock.calls).toEqual(['p1', 'p2'].map((id, priority) =>
    [tx, id, { scopes: [{ level: 'device_group', targetId: GROUP, priority }] }, codeAuthority]));
  expect(judge.pam.mock.calls).toEqual(['p1', 'p2'].map((id) => [tx, id, codeAuthority]));
  expect(events).toEqual([
    'delete:config_policy_assignments', 'returning:config_policy_assignments', 'left:system',
    'pam:p1', 'handoff:p1', 'pam:p2', 'handoff:p2',
    'delete:group_membership_log', 'delete:device_group_memberships', 'delete:device_groups',
  ]);
});

it.each([
  ['a handoff', judge.handoff, new ConfigPolicyCodeAuthoringError('ARM_REMOVE_EXECUTE_DENIED')],
  ['privileged access settings', judge.pam, new PamLinkWriteError()],
])('a refusal for %s stops the delete and carries the answer of the policy routes', async (_label, check, refusal) => {
  const { tx, events } = orgDeleteTx(['p1']);
  mocks.transaction.mockImplementation((fn) => fn(tx));
  check.mockRejectedValue(refusal);

  const error = await deleteDeviceGroup(GROUP, { orgId: ORG }, { codeAuthority }).catch((err: unknown) => err);

  expect(groupDeleteAuthorityRefusal(error)).toEqual({ status: 403, body: refusal.body });
  expect(events).not.toContain('delete:device_group_memberships');
  expect(events).not.toContain('delete:device_groups');
});

it('any other error is not an authority refusal', () => {
  expect(groupDeleteAuthorityRefusal(new DeviceGroupDeleteError('NOT_FOUND', 'Group not found'))).toBeNull();
  expect(groupDeleteAuthorityRefusal(new Error('x'))).toBeNull();
});
