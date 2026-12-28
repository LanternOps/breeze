/**
 * Partner-wide automations targeting their partner's device groups, against
 * real Postgres (breeze_app, forced RLS).
 *
 * Partner P has organizations A and B; partner Q has organization C. Proves:
 *  - a partner-wide automation on one of P's groups resolves the group's
 *    stored members in A and B, and nothing else;
 *  - a member moved to an organization of another partner drops out, and a
 *    stored membership in the partner's Quick Support organization is not run;
 *  - restricted to one device, exactly that device resolves;
 *  - a group the execution-target gate refuses (its own rules, or a group its
 *    rules reference) resolves no devices and fails the run visibly, with the
 *    gate's warning and one audit entry against no organization (as a
 *    partner-owned policy's refused group target is recorded);
 *  - another partner's group, an organization group, or an unknown id resolves
 *    nothing (the owner check runs before memberships are read);
 *  - save-time validation in a partner caller's own DB context accepts only
 *    the automation's own partner's groups;
 *  - an organization-owned automation keeps refusing partner groups.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { eq, sql } from 'drizzle-orm';

// publishEvent writes to a Redis stream; nothing here asserts on it.
vi.mock('../../services/eventBus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/eventBus')>();
  return {
    ...actual,
    publishEvent: vi.fn(async () => 'evt-mock'),
    getEventBus: () => ({ subscribe: () => () => undefined }) as never,
  };
});

import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { automationRuns, automations } from '../../db/schema';
import {
  createAutomationRunRecord,
  executeAutomationRun,
  resolveAutomationTargetsDetailed,
} from '../../services/automationRuntime';
import { partnerWideGroupOwnerProblem } from '../../services/automationRuntimePartnerGroups';
import { validateAutomationTargetConditions } from '../../services/automationTargetValidation';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const REFUSED_ACTION = 'device_group.execution_target_refused_agent_reported_fields';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
};
const asSystem = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);

function partnerContext(partnerId: string, orgIds: string[]): DbAccessContext {
  return {
    scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partnerId],
    currentPartnerId: partnerId, userId: null,
  };
}

const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const rule = (field: string, operator: string, value: unknown) => ({ field, operator, value });

/** A partner group as its write path and evaluation leave it: dynamic rules, members derived from them. */
async function seedPartnerGroup(
  partnerId: string,
  filter: unknown,
  fieldsUsed: string[],
  members: Array<{ deviceId: string; orgId: string }>,
): Promise<string> {
  const [group] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, partner_id, name, type, site_id, parent_id,
      filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
    VALUES (NULL, ${partnerId}, ${`partner-group-${randomUUID().slice(0, 8)}`}, 'dynamic', NULL, NULL,
      ${JSON.stringify(filter)}::jsonb, ${`{${fieldsUsed.join(',')}}`}::text[], 1, 1)
    RETURNING id
  `);
  for (const member of members) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      VALUES (${member.deviceId}, ${group!.id}, ${member.orgId}, 'dynamic_rule')
    `);
  }
  return group!.id;
}

async function seedOrgGroup(orgId: string, members: string[]): Promise<string> {
  const [group] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, name, type)
    VALUES (${orgId}, ${`org-group-${randomUUID().slice(0, 8)}`}, 'static')
    RETURNING id
  `);
  for (const deviceId of members) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id)
      VALUES (${deviceId}, ${group!.id}, ${orgId})
    `);
  }
  return group!.id;
}

async function seed() {
  const p = await createPartner();
  const q = await createPartner();
  const orgA = await createOrganization({ partnerId: p.id });
  const orgB = await createOrganization({ partnerId: p.id });
  const orgC = await createOrganization({ partnerId: q.id });
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const siteC = await createSite({ orgId: orgC.id });
  const a1 = await createDevice({ orgId: orgA.id, siteId: siteA!.id });
  const a2 = await createDevice({ orgId: orgA.id, siteId: siteA!.id });
  const b1 = await createDevice({ orgId: orgB.id, siteId: siteB!.id });
  const c1 = await createDevice({ orgId: orgC.id, siteId: siteC!.id });
  const members = [{ deviceId: a1.id, orgId: orgA.id }, { deviceId: b1.id, orgId: orgB.id }];
  // Keyed on a server-controlled field: accepted as an execution target.
  const gPartner = await seedPartnerGroup(p.id, all(rule('osType', 'equals', 'windows')), ['osType'], members);
  // Keyed on a field the device reports about itself: refused by the gate.
  const gRefused = await seedPartnerGroup(p.id, all(rule('hostname', 'contains', 'host')), ['hostname'], members);
  // Rules that reference the refused group: refused through it.
  const gReferencing = await seedPartnerGroup(p.id, all(rule('groupId', 'equals', gRefused)), ['groupId'], members);
  const gOtherPartner = await seedPartnerGroup(q.id, all(rule('osType', 'equals', 'windows')), ['osType'], [
    { deviceId: c1.id, orgId: orgC.id },
  ]);
  const gOrgA = await seedOrgGroup(orgA.id, [a1.id]);
  return {
    partnerId: p.id, otherPartnerId: q.id, orgA: orgA.id, orgB: orgB.id, orgC: orgC.id, siteC: siteC!.id,
    a1: a1.id, a2: a2.id, b1: b1.id, c1: c1.id,
    gPartner, gRefused, gReferencing, gOtherPartner, gOrgA,
  };
}

