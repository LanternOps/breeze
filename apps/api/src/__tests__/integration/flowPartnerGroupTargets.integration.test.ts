/**
 * #14682: partner-wide flows target partner-wide device groups, against real
 * Postgres (breeze_app, forced RLS).
 *
 * Partner P has organizations A and B; partner Q has organization C. A partner
 * group of P has members in A and B. Proves:
 *  1. a partner flow run in A resolves only A's members, through
 *     `resolve_targets` and `run_script_on_targets`, both selectors;
 *  2. under the run-org context RLS alone keeps B's members out, even when
 *     the app layer asks for A and B;
 *  3. a reviewed partner group runs only on A's admitted devices;
 *  4. the flow and a partner-wide automation narrowed to A resolve the same set;
 *  5. an organization flow of A naming the group is refused at save, at run
 *     revalidation and by the resolver;
 *  6. partner Q's group is refused the same way in P's flow;
 *  7. a selected-access partner user cannot save the partner flow;
 *  and the pre-approval digest (Task 3): members joining or leaving under the
 *  same rule need no new approval; a rule edit pauses the run with
 *  `binding_drift` and dispatches nothing.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Job } from 'bullmq';
import { FLEET_MAX_TARGETS } from '@breeze/shared';

const h = vi.hoisted(() => ({
  enqueueFlowRunSlice: vi.fn(async (_runId: string, _opts?: { delayMs?: number }) => 'job'),
}));
vi.mock('../../jobs/flowRunQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/flowRunQueue')>()),
  enqueueFlowRunSlice: h.enqueueFlowRunSlice,
}));
// publishEvent writes to a Redis stream; nothing here asserts on it.
vi.mock('../../services/eventBus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/eventBus')>();
  return {
    ...actual,
    publishEvent: vi.fn(async () => 'evt-mock'),
    getEventBus: () => ({ subscribe: () => () => undefined }) as never,
  };
});

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { flowRuns, flowRunSteps, flows, scriptExecutions, scripts } from '../../db/schema';
import type { FlowRunRow } from '../../db/schema/flowRuns';
import { processFlowRunJob } from '../../jobs/flowRunner';
import type { FlowRunJobData } from '../../jobs/queueSchemas';
import { resolvePartnerAutomationGroupTargets } from '../../services/automationRuntimePartnerGroups';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import { revalidateRenderedStep, validateFlowDocument, type FlowStepPin } from '../../services/flowValidator';
import { executeResolveTargets } from '../../services/flows/builtins/resolveTargets';
import { resolveFleetSelection } from '../../services/flows/builtins/runScriptOnTargets';
import { resolveFleetFilterOnce, resolveTargetsOnce } from '../../services/flows/builtins/fleetTargets';
import type { BuiltinContext } from '../../services/flows/builtins/types';
import { flowDbAccessContext } from '../../services/flows/flowAuthContext';
import { startManualRun } from '../../services/flows/runService';
import { saveDraftFlow } from '../../services/flows/service';
import { enableFlow } from '../../services/flows/versions';
import { judgePartnerGroupTargets, readPartnerGroupMembers } from '../../services/partnerGroupTargets';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../../services/partnerWideAccess';
import {
  assignUserToPartner,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';
import { interactivePartnerAuth, partnerContext } from './helpers/flowRls';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const ENV_KEYS = ['FLOWS_ENABLED', 'DB_CONTEXTLESS_WRITE_STRICT'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.FLOWS_ENABLED = 'true';
  process.env.DB_CONTEXTLESS_WRITE_STRICT = 'true';
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const rule = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const sorted = (ids: readonly string[]) => [...ids].sort();

async function seedPartnerGroup(partnerId: string, filter: unknown, fieldsUsed: string[], members: Array<{ deviceId: string; orgId: string }>): Promise<string> {
  const [group] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, partner_id, name, type, site_id, parent_id,
      filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
    VALUES (NULL, ${partnerId}, ${`partner-group-${randomUUID().slice(0, 8)}`}, 'dynamic', NULL, NULL,
      ${JSON.stringify(filter)}::jsonb, ${`{${fieldsUsed.join(',')}}`}::text[], 1, 1)
    RETURNING id
  `);
  for (const member of members) await addMember(group!.id, member.deviceId, member.orgId);
  return group!.id;
}

async function addMember(groupId: string, deviceId: string, orgId: string): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    VALUES (${deviceId}, ${groupId}, ${orgId}, 'dynamic_rule')
  `);
}

async function removeMember(groupId: string, deviceId: string): Promise<void> {
  await getTestDb().execute(sql`DELETE FROM device_group_memberships WHERE group_id = ${groupId}::uuid AND device_id = ${deviceId}::uuid`);
}

async function admit(groupId: string, deviceId: string, orgId: string): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, 'admitted', 1)
  `);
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
  const device = async (orgId: string, siteId: string, hostname: string) => (await createDevice({ orgId, siteId, hostname })).id;
  const a1 = await device(orgA.id, siteA!.id, 'pos-a1');
  const a2 = await device(orgA.id, siteA!.id, 'pos-a2');
  const a3 = await device(orgA.id, siteA!.id, 'pos-a3');
  const b1 = await device(orgB.id, siteB!.id, 'pos-b1');
  const c1 = await device(orgC.id, siteC!.id, 'pos-c1');
  // Keyed on a server-controlled field: an ordinary group, run on its stored members.
  const gPartner = await seedPartnerGroup(p.id, all(rule('osType', 'equals', 'windows')), ['osType'], [
    { deviceId: a1, orgId: orgA.id }, { deviceId: a2, orgId: orgA.id }, { deviceId: b1, orgId: orgB.id },
  ]);
  // Keyed on a field the device reports about itself: a reviewed group, run on admitted devices.
  const gReviewed = await seedPartnerGroup(p.id, all(rule('hostname', 'contains', 'pos')), ['hostname'], [
    { deviceId: a1, orgId: orgA.id }, { deviceId: a2, orgId: orgA.id }, { deviceId: b1, orgId: orgB.id },
  ]);
  await admit(gReviewed, a1, orgA.id);
  await admit(gReviewed, b1, orgB.id);
  const gOtherPartner = await seedPartnerGroup(q.id, all(rule('osType', 'equals', 'windows')), ['osType'], [{ deviceId: c1, orgId: orgC.id }]);
  const orgGroup = async (orgId: string, deviceId: string) => {
    const [group] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, name, type) VALUES (${orgId}, ${`org-group-${randomUUID().slice(0, 8)}`}, 'static') RETURNING id
    `);
    await getTestDb().execute(sql`INSERT INTO device_group_memberships (device_id, group_id, org_id) VALUES (${deviceId}, ${group!.id}, ${orgId})`);
    return group!.id;
  };
  const gOrgA = await orgGroup(orgA.id, a1);
  const gOrgC = await orgGroup(orgC.id, c1);

  const role = await createRole({ scope: 'partner', partnerId: p.id });
  await grantRolePermissions(role.id, [
    { resource: 'scripts', action: 'execute' },
    { resource: 'scripts', action: 'read' },
    { resource: 'devices', action: 'read' },
    { resource: 'automations', action: 'read' },
    { resource: 'automations', action: 'write' },
  ]);
  const admin = await createUser({ partnerId: p.id, email: `pfg-all-${randomUUID()}@partnerflow.test` });
  await assignUserToPartner(admin.id, p.id, role.id, 'all');
  const selected = await createUser({ partnerId: p.id, email: `pfg-sel-${randomUUID()}@partnerflow.test` });
  await assignUserToPartner(selected.id, p.id, role.id, 'selected');
  const [script] = await withSystemDbAccessContext(() => db.insert(scripts).values({
    orgId: null, partnerId: p.id, name: `Partner fix ${randomUUID().slice(0, 8)}`, language: 'powershell', content: 'Write-Output fixed',
    osTypes: ['windows'], runAs: 'system', timeoutSeconds: 60, createdBy: admin.id,
  }).returning({ id: scripts.id }));
  return {
    partnerId: p.id, otherPartnerId: q.id, orgA: orgA.id, orgB: orgB.id, orgC: orgC.id,
    a1, a2, a3, b1, c1, gPartner, gReviewed, gOtherPartner, gOrgA, gOrgC,
    admin: { id: admin.id, email: admin.email }, selected: { id: selected.id, email: selected.email }, roleId: role.id,
    scriptId: script!.id,
  };
}

let f: Awaited<ReturnType<typeof seed>>;

beforeEach(async () => {
  h.enqueueFlowRunSlice.mockClear().mockResolvedValue('job');
  resetRefusedExecutionGroupAuditThrottle();
  __setReviewedGroupsExecuteForTest(null);
  if (!process.env.DATABASE_URL) return;
  f = await seed();
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));

const partnerOwner = () => ({ orgId: null, partnerId: f.partnerId });
const orgOwner = () => ({ orgId: f.orgA, partnerId: f.partnerId });
const runA = () => ({ orgId: f.orgA, partnerId: f.partnerId });
const inRunOrgA = <T>(fn: () => Promise<T>) => withDbAccessContext(flowDbAccessContext(f.orgA, f.partnerId), fn);

function builtinCtx(owner: { orgId: string | null; partnerId: string }): BuiltinContext {
  return {
    run: { id: randomUUID(), orgId: f.orgA, flowId: randomUUID() },
    owner,
    auth: { partnerId: f.partnerId },
    step: { id: 'targets' },
  } as unknown as BuiltinContext;
}

async function viaResolveTargets(groupId: string, owner = partnerOwner()): Promise<string[]> {
  const out = await executeResolveTargets({ target: { type: 'groups', groupIds: [groupId] } } as never, builtinCtx(owner));
  if (out.kind !== 'completed') throw new Error(`resolve_targets did not complete: ${JSON.stringify(out)}`);
  return sorted((out.output as { dispatchedDeviceIds: string[] }).dispatchedDeviceIds);
}

async function viaRunScriptOnTargets(selector: Record<string, unknown>, owner = partnerOwner()): Promise<string[]> {
  const selection = await resolveFleetSelection({ scriptId: f.scriptId, whenOffline: 'queue', ...selector } as never, builtinCtx(owner));
  if (selection.kind !== 'set') throw new Error(`run_script_on_targets selection refused: ${JSON.stringify(selection)}`);
  return sorted(selection.found);
}

const resolveStep = (groupId: string) => ({ id: 'targets', tool: 'resolve_targets', input: { target: { type: 'groups', groupIds: [groupId] } }, approval: 'default', onFailure: 'stop', timeoutSec: 60 });
const runStep = (input: Record<string, unknown>) => ({ id: 'fix', tool: 'run_script_on_targets', input: { scriptId: f.scriptId, whenOffline: 'queue', ...input }, approval: 'default', onFailure: 'continue', timeoutSec: 300 });
const doc = (steps: unknown[]) => ({ version: 1, name: 'Partner fleet fix', trigger: { type: 'manual' }, inputs: [], steps });
const RESOLVE_PIN: FlowStepPin = { stepId: 'targets', tool: 'resolve_targets', source: 'builtin', tier: 1, approvalScope: null };
const RUN_PIN: FlowStepPin = { stepId: 'fix', tool: 'run_script_on_targets', source: 'builtin', tier: 3, approvalScope: 'supervised' };

describe('a partner-wide flow on its partner\'s group (#14682, real Postgres)', () => {
  runDb('1. a run in A resolves only A\'s members, through resolve_targets and run_script_on_targets, both selectors', async () => {
    const expected = sorted([f.a1, f.a2]);
    expect(await viaResolveTargets(f.gPartner)).toEqual(expected);
    expect(await viaRunScriptOnTargets({ target: { type: 'groups', groupIds: [f.gPartner] } })).toEqual(expected);
    expect(await viaRunScriptOnTargets({ fleetFilter: { groupId: f.gPartner } })).toEqual(expected);
    // The filter's other fields still apply beside the group.
    expect(await viaRunScriptOnTargets({ fleetFilter: { groupId: f.gPartner, osType: 'macos' } })).toEqual([]);
  });

  runDb('2. under the run-org context, RLS keeps B\'s members out even when the app layer asks for A and B', async () => {
    await inRunOrgA(async () => {
      // The gate's member read sees only A's memberships.
      const judged = await judgePartnerGroupTargets(f.partnerId, [f.gPartner]);
      expect(judged.groups.map((g) => [g.groupId, sorted(g.deviceIds)])).toEqual([[f.gPartner, sorted([f.a1, f.a2])]]);
      // Asked for B's device and organization too, the device read still returns A's only.
      const members = await readPartnerGroupMembers({
        partnerId: f.partnerId,
        groups: [{ groupId: f.gPartner, deviceIds: [f.a1, f.a2, f.b1] }],
        ownerOrgIds: [f.orgA, f.orgB],
      });
      expect(sorted(members.map((m) => m.deviceId))).toEqual(sorted([f.a1, f.a2]));
      expect(new Set(members.map((m) => m.orgId))).toEqual(new Set([f.orgA]));
    });
  });

  runDb('3a. while reviewed groups do not run, a reviewed partner group is refused at save and resolves nothing', async () => {
    __setReviewedGroupsExecuteForTest(false);
    const saved = await validateFlowDocument(doc([runStep({ fleetFilter: { groupId: f.gReviewed } })]), { owner: partnerOwner() });
    expect(saved.issues.map((i) => [i.code, i.pointer])).toContainEqual(['input_invalid', '/steps/0/input/fleetFilter/groupId']);
    const resolved = await resolveTargetsOnce(runA(), { target: { type: 'groups', groupIds: [f.gReviewed] } }, partnerOwner());
    expect(resolved.deviceIds).toEqual([]);
    expect(resolved.problems).toEqual(['Every target device group was refused as an execution target; nothing was run']);
  });

  runDb('3. a reviewed partner group runs only on A\'s admitted devices', async () => {
    __setReviewedGroupsExecuteForTest(true);
    expect(await viaResolveTargets(f.gReviewed)).toEqual([f.a1]);
    expect(await viaRunScriptOnTargets({ fleetFilter: { groupId: f.gReviewed } })).toEqual([f.a1]);
    await admit(f.gReviewed, f.a2, f.orgA);
    expect(await viaRunScriptOnTargets({ target: { type: 'groups', groupIds: [f.gReviewed] } })).toEqual(sorted([f.a1, f.a2]));
  });

  runDb('4. parity: the automation resolver narrowed to A and the flow return the same set', async () => {
    __setReviewedGroupsExecuteForTest(true);
    for (const groupId of [f.gPartner, f.gReviewed]) {
      const automation = await inRunOrgA(() => resolvePartnerAutomationGroupTargets({
        partnerId: f.partnerId, groupIds: [groupId], loadOwnerOrgIds: async () => [f.orgA],
      }));
      expect(automation.problems).toEqual([]);
      expect(await viaResolveTargets(groupId), groupId).toEqual(sorted(automation.deviceIds));
    }
  });

  runDb('5. an organization flow of A naming the group is refused at save, at run and by the resolver', async () => {
    const saved = await validateFlowDocument(doc([resolveStep(f.gPartner), runStep({ fleetFilter: { groupId: f.gPartner } })]), { owner: orgOwner() });
    expect(saved.issues.filter((i) => i.code === 'reference_not_owned').map((i) => i.pointer).sort()).toEqual([
      '/steps/0/input/target/groupIds/0',
      '/steps/1/input/fleetFilter/groupId',
    ]);
    // Templated, it is refused when the step renders.
    expect(await revalidateRenderedStep(RESOLVE_PIN, { target: { type: 'groups', groupIds: [f.gPartner] } }, { owner: orgOwner(), runOrgId: f.orgA }))
      .toMatchObject({ ok: false, code: 'reference_not_owned' });
    expect(await revalidateRenderedStep(RUN_PIN, { scriptId: f.scriptId, whenOffline: 'queue', fleetFilter: { groupId: f.gPartner } }, { owner: orgOwner(), runOrgId: f.orgA }))
      .toMatchObject({ ok: false, code: 'reference_not_owned' });
    expect((await resolveTargetsOnce(runA(), { target: { type: 'groups', groupIds: [f.gPartner] } }, orgOwner())).deviceIds).toEqual([]);
    expect((await resolveFleetFilterOnce(runA(), { groupId: f.gPartner }, FLEET_MAX_TARGETS, orgOwner())).problems).toEqual([
      'The device group this filter names is not available to this flow run.',
    ]);
  });

  runDb('6. partner Q\'s group is refused in P\'s flow at save, at run and by the resolver, as a missing group is', async () => {
    const missing = randomUUID();
    const saved = await validateFlowDocument(doc([resolveStep(f.gOtherPartner), runStep({ fleetFilter: { groupId: missing } })]), { owner: partnerOwner() });
    expect(saved.issues.map((i) => [i.code, i.pointer])).toEqual(expect.arrayContaining([
      ['reference_not_owned', '/steps/0/input/target/groupIds/0'],
      ['reference_not_owned', '/steps/1/input/fleetFilter/groupId'],
    ]));
    const foreign = await revalidateRenderedStep(RESOLVE_PIN, { target: { type: 'groups', groupIds: [f.gOtherPartner] } }, { owner: partnerOwner(), runOrgId: f.orgA });
    expect(foreign).toMatchObject({ ok: false, code: 'reference_not_owned' });
    expect(await revalidateRenderedStep(RESOLVE_PIN, { target: { type: 'groups', groupIds: [missing] } }, { owner: partnerOwner(), runOrgId: f.orgA })).toEqual(foreign);
    const resolved = await resolveTargetsOnce(runA(), { target: { type: 'groups', groupIds: [f.gOtherPartner] } }, partnerOwner());
    expect(resolved.deviceIds).toEqual([]);
    expect(resolved.problems).toHaveLength(1);
  });

  runDb('6b. at save an organization group of P says so; another partner\'s organization group reads as not available', async () => {
    const saved = await validateFlowDocument(doc([resolveStep(f.gOrgA), resolveStep(f.gOrgC)].map((s, i) => ({ ...s, id: `targets${i}` }))), { owner: partnerOwner() });
    expect(saved.issues.filter((i) => i.pointer?.includes('/target/groupIds/')).map((i) => [i.code, i.pointer])).toEqual([
      ['group_in_partner_flow', '/steps/0/input/target/groupIds/0'],
      ['reference_not_owned', '/steps/1/input/target/groupIds/0'],
    ]);
  });

  runDb('6c. a partner group in a legacy condition of a partner flow is refused at save, at run and by the resolver', async () => {
    const conditions = [{ type: 'group', operator: 'is', value: f.gPartner }];
    const saved = await validateFlowDocument(doc([{ ...resolveStep(f.gPartner), input: { conditions } }]), { owner: partnerOwner() });
    expect(saved.issues.map((i) => [i.code, i.pointer])).toContainEqual(['group_in_partner_flow', '/steps/0/input/conditions/0/value']);
    expect(await revalidateRenderedStep(RESOLVE_PIN, { conditions }, { owner: partnerOwner(), runOrgId: f.orgA })).toMatchObject({ ok: false, code: 'reference_not_owned' });
    const resolved = await resolveTargetsOnce(runA(), { conditions: conditions as never }, partnerOwner());
    expect(resolved.deviceIds).toEqual([]);
    expect(resolved.problems.length).toBeGreaterThan(0);
  });

  runDb('7. a selected-access partner user cannot save the partner flow; an all-access one can', async () => {
    const document = doc([resolveStep(f.gPartner), runStep({ fleetFilter: { groupId: f.gPartner } })]);
    const orgs = [f.orgA, f.orgB];
    const denied = await withDbAccessContext(partnerContext(f.partnerId, orgs, f.selected.id), () =>
      saveDraftFlow(interactivePartnerAuth(f.partnerId, orgs, f.selected, 'selected'), { document, ownerScope: 'partner' } as never));
    expect(denied).toMatchObject({ saved: false, error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
    const saved = await withDbAccessContext(partnerContext(f.partnerId, orgs, f.admin.id), () =>
      saveDraftFlow(interactivePartnerAuth(f.partnerId, orgs, f.admin), { document, ownerScope: 'partner' } as never));
    expect(saved, JSON.stringify(saved)).toMatchObject({ saved: true });
  });
});

// ── Task 3: the pre-approval digest binds a partner group's rules only ──────

const orgsOfP = () => [f.orgA, f.orgB];
const adminAuth = () => interactivePartnerAuth(f.partnerId, orgsOfP(), f.admin, 'all', f.roleId);
const asAdmin = <T>(fn: () => Promise<T>) => withDbAccessContext(partnerContext(f.partnerId, orgsOfP(), f.admin.id), fn);

async function enabledPartnerFlow(groupId: string): Promise<string> {
  const definition = doc([runStep({ target: { type: 'groups', groupIds: [groupId] } })]);
  const [draft] = await withSystemDbAccessContext(() => db.insert(flows).values({
    orgId: null, partnerId: f.partnerId, slug: `pfg_${randomUUID().replace(/-/g, '').slice(0, 10)}`, name: definition.name, definition, effectiveTier: 3,
  }).returning({ id: flows.id }));
  const enabled = await asAdmin(() => enableFlow(adminAuth(), draft!.id, { expectedVersion: 1, preApprovedStepIds: ['fix'], fleetMaxTargets: { fix: 10 } }));
  if (!enabled.ok) throw new Error(`enableFlow refused: ${JSON.stringify(enabled)}`);
  return draft!.id;
}

async function runInA(flowId: string): Promise<FlowRunRow> {
  const started = await asAdmin(() => startManualRun(adminAuth(), flowId, { inputs: {}, orgId: f.orgA }, 'ui'));
  if (!started.ok) throw new Error(`startManualRun refused: ${JSON.stringify(started)}`);
  await processFlowRunJob({ id: `it-${randomUUID()}`, name: 'flow-run-slice', data: { runId: started.runId } } as unknown as Job<FlowRunJobData>);
  const [run] = await withSystemDbAccessContext(() => db.select().from(flowRuns).where(eq(flowRuns.id, started.runId)));
  return run!;
}

const headStep = async (runId: string) =>
  (await withSystemDbAccessContext(() => db.select().from(flowRunSteps).where(eq(flowRunSteps.runId, runId)))).find((r) => r.itemIndex === null)!;
const dispatchedTo = async (deviceIds: string[]) => sorted((await withSystemDbAccessContext(() => db.select({ deviceId: scriptExecutions.deviceId })
  .from(scriptExecutions).where(and(inArray(scriptExecutions.deviceId, deviceIds), eq(scriptExecutions.scriptId, f.scriptId))))).map((e) => e.deviceId));
const clearDispatches = () => getTestDb().execute(sql`DELETE FROM script_executions WHERE script_id = ${f.scriptId}::uuid`);

describe('the pre-approval digest of a partner group (#14682 Task 3, real Postgres)', () => {
  runDb('(a) stored members joining and leaving under the same rule need no new approval', async () => {
    const flowId = await enabledPartnerFlow(f.gPartner);
    const first = await runInA(flowId);
    expect(first, JSON.stringify({ error: first.error })).toMatchObject({ status: 'completed', errorCode: null });
    expect(await headStep(first.id)).toMatchObject({ status: 'completed', approvalMode: 'pre_approved' });
    expect(await dispatchedTo([f.a1, f.a2, f.a3, f.b1])).toEqual(sorted([f.a1, f.a2]));

    await clearDispatches();
    await addMember(f.gPartner, f.a3, f.orgA);
    await removeMember(f.gPartner, f.a2);
    const second = await runInA(flowId);
    expect(second, JSON.stringify({ error: second.error })).toMatchObject({ status: 'completed', errorCode: null });
    expect(await headStep(second.id)).toMatchObject({ approvalMode: 'pre_approved' });
    expect(await dispatchedTo([f.a1, f.a2, f.a3, f.b1])).toEqual(sorted([f.a1, f.a3]));
  });

  runDb('(a) an admission under the same rule of a reviewed group needs no new approval', async () => {
    __setReviewedGroupsExecuteForTest(true);
    const flowId = await enabledPartnerFlow(f.gReviewed);
    const first = await runInA(flowId);
    expect(first, JSON.stringify({ error: first.error })).toMatchObject({ status: 'completed', errorCode: null });
    expect(await dispatchedTo([f.a1, f.a2, f.b1])).toEqual([f.a1]);

    await clearDispatches();
    await admit(f.gReviewed, f.a2, f.orgA);
    const second = await runInA(flowId);
    expect(second, JSON.stringify({ error: second.error })).toMatchObject({ status: 'completed', errorCode: null });
    expect(await headStep(second.id)).toMatchObject({ approvalMode: 'pre_approved' });
    expect(await dispatchedTo([f.a1, f.a2, f.b1])).toEqual(sorted([f.a1, f.a2]));
  });

  runDb('(b) a rule edit stops the next run with binding_drift and dispatches nothing', async () => {
    const flowId = await enabledPartnerFlow(f.gPartner);
    await getTestDb().execute(sql`
      UPDATE device_groups
         SET filter_conditions = ${JSON.stringify(all(rule('osType', 'equals', 'macos')))}::jsonb,
             filter_revision = filter_revision + 1, evaluated_revision = evaluated_revision + 1
       WHERE id = ${f.gPartner}::uuid
    `);
    const run = await runInA(flowId);
    expect(run, JSON.stringify({ error: run.error })).toMatchObject({ status: 'failed', errorCode: 'binding_drift' });
    expect(JSON.stringify(run.error)).toContain('dynamic group definition changed');
    expect(await dispatchedTo([f.a1, f.a2, f.a3, f.b1])).toEqual([]);
  });
});
