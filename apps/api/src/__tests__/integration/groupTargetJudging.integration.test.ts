/**
 * Device group targets are judged on their current rules and on the groups
 * they reference, against real Postgres (breeze_app, forced RLS).
 *
 * A group whose rules name another group (`groupId` with any of its four
 * operators) takes its members from that group, so the named group is judged
 * too, to any depth, within a bound. A group is judged on its current rules
 * whatever its stored field list says, and on whether the members it holds are
 * the ones its current definition explains.
 *
 * Exercised through the script-run resolver (deployment-target resolver
 * underneath) and the config-policy assignment expansion.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { sql } from 'drizzle-orm';

import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { resolveScriptRunTargets } from '../../services/scriptRunTargets';
import { resolveAssignmentDevices } from '../../services/configPolicyAssignmentDevices';
import { resolveDeploymentTargetsWithWarnings } from '../../services/deploymentTargetResolver';
import { createExecutionTargetScan, resolveExecutionSafeGroupIds } from '../../services/executionTargetGating';
import { resolveHelperPermissionLevelForDevice } from '../../services/helperPermissions';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const SCRIPT_RUN_REFUSED_ACTION = 'device_group.execution_target_refused_agent_reported_fields';
const POLICY_REFUSED_ACTION = 'config_policy.execution_target_refused_agent_reported_fields';

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

type Member = { deviceId: string; addedBy?: 'manual' | 'dynamic_rule'; pinned?: boolean };

interface GroupSeed {
  /** Another org's group; defaults to the test org. */
  org?: { orgId: string; siteId: string };
  type?: 'static' | 'dynamic';
  filter?: unknown;
  fieldsUsed?: string[];
  members?: Member[];
}

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

let orgId: string;
let siteId: string;
let d1: string;
let d2: string;
let d3: string;

async function seedGroup(seed: GroupSeed): Promise<string> {
  const fields = `{${(seed.fieldsUsed ?? []).join(',')}}`;
  const filter = seed.filter === undefined || seed.filter === null ? null : JSON.stringify(seed.filter);
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${seed.org?.orgId ?? orgId}, ${seed.org?.siteId ?? siteId}, ${`judge-${Math.random().toString(36).slice(2, 10)}`}, ${seed.type ?? 'dynamic'},
            ${filter}::jsonb, ${fields}::text[])
    RETURNING id
  `);
  for (const member of seed.members ?? []) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by, is_pinned)
      VALUES (${member.deviceId}, ${row!.id}, ${seed.org?.orgId ?? orgId}, ${member.addedBy ?? 'dynamic_rule'}, ${member.pinned ?? false})
    `);
  }
  return row!.id;
}

const ruleMembers = (...ids: string[]): Member[] => ids.map((deviceId) => ({ deviceId, addedBy: 'dynamic_rule' }));
const manualMembers = (...ids: string[]): Member[] => ids.map((deviceId) => ({ deviceId, addedBy: 'manual' }));

/** A group keyed on a field the device reports about itself. */
const hostnameGroup = () => seedGroup({
  filter: all(cond('hostname', 'contains', 'pos')),
  fieldsUsed: ['hostname'],
  members: ruleMembers(d1, d2),
});

/** A group keyed on a server-controlled field. */
const siteGroup = () => seedGroup({
  filter: all(cond('siteId', 'equals', siteId)),
  fieldsUsed: ['siteId'],
  members: ruleMembers(d1, d2, d3),
});

const referencing = (operator: string, value: unknown, members: Member[] = ruleMembers(d1, d2)) => seedGroup({
  filter: all(cond('groupId', operator, value)),
  fieldsUsed: ['groupId'],
  members,
});

function runScript(groupIds: string[]) {
  return withDbAccessContext(orgContext(orgId), () => resolveScriptRunTargets({
    auth: { canAccessOrg: (id: string) => id === orgId },
    permissions: undefined,
    target: { type: 'groups', groupIds },
  }));
}

function expandPolicyAssignment(groupId: string) {
  return withDbAccessContext(orgContext(orgId), () => resolveAssignmentDevices(
    { level: 'device_group', targetId: groupId, roleFilter: null, osFilter: null },
    { policyOrgId: orgId, policyPartnerId: null },
    { refusedGroups: 'exclude', auditAction: POLICY_REFUSED_ACTION },
  ));
}