let f: Awaited<ReturnType<typeof seed>>;

async function insertAutomation(values: { orgId: string | null; partnerId: string | null; groupIds: string[] }) {
  const [row] = await asSystem(() => db.insert(automations).values({
    name: `partner-group-target-${randomUUID().slice(0, 8)}`,
    trigger: { type: 'manual' },
    actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
    enabled: true,
    orgId: values.orgId,
    partnerId: values.partnerId,
    conditions: { type: 'groups', groupIds: values.groupIds },
  }).returning());
  return row!;
}

const partnerWide = (...groupIds: string[]) => insertAutomation({ orgId: null, partnerId: f.partnerId, groupIds });

type AuditRow = { orgId: string | null; partnerId: string | null; details: Record<string, unknown> };

async function auditRows(groupId: string): Promise<AuditRow[]> {
  const read = async () => (await getTestDb().execute<{ org_id: string | null; partner_id: string | null; details: Record<string, unknown> }>(sql`
    SELECT org_id, partner_id, details FROM audit_logs WHERE action = ${REFUSED_ACTION} AND resource_id = ${groupId}::uuid
  `)).map((row) => ({ orgId: row.org_id, partnerId: row.partner_id, details: row.details }));
  await vi.waitFor(async () => expect((await read()).length).toBeGreaterThan(0), { timeout: 5_000, interval: 50 });
  // Fire-and-forget writes: make sure no second row follows.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const rows = await read();
  // One row for the partner-owned target, against no organization and attributed
  // to the automation's partner (a worker writes it with no request auth): a
  // customer organization's audit log never carries a partner group's refused fields.
  expect(rows.map((row) => ({ orgId: row.orgId, partnerId: row.partnerId }))).toEqual([{ orgId: null, partnerId: f.partnerId }]);
  return rows;
}

async function storedRun(runId: string) {
  const [stored] = await asSystem(() => db.select().from(automationRuns).where(eq(automationRuns.id, runId)));
  return stored!;
}

beforeEach(async () => {
  resetRefusedExecutionGroupAuditThrottle();
  f = await seed();
});

