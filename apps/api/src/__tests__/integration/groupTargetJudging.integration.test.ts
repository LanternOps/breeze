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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

import { withDbAccessContext, type DbAccessContext } from '../../db';
import { resolveScriptRunTargets } from '../../services/scriptRunTargets';
import { resolveAssignmentDevices } from '../../services/configPolicyAssignmentDevices';
import { resolveExecutionSafeGroupIds } from '../../services/executionTargetGating';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const SCRIPT_RUN_REFUSED_ACTION = 'device_group.execution_target_refused_agent_reported_fields';
const POLICY_REFUSED_ACTION = 'config_policy.execution_target_refused_agent_reported_fields';

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

type Member = { deviceId: string; addedBy?: 'manual' | 'dynamic_rule'; pinned?: boolean };

interface GroupSeed {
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
    VALUES (${orgId}, ${siteId}, ${`judge-${Math.random().toString(36).slice(2, 10)}`}, ${seed.type ?? 'dynamic'},
            ${filter}::jsonb, ${fields}::text[])
    RETURNING id
  `);
  for (const member of seed.members ?? []) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by, is_pinned)
      VALUES (${member.deviceId}, ${row!.id}, ${orgId}, ${member.addedBy ?? 'dynamic_rule'}, ${member.pinned ?? false})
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

  it('a group referencing a rule-less group with leftover members is refused, naming that group', async () => {
    const leftover = await seedGroup({ filter: null, members: ruleMembers(d1) });
    const b = await referencing('equals', leftover);

    const verdict = await withDbAccessContext(orgContext(orgId), () => resolveExecutionSafeGroupIds([b]));
    expect(verdict.allowedGroupIds).toEqual([]);
    expect(verdict.refusedGroups).toEqual([expect.objectContaining({ id: b, reason: 'unexplained_members', causeGroupId: leftover })]);
  });
});