async function auditDetails(action: string, groupId: string): Promise<Record<string, unknown>> {
  let details: Record<string, unknown> | undefined;
  await vi.waitFor(async () => {
    const rows = await getTestDb().execute<{ details: Record<string, unknown> }>(sql`
      SELECT details FROM audit_logs WHERE action = ${action} AND resource_id = ${groupId}::uuid
    `);
    expect(rows).toHaveLength(1);
    details = rows[0]!.details;
  }, { timeout: 5_000, interval: 50 });
  return details!;
}

async function expectRefusedScriptRun(groupId: string) {
  const result = await runScript([groupId]);
  expect(result).toMatchObject({ ok: false, code: 'NO_TARGETS' });
  if (result.ok) return result;
  expect(result.resolvedGroups).toEqual([expect.objectContaining({ id: groupId, refused: true })]);
  return result;
}

beforeEach(async () => {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  orgId = org.id;
  siteId = site!.id;
  d1 = (await createDevice({ orgId, siteId, hostname: 'pos-01' })).id;
  d2 = (await createDevice({ orgId, siteId, hostname: 'pos-02' })).id;
  d3 = (await createDevice({ orgId, siteId, hostname: 'office-03' })).id;
});

describe('a group that references another group is judged on the referenced group\'s rules', () => {
  // A hostname group is refused only while reviewed groups do not run; these
  // tests turn them off (the test switch) to cover the refusal path.
  beforeEach(() => __setReviewedGroupsExecuteForTest(false));
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  it('one hop: refused, with the referenced group named as the cause in the audit row', async () => {
    const a = await hostnameGroup();
    const b = await referencing('equals', a);

    await expectRefusedScriptRun(b);
    const details = await auditDetails(SCRIPT_RUN_REFUSED_ACTION, b);
    expect(details).toMatchObject({ reason: 'refused_fields', causeGroupId: a, refusedFields: ['hostname'] });
  });

  it('two hops: refused, naming the group at the end of the chain', async () => {
    const a = await hostnameGroup();
    const b = await referencing('equals', a);
    const c = await referencing('equals', b);

    await expectRefusedScriptRun(c);
    expect(await auditDetails(SCRIPT_RUN_REFUSED_ACTION, c)).toMatchObject({ reason: 'refused_fields', causeGroupId: a });
  });

  it('`in`: one refused group in the list refuses the group', async () => {
    const a = await hostnameGroup();
    const l = await siteGroup();
    const b = await referencing('in', [l, a]);

    await expectRefusedScriptRun(b);
    expect(await auditDetails(SCRIPT_RUN_REFUSED_ACTION, b)).toMatchObject({ causeGroupId: a });
  });

  it('`notIn`: excluding a refused group refuses the group', async () => {
    const a = await hostnameGroup();
    const b = await seedGroup({
      filter: all(cond('osType', 'equals', 'windows'), cond('groupId', 'notIn', [a])),
      fieldsUsed: ['osType', 'groupId'],
      members: ruleMembers(d3),
    });

    await expectRefusedScriptRun(b);
    expect(await auditDetails(SCRIPT_RUN_REFUSED_ACTION, b)).toMatchObject({ reason: 'refused_fields', causeGroupId: a });
  });

  it('a nested group over a site rule stays allowed', async () => {
    const l = await siteGroup();
    const n = await referencing('equals', l, ruleMembers(d1, d2, d3));

    const result = await runScript([n]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(new Set(result.deviceIds)).toEqual(new Set([d1, d2, d3]));
    expect(result.resolvedGroups).toEqual([expect.objectContaining({ id: n, refused: false, memberCount: 3 })]);
  });

  it('a cycle is refused and the walk ends', async () => {
    const x = await seedGroup({ type: 'static' });
    const y = await referencing('equals', x);
    await getTestDb().execute(sql`
      UPDATE device_groups SET type = 'dynamic', filter_conditions = ${JSON.stringify(all(cond('groupId', 'equals', y)))}::jsonb,
        filter_fields_used = '{groupId}' WHERE id = ${x}
    `);

    await expectRefusedScriptRun(y);
    expect(await auditDetails(SCRIPT_RUN_REFUSED_ACTION, y)).toMatchObject({ reason: 'cycle' });
  }, 10_000);

  it('a cycle behind a hostname rule is refused as a cycle, not as device-reported fields', async () => {
    const x = await seedGroup({ type: 'static' });
    const y = await referencing('equals', x);
    await getTestDb().execute(sql`
      UPDATE device_groups SET type = 'dynamic', filter_conditions = ${JSON.stringify(all(cond('groupId', 'equals', y)))}::jsonb,
        filter_fields_used = '{groupId}' WHERE id = ${x}
    `);
    const h = await seedGroup({
      filter: all(cond('hostname', 'contains', 'pos'), cond('groupId', 'equals', x)),
      fieldsUsed: ['hostname', 'groupId'],
      members: ruleMembers(d1, d2),
    });

    await expectRefusedScriptRun(h);
    expect(await auditDetails(SCRIPT_RUN_REFUSED_ACTION, h)).toMatchObject({ reason: 'cycle' });
    const { refusedGroups } = await withDbAccessContext(orgContext(orgId), () => resolveExecutionSafeGroupIds([h], { members: { scope: 'group' } }));
    expect(refusedGroups).toEqual([expect.objectContaining({ id: h, reason: 'cycle' })]);
  }, 10_000);

  it('a chain past the bound of 50 groups is refused; one at the bound is allowed', async () => {
    const chain = async (length: number) => {
      let next = await seedGroup({ type: 'static', members: manualMembers(d1) });
      for (let i = 1; i < length; i += 1) next = await referencing('equals', next, ruleMembers(d1));
      return next;
    };
    const atBound = await chain(50);
    const pastBound = await chain(51);

    expect((await runScript([atBound])).ok).toBe(true);
    await expectRefusedScriptRun(pastBound);
    expect(await auditDetails(SCRIPT_RUN_REFUSED_ACTION, pastBound)).toMatchObject({ reason: 'limit' });
  }, 30_000);

  it('a reference to a deleted group is refused', async () => {
    const gone = await seedGroup({ type: 'static' });
    const b = await referencing('equals', gone);
    await getTestDb().execute(sql`DELETE FROM device_groups WHERE id = ${gone}`);

    await expectRefusedScriptRun(b);
    expect(await auditDetails(SCRIPT_RUN_REFUSED_ACTION, b)).toMatchObject({ reason: 'unavailable', causeGroupId: gone });
  });

  it('a config-policy group assignment over a referenced refused group resolves no devices and names the cause', async () => {
    const a = await hostnameGroup();
    const b = await referencing('equals', a);
    const l = await siteGroup();
    const n = await referencing('equals', l, ruleMembers(d1, d2, d3));

    const refused = await expandPolicyAssignment(b);
    expect(refused.deviceIds).toEqual([]);
    expect(refused.refusedGroups).toEqual([expect.objectContaining({ id: b, reason: 'refused_fields', causeGroupId: a })]);
    expect(await auditDetails(POLICY_REFUSED_ACTION, b)).toMatchObject({ reason: 'refused_fields', causeGroupId: a });

    const allowed = await expandPolicyAssignment(n);
    expect(new Set(allowed.deviceIds)).toEqual(new Set([d1, d2, d3]));
    expect(allowed.refusedGroups).toEqual([]);
  });
});

describe('a group is judged on its current rules', () => {
  // A hostname group is refused only while reviewed groups do not run; these
  // tests turn them off (the test switch) to cover the refusal path.
  beforeEach(() => __setReviewedGroupsExecuteForTest(false));
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  it.each([['empty', []], ['stale', ['osType']]] as Array<[string, string[]]>)(
    'refused when its rules use a refused field and the stored field list is %s', async (_label, fieldsUsed) => {
      const g = await seedGroup({ filter: all(cond('hostname', 'contains', 'pos')), fieldsUsed, members: ruleMembers(d1, d2) });

      await expectRefusedScriptRun(g);
      expect(await auditDetails(SCRIPT_RUN_REFUSED_ACTION, g)).toMatchObject({ reason: 'refused_fields', refusedFields: ['hostname'] });
      expect((await expandPolicyAssignment(g)).refusedGroups).toEqual([expect.objectContaining({ id: g, reason: 'refused_fields' })]);
    });
});

describe('a group is judged on whether its current definition explains its members', () => {
  it('a dynamic group with no rules that still holds rule-derived members is refused; with only pinned members it is allowed', async () => {
    const leftover = await seedGroup({ filter: null, members: ruleMembers(d1, d2) });
    const pinnedOnly = await seedGroup({ filter: null, members: [{ deviceId: d1, addedBy: 'manual', pinned: true }] });

    await expectRefusedScriptRun(leftover);
    expect(await auditDetails(SCRIPT_RUN_REFUSED_ACTION, leftover)).toMatchObject({ reason: 'unexplained_members' });

    const result = await runScript([pinnedOnly]);
    expect(result.ok && result.deviceIds).toEqual([d1]);
  });

  it('a static group that holds rule-derived members is refused; with only manual members it is allowed', async () => {
    const converted = await seedGroup({ type: 'static', members: [...ruleMembers(d1), ...manualMembers(d2)] });
    const manual = await seedGroup({ type: 'static', members: manualMembers(d1, d2) });

    await expectRefusedScriptRun(converted);
    expect(await auditDetails(SCRIPT_RUN_REFUSED_ACTION, converted)).toMatchObject({ reason: 'unexplained_members' });
    expect((await expandPolicyAssignment(converted)).refusedGroups).toEqual([expect.objectContaining({ id: converted, reason: 'unexplained_members' })]);

    const result = await runScript([manual]);
    expect(result.ok && new Set(result.deviceIds)).toEqual(new Set([d1, d2]));
  });

  it('a dynamic group changed to static is not judged on its old rule or field list (#13373)', async () => {
    const former = await seedGroup({
      type: 'static', filter: all(cond('hostname', 'contains', 'pos')), fieldsUsed: ['hostname'], members: manualMembers(d1, d2),
    });

    const result = await runScript([former]);
    expect(result.ok && new Set(result.deviceIds)).toEqual(new Set([d1, d2]));
  });

  it('a group referencing a rule-less group with leftover members is refused, naming that group', async () => {
    const leftover = await seedGroup({ filter: null, members: ruleMembers(d1) });
    const b = await referencing('equals', leftover);

    const verdict = await withDbAccessContext(orgContext(orgId), () => resolveExecutionSafeGroupIds([b], { members: { scope: 'group' } }));
    expect(verdict.allowedGroupIds).toEqual([]);
    expect(verdict.refusedGroups).toEqual([expect.objectContaining({ id: b, reason: 'unexplained_members', causeGroupId: leftover })]);
  });
});

/** A membership log entry for `deviceId` in `groupId`, `offsetMs` from the membership's added_at. */
async function logMembership(groupId: string, deviceId: string, reason: 'pinned' | 'manual', offsetMs: number) {
  await getTestDb().execute(sql`
    INSERT INTO group_membership_log (group_id, device_id, org_id, action, reason, created_at)
    SELECT m.group_id, m.device_id, m.org_id, 'added', ${reason}, m.added_at + (${offsetMs} * interval '1 millisecond')
    FROM device_group_memberships m WHERE m.group_id = ${groupId} AND m.device_id = ${deviceId}
  `);
}

const judgeAsGroup = (ids: string[]) =>
  withDbAccessContext(orgContext(orgId), () => resolveExecutionSafeGroupIds(ids, { members: { scope: 'group' } }));
const judgeForDevice = (ids: string[], deviceId: string) =>
  withDbAccessContext(orgContext(orgId), () => resolveExecutionSafeGroupIds(ids, { members: { scope: 'device', deviceId } }));

describe('members are explained the same way for a static group and a dynamic group with no rules', () => {
  it('a member pinned after it was added and then unpinned is unexplained; a pin logged before it was added is not', async () => {
    const g = await seedGroup({ type: 'static', members: manualMembers(d1, d2, d3) });
    await logMembership(g, d1, 'pinned', 1_000);
    await logMembership(g, d3, 'pinned', -60_000);

    expect((await judgeAsGroup([g])).refusedGroups).toEqual([expect.objectContaining({ id: g, reason: 'unexplained_members' })]);
    expect((await judgeForDevice([g], d1)).refusedGroups).toEqual([expect.objectContaining({ id: g, reason: 'unexplained_members' })]);
    expect(await judgeForDevice([g], d2)).toEqual({ allowedGroupIds: [g], refusedGroups: [] });
    expect(await judgeForDevice([g], d3)).toEqual({ allowedGroupIds: [g], refusedGroups: [] });
  });

  it('a dynamic group with no rules accepts members added by hand, and refuses one a rule added or one kept after a pin', async () => {
    const byHand = await seedGroup({ filter: null, members: manualMembers(d1, d2) });
    const ruleAdded = await seedGroup({ filter: null, members: [...manualMembers(d1), ...ruleMembers(d2)] });
    const keptAfterPin = await seedGroup({ filter: null, members: manualMembers(d1) });
    await logMembership(keptAfterPin, d1, 'pinned', 0);

    const result = await runScript([byHand]);
    expect(result.ok && new Set(result.deviceIds)).toEqual(new Set([d1, d2]));
    expect((await judgeAsGroup([ruleAdded, keptAfterPin])).refusedGroups).toEqual([
      expect.objectContaining({ id: ruleAdded, reason: 'unexplained_members' }),
      expect.objectContaining({ id: keptAfterPin, reason: 'unexplained_members' }),
    ]);
  });
});

describe('the member check for one device looks only at that device', () => {
  it('judges the device\'s own rows in the requested group and in the groups it references', async () => {
    const mixed = await seedGroup({ type: 'static', members: [...manualMembers(d1), ...ruleMembers(d2)] });
    const outer = await referencing('equals', mixed, ruleMembers(d1, d2));

    expect((await judgeAsGroup([outer])).refusedGroups).toEqual([expect.objectContaining({ id: outer, causeGroupId: mixed })]);
    expect(await judgeForDevice([outer], d1)).toEqual({ allowedGroupIds: [outer], refusedGroups: [] });
    expect((await judgeForDevice([outer], d2)).refusedGroups).toEqual([
      expect.objectContaining({ id: outer, reason: 'unexplained_members', causeGroupId: mixed }),
    ]);
  });
});

describe('the member check for one device reads the whole group behind an exclusion', () => {
  const excludedGroups = {
    'a dynamic group with no rules': (members: Member[]) => seedGroup({ filter: null, members }),
    'a static group': (members: Member[]) => seedGroup({ type: 'static', members }),
  };

  it.each([
    ['notIn', 'a dynamic group with no rules'],
    ['notEquals', 'a static group'],
  ] as const)('`%s` over %s: a row a rule added for another device refuses it; rows added by hand do not', async (operator, kind) => {
    const value = (id: string) => (operator === 'notIn' ? [id] : id);
    const leftover = await excludedGroups[kind]([...manualMembers(d3), ...ruleMembers(d2)]);
    const byHand = await excludedGroups[kind](manualMembers(d2, d3));
    const overLeftover = await referencing(operator, value(leftover), ruleMembers(d1));
    const overByHand = await referencing(operator, value(byHand), ruleMembers(d1));

    // d1 has no row in the excluded group: it is in the outer group because of
    // who else is in the excluded group, so every row there is evidence.
    expect((await judgeForDevice([overLeftover], d1)).refusedGroups).toEqual([
      expect.objectContaining({ id: overLeftover, reason: 'unexplained_members', causeGroupId: leftover }),
    ]);
    expect(await judgeForDevice([overByHand], d1)).toEqual({ allowedGroupIds: [overByHand], refusedGroups: [] });
  });

  it('with one scan for many devices, the excluded group is read once and every verdict is the one judged without it', async () => {
    const leftover = await seedGroup({ type: 'static', members: [...manualMembers(d3), ...ruleMembers(d2)] });
    const byHand = await seedGroup({ type: 'static', members: manualMembers(d2, d3) });
    const overLeftover = await referencing('notIn', [leftover], ruleMembers(d1));
    const overByHand = await referencing('notEquals', byHand, ruleMembers(d1));
    const gone = await seedGroup({ type: 'static' });
    const overGone = await referencing('notEquals', gone, ruleMembers(d1));
    await getTestDb().execute(sql`DELETE FROM device_groups WHERE id = ${gone}`);
    const groups = [overLeftover, overByHand, overGone];

    const without = [];
    for (const deviceId of [d1, d2, d3]) without.push(await judgeForDevice(groups, deviceId));
    const scan = createExecutionTargetScan();
    const withScan = await withDbAccessContext(orgContext(orgId), async () => {
      const verdicts = [];
      for (const deviceId of [d1, d2, d3]) {
        verdicts.push(await resolveExecutionSafeGroupIds(groups, { members: { scope: 'device', deviceId, scan } }));
      }
      return verdicts;
    });

    expect(withScan).toEqual(without);
    expect(without[0]).toEqual({
      allowedGroupIds: [overByHand],
      refusedGroups: [
        expect.objectContaining({ id: overLeftover, reason: 'unexplained_members', causeGroupId: leftover }),
        expect.objectContaining({ id: overGone, reason: 'unavailable', causeGroupId: gone }),
      ],
    });
    // Only the whole-group reads behind the exclusions are kept; the device-scoped rows are not.
    expect(new Set(scan.rows.keys())).toEqual(new Set([leftover, byHand]));
    expect([...scan.notFound]).toEqual([gone]);
  });

  it('an exclusion anywhere on the path counts: `equals` then `notEquals`', async () => {
    const leftover = await seedGroup({ type: 'static', members: [...manualMembers(d3), ...ruleMembers(d2)] });
    const middle = await referencing('notEquals', leftover, ruleMembers(d1));
    const outer = await referencing('equals', middle, ruleMembers(d1));

    expect((await judgeForDevice([outer], d1)).refusedGroups).toEqual([
      expect.objectContaining({ id: outer, reason: 'unexplained_members', causeGroupId: leftover }),
    ]);
  });
});

describe('a reference to a group of another organization', () => {
  it('is refused under the request context and under system context, naming that group', async () => {
    const otherOrg = await createOrganization({ partnerId: (await createPartner()).id });
    const otherSite = await createSite({ orgId: otherOrg.id });
    const foreign = await seedGroup({ org: { orgId: otherOrg.id, siteId: otherSite!.id }, type: 'static' });
    const b = await referencing('in', [foreign]);
    const expected = [expect.objectContaining({ id: b, reason: 'unavailable', causeGroupId: foreign })];

    expect((await judgeAsGroup([b])).refusedGroups).toEqual(expected);
    expect((await withSystemDbAccessContext(() =>
      resolveExecutionSafeGroupIds([b], { members: { scope: 'group' } }))).refusedGroups).toEqual(expected);
  });
});

describe('an inline filter target that references a refused group', () => {
  it('resolves no devices, warns, and audits the reason and the cause group', async () => {
    const a = await hostnameGroup();
    const result = await withDbAccessContext(orgContext(orgId), () => resolveDeploymentTargetsWithWarnings({
      orgId,
      targetConfig: { type: 'filter', filter: all(cond('osType', 'equals', 'windows'), cond('groupId', 'notIn', [a])) as never },
    }));

    expect(result.deviceIds).toEqual([]);
    expect(result.warnings).toEqual([expect.stringContaining(`device group ${a}`)]);
    await vi.waitFor(async () => {
      const rows = await getTestDb().execute<{ details: Record<string, unknown> }>(sql`
        SELECT details FROM audit_logs WHERE action = 'deployment_target.filter_refused_agent_reported_fields' AND org_id = ${orgId}
      `);
      expect(rows.map((row) => row.details)).toEqual([expect.objectContaining({ reason: 'refused_fields', causeGroupId: a })]);
    }, { timeout: 5_000, interval: 50 });
  });
});

describe('a per-device consumer (helper permissions)', () => {
  async function assignHelperPolicy(groupId: string) {
    const [policy] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO configuration_policies (org_id, name, status) VALUES (${orgId}, 'Helper elevated', 'active') RETURNING id
    `);
    await getTestDb().execute(sql`
      INSERT INTO config_policy_feature_links (config_policy_id, feature_type, inline_settings)
      VALUES (${policy!.id}, 'helper', ${JSON.stringify({ permissionLevel: 'extended' })}::jsonb)
    `);
    await getTestDb().execute(sql`
      INSERT INTO config_policy_assignments (config_policy_id, level, target_id, priority)
      VALUES (${policy!.id}, 'device_group', ${groupId}, 0)
    `);
  }
  const helperLevel = (deviceId: string) =>
    withSystemDbAccessContext(() => resolveHelperPermissionLevelForDevice(deviceId, 'basic'));

  it('does not take a policy from a group whose referenced group is refused', async () => {
    const a = await hostnameGroup();
    const refused = await referencing('equals', a, ruleMembers(d1));
    await assignHelperPolicy(refused);
    const l = await siteGroup();
    const allowed = await referencing('equals', l, ruleMembers(d3));
    await assignHelperPolicy(allowed);

    expect(await helperLevel(d1)).toBe('basic');
    expect(await helperLevel(d3)).toBe('extended');
  });

  it('judges the members of the device it resolves for', async () => {
    const mixed = await seedGroup({ type: 'static', members: [...manualMembers(d1), ...ruleMembers(d2)] });
    await assignHelperPolicy(mixed);

    expect(await helperLevel(d1)).toBe('extended');
    expect(await helperLevel(d2)).toBe('basic');
  });
});