describe('a partner-wide automation on its partner\'s group', () => {
  it('resolves the stored members in both organizations, and nothing else', async () => {
    const automation = await partnerWide(f.gPartner);

    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));

    expect(r.problems).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect([...r.deviceIds].sort()).toEqual([f.a1, f.b1].sort());
  });

  it('a run targets exactly those members', async () => {
    const automation = await partnerWide(f.gPartner);

    const { run, targetDeviceIds } = await asSystem(() => createAutomationRunRecord({ automation, triggeredBy: 'manual:test' }));

    expect([...targetDeviceIds].sort()).toEqual([f.a1, f.b1].sort());
    const stored = await storedRun(run.id);
    expect(stored.status).toBe('running');
    expect(stored.devicesTargeted).toBe(2);
  });

  it('a member moved to an organization of another partner drops out', async () => {
    const automation = await partnerWide(f.gPartner);
    await getTestDb().execute(sql`UPDATE devices SET org_id = ${f.orgC}, site_id = ${f.siteC} WHERE id = ${f.b1}`);

    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));

    expect(r).toEqual({ deviceIds: [f.a1], warnings: [], problems: [] });
  });

  it('an owned group id written with uppercase hex resolves the group\'s members', async () => {
    const automation = await partnerWide(f.gPartner.toUpperCase());

    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));

    expect(r.problems).toEqual([]);
    expect([...r.deviceIds].sort()).toEqual([f.a1, f.b1].sort());
  });

  it('a stored id that is not a UUID fails the run with the owner problem, and no query error', async () => {
    const automation = await partnerWide('not-a-uuid');

    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));

    expect(r).toEqual({ deviceIds: [], warnings: [], problems: [partnerWideGroupOwnerProblem(['not-a-uuid'])] });
    const { run } = await asSystem(() => createAutomationRunRecord({ automation, triggeredBy: 'manual:test' }));
    expect((await storedRun(run.id)).status).toBe('failed');
  });

  it('a stored membership in an organization that is not an owner organization (Quick Support) is not run', async () => {
    const quickSupport = await createOrganization({ partnerId: f.partnerId, type: 'quick_support' });
    const siteQ = await createSite({ orgId: quickSupport.id });
    const q1 = await createDevice({ orgId: quickSupport.id, siteId: siteQ!.id });
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      VALUES (${q1.id}, ${f.gPartner}, ${quickSupport.id}, 'dynamic_rule')
    `);
    const automation = await partnerWide(f.gPartner);

    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));

    expect(r).toEqual({ deviceIds: expect.any(Array), warnings: [], problems: [] });
    expect([...r.deviceIds].sort()).toEqual([f.a1, f.b1].sort());
  });

  it('restricted to one device, resolves exactly that device among two stored members, and nothing for a non-member', async () => {
    // Two members in the same organization, so narrowing the owner organizations alone cannot drop a2.
    const gTwo = await seedPartnerGroup(f.partnerId, all(rule('osType', 'equals', 'windows')), ['osType'], [
      { deviceId: f.a1, orgId: f.orgA }, { deviceId: f.a2, orgId: f.orgA },
    ]);
    const automation = await partnerWide(gTwo);

    const member = await asSystem(() => resolveAutomationTargetsDetailed(automation, { onlyDevice: { deviceId: f.a1, orgId: f.orgA } }));
    expect(member).toEqual({ deviceIds: [f.a1], warnings: [], problems: [] });

    const nonMember = await asSystem(() => resolveAutomationTargetsDetailed(automation, { onlyDevice: { deviceId: f.b1, orgId: f.orgB } }));
    expect(nonMember).toEqual({ deviceIds: [], warnings: [], problems: [] });
  });

  it('a membership is read only from stored rows: a device the rules would match but that holds no row is not run', async () => {
    const automation = await partnerWide(f.gPartner);
    // a2 is windows, as the group's rule asks, but no evaluation stored it as a member.
    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));

    expect(r.deviceIds).not.toContain(f.a2);
  });
});

describe('a partner group the execution-target gate refuses', () => {
  // A hostname group is refused only while reviewed groups do not run; these
  // tests turn them off (the test switch) to cover the refusal path.
  beforeEach(() => __setReviewedGroupsExecuteForTest(false));
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  it('resolves no devices and fails the run visibly, with the gate\'s warning and audit entry', async () => {
    const automation = await partnerWide(f.gRefused);

    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));
    expect(r.deviceIds).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining(`Device group ${f.gRefused} was excluded from this execution target`)]);
    expect(r.problems).toEqual([expect.stringMatching(/refused as an execution target; nothing was run/)]);

    const { run, targetDeviceIds } = await asSystem(() => createAutomationRunRecord({ automation, triggeredBy: 'manual:test' }));
    expect(targetDeviceIds).toEqual([]);
    expect(await executeAutomationRun(run.id, targetDeviceIds)).toMatchObject({ status: 'failed' });
    const stored = await storedRun(run.id);
    expect(stored.status).toBe('failed');
    expect(stored.devicesTargeted).toBe(0);
    expect(JSON.stringify(stored.logs)).toContain(`Device group ${f.gRefused} was excluded`);

    const audits = await auditRows(f.gRefused);
    expect(audits.map((row) => row.details)).toEqual([
      expect.objectContaining({ reason: 'refused_fields', refusedFields: ['hostname'], causeGroupId: f.gRefused }),
    ]);
  });

  it('a group whose rules reference a refused group behaves the same, naming the referenced group', async () => {
    const automation = await partnerWide(f.gReferencing);

    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));
    expect(r.deviceIds).toEqual([]);
    expect(r.problems).toEqual([expect.stringMatching(/refused as an execution target/)]);
    expect(r.warnings.join(' ')).toContain(f.gRefused);

    const { run } = await asSystem(() => createAutomationRunRecord({ automation, triggeredBy: 'manual:test' }));
    expect((await storedRun(run.id)).status).toBe('failed');
    const audits = await auditRows(f.gReferencing);
    for (const row of audits) expect(row.details).toMatchObject({ causeGroupId: f.gRefused });
  });

  it('beside an accepted group: runs on the accepted group\'s members only, with the warning', async () => {
    // The refused group has its own member (a2), which the accepted group does not hold.
    const gRefusedA2 = await seedPartnerGroup(f.partnerId, all(rule('hostname', 'contains', 'host')), ['hostname'], [
      { deviceId: f.a2, orgId: f.orgA },
    ]);
    const automation = await partnerWide(f.gPartner, gRefusedA2);

    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));

    expect([...r.deviceIds].sort()).toEqual([f.a1, f.b1].sort());
    expect(r.deviceIds).not.toContain(f.a2);
    expect(r.problems).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining(gRefusedA2)]);
    const { targetDeviceIds } = await asSystem(() => createAutomationRunRecord({ automation, triggeredBy: 'manual:test' }));
    expect([...targetDeviceIds].sort()).toEqual([f.a1, f.b1].sort());
  });
});

describe('the owner check runs before any membership is read', () => {
  it.each([
    ['another partner\'s group', () => [f.gOtherPartner]],
    ['an organization group', () => [f.gOrgA]],
    ['an unknown id', () => [randomUUID()]],
    ['its own group beside another partner\'s group', () => [f.gPartner, f.gOtherPartner]],
  ])('%s resolves nothing and fails the run, naming the id', async (_label, ids) => {
    const groupIds = ids();
    const automation = await partnerWide(...groupIds);

    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));

    expect(r.deviceIds).toEqual([]);
    expect(r.problems).toEqual([expect.stringMatching(/not supported on partner-wide/)]);
    expect(r.problems[0]).toContain(groupIds[groupIds.length - 1]);
    expect(r.problems[0]).not.toContain(f.gPartner);
    const { run } = await asSystem(() => createAutomationRunRecord({ automation, triggeredBy: 'manual:test' }));
    expect((await storedRun(run.id)).status).toBe('failed');
  });

  it('an organization-owned automation keeps refusing a partner group', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, partnerId: null, groupIds: [f.gPartner] });

    const r = await asSystem(() => resolveAutomationTargetsDetailed(automation));

    expect(r.deviceIds).toEqual([]);
    expect(r.problems.join(' ')).toContain(f.gPartner);
  });
});

describe('save-time validation in the partner caller\'s own context', () => {
  const validate = (groupIds: string[]) => withDbAccessContext(partnerContext(f.partnerId, [f.orgA, f.orgB]), () =>
    validateAutomationTargetConditions({
      caller: {
        scope: 'partner', orgId: null, partnerId: f.partnerId, partnerOrgAccess: 'all',
        accessibleOrgIds: [f.orgA, f.orgB], canAccessOrg: (id: string) => id === f.orgA || id === f.orgB,
      },
      owner: { orgId: null, partnerId: f.partnerId },
      conditions: { type: 'groups', groupIds },
    }));

  it('accepts the partner\'s own groups, warning about one refused only for a device-reported field', async () => {
    await expect(validate([f.gPartner, f.gRefused])).resolves.toEqual({
      ok: true,
      warnings: [
        `Device group ${f.gRefused} was excluded from this execution target because its rules match on ` +
          'agent-reported field(s) (hostname) that the device reports about itself; a device group used as an ' +
          'execution target must key on server-controlled or low-risk agent-reported fields only.',
      ],
    });
  });

  it('accepts an owned group written with uppercase hex', async () => {
    await expect(validate([f.gPartner.toUpperCase()])).resolves.toEqual({ ok: true });
  });

  it('answers PARTNER_GROUP_TARGET_UNSUPPORTED for another partner\'s group, the same as an unknown id', async () => {
    const foreign = await validate([f.gPartner, f.gOtherPartner]);
    expect(foreign).toMatchObject({ ok: false, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [f.gOtherPartner] });
    const unknownId = randomUUID();
    const unknown = await validate([unknownId]);
    expect(unknown).toMatchObject({ ok: false, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [unknownId] });
    expect(foreign.ok === false && foreign.error.replace(f.gOtherPartner, 'ID'))
      .toBe(unknown.ok === false && unknown.error.replace(unknownId, 'ID'));
  });

  it('refuses an organization group, steering to all devices or a filter', async () => {
    await expect(validate([f.gOrgA])).resolves.toMatchObject({ ok: false, code: 'INVALID_TARGET', groupIds: [f.gOrgA] });
  });

  it('beside an unknown id, an organization group is checked first and named alone', async () => {
    const unknownId = randomUUID();
    await expect(validate([unknownId, f.gOrgA])).resolves.toMatchObject({ ok: false, code: 'INVALID_TARGET', groupIds: [f.gOrgA] });
    await expect(validate([unknownId])).resolves.toMatchObject({ ok: false, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [unknownId] });
  });
});
