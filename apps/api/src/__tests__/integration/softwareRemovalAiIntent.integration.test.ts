/**
 * Real-Postgres proof of the AI software-removal chain (#8959 W7):
 * `manage_software_inventory` action `remove`, Tier 3 supervised, one approver.
 *
 * Drives a REAL intent (`createActionIntent`), approval through the REAL
 * approvals route and the REAL release (`releaseApprovedIntent`). Nothing is
 * faked: the real `manage_software_inventory` handler runs at release, calls
 * `createRemovalRuns`, and queues through `aiQueueCommandForExecution`.
 *
 *   1. approve then release runs EXACTLY the pinned device ids: a device that
 *      reports the title but was not in the approved set is never touched; the
 *      commands carry the removal run id, the software_inventory source and the
 *      AI origin columns; one run records the requester;
 *   1b. keepRemoving arms the org's Default Blocklist for the title and every command carries its policy id;
 *   2. an intent whose stored device set differs from the set its pinned effect
 *      digest was computed for fails closed at release: no command, no run;
 *   3. a caller without devices.execute is refused before an intent exists;
 *   4. `keepRemoving: true` without devices.write is refused at the permission
 *      check and writes nothing (no run, no software_policies row).
 *
 *   5. `keep_removing_off` (#14640), approved and released, turns the flag off, keeps the title on the list, cancels
 *      its queued automatic uninstall, records the requester, and leaves a second organization's list alone; a
 *      caller without devices.write or devices.execute is refused.
 *
 * Every refusal has a CONTROL that lands the same call for a caller the guard admits.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { permissions, rolePermissions } from '../../db/schema';
import {
  actionIntents, approvalRequests, deviceCommands, devices, organizations, softwareInventory, softwarePolicies,
  softwarePolicyAudit, softwareRemovalRuns, softwareRemovalRunTargets,
} from '../../db/schema';
import { getTestDb } from './setup';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { resolveInventoryActionOrgName } from '../../services/actionIntents/approvalOrgName';
import { canonicalizeArguments, computeArgumentDigest } from '../../services/actionIntents/canonicalize';
import { checkToolPermission } from '../../services/aiGuardrails';
import { executeTool } from '../../services/aiTools';
import { clearPermissionCache, PERMISSIONS } from '../../services/permissions';
import { buildDbAccessContext, buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import {
  assignUserToOrganization, createOrganization, createPartner, createRole, createSite, createUser,
  grantRolePermissions,
} from './db-utils';
import { approvalRoutes } from '../../routes/approvals';
import { releaseApprovedIntent } from '../../jobs/intentReleaseWorker';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const TOOL = 'manage_software_inventory';
const TITLE = 'Zoom';
const VENDOR = 'Zoom Video Communications';

interface Actor { id: string; email: string; roleId: string }
interface Fixture {
  /** The AI session every intent in this fixture is minted under; commands must carry it. */
  sessionId: string;
  partnerId: string; orgId: string; d1: string; d2: string; d3: string;
  full: Actor; noExecute: Actor; noWrite: Actor;
}

function authFor(f: Fixture, a: Actor): AuthContext {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures([f.orgId]);
  return {
    principal: { kind: 'user_session' },
    user: { id: a.id, email: a.email, name: 'Test User', isPlatformAdmin: false },
    token: {
      sub: a.id, email: a.email, roleId: a.roleId, orgId: f.orgId, partnerId: f.partnerId,
      scope: 'organization', type: 'access', mfa: true,
    },
    partnerId: f.partnerId, orgId: f.orgId, scope: 'organization',
    accessibleOrgIds: [f.orgId], orgCondition, canAccessOrg,
    aiOrigin: { kind: 'ai_assistant', sessionId: f.sessionId },
  } as unknown as AuthContext;
}

async function accessTokenFor(f: Fixture, a: Actor): Promise<string> {
  const payload: Omit<TokenPayload, 'type'> = {
    sub: a.id, email: a.email, roleId: a.roleId, orgId: f.orgId, partnerId: f.partnerId,
    scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  };
  return createAccessToken(payload);
}

async function seedActor(partnerId: string, orgId: string, perms: Array<{ resource: string; action: string }>): Promise<Actor> {
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, perms);
  const user = await createUser({ partnerId, orgId, email: `swrm-${randomUUID()}@example.test` });
  await assignUserToOrganization(user.id, orgId, role.id);
  await clearPermissionCache(user.id);
  return { id: user.id, email: user.email, roleId: role.id };
}

async function seedDevice(orgId: string, siteId: string): Promise<string> {
  const [row] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: `swrm-${randomUUID()}`, hostname: `swrm-${randomUUID().slice(0, 8)}`,
    osType: 'windows', osVersion: '11', architecture: 'x86_64', agentVersion: '1.0.0', status: 'online',
  }).returning({ id: devices.id });
  return row!.id;
}

async function seedFixture(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const [d1, d2, d3] = [await seedDevice(org.id, site!.id), await seedDevice(org.id, site!.id), await seedDevice(org.id, site!.id)];
  for (const deviceId of [d1, d2, d3]) {
    await getTestDb().insert(softwareInventory).values({
      deviceId, orgId: org.id, name: TITLE, vendor: VENDOR, version: '6.0.1', lastSeen: new Date(),
      uninstallString: 'msiexec /x {ZOOM}',
    });
  }
  const read = PERMISSIONS.DEVICES_READ, write = PERMISSIONS.DEVICES_WRITE, exec = PERMISSIONS.DEVICES_EXECUTE;
  return {
    sessionId: randomUUID(),
    partnerId: partner.id, orgId: org.id, d1: d1!, d2: d2!, d3: d3!,
    full: await seedActor(partner.id, org.id, [read, write, exec]),
    noExecute: await seedActor(partner.id, org.id, [read, write]),
    noWrite: await seedActor(partner.id, org.id, [read, exec]),
  };
}

const removeInput = (f: Fixture, deviceIds: string[], extra: Record<string, unknown> = {}) => ({
  action: 'remove', orgId: f.orgId, softwareName: TITLE, vendor: VENDOR, deviceIds, ...extra,
});

async function readIntent(id: string) {
  return withSystemDbAccessContext(async () => {
    const [row] = await db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1);
    return row!;
  });
}

async function createIntent(f: Fixture, a: Actor, deviceIds: string[], extra: Record<string, unknown> = {}) {
  const snapshot = await createActionIntent(authFor(f, a), {
    toolName: TOOL, input: removeInput(f, deviceIds, extra), source: 'chat',
  });
  return snapshot;
}

async function approve(f: Fixture, a: Actor, approvalRowId: string): Promise<Response> {
  const token = await accessTokenFor(f, a);
  const app = new Hono();
  app.route('/approvals', approvalRoutes);
  return app.request(`/approvals/${approvalRowId}/approve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

const commandsFor = (f: Fixture) => getTestDb().select().from(deviceCommands)
  .where(inArray(deviceCommands.deviceId, [f.d1, f.d2, f.d3]));
const runsFor = (f: Fixture) => getTestDb().select().from(softwareRemovalRuns).where(eq(softwareRemovalRuns.orgId, f.orgId));

/**
 * The release path revalidates the REQUESTER's permission. The approvals route refuses to approve for a requester who
 * lacks the permission (403, asserted by the callers), so the only way to reach release is the real-world one: the
 * requester held the permission when the intent was minted and approved, and lost it before the release ran. This
 * mints and approves as a fresh requester holding all three permissions, revokes `revoke`, then releases.
 */
async function releaseAfterRevoking(revoke: { resource: string; action: string }, deviceIds: string[], extra: Record<string, unknown> = {}) {
  const requester = await seedActor(f.partnerId, f.orgId, [PERMISSIONS.DEVICES_READ, PERMISSIONS.DEVICES_WRITE, PERMISSIONS.DEVICES_EXECUTE]);
  const snapshot = await createIntent(f, requester, deviceIds, extra);
  expect(snapshot.status).toBe('pending_approval');
  const res = await approve(f, requester, snapshot.requesterApprovalRequestId!);
  expect(res.status, await res.clone().text()).toBe(200);
  expect((await readIntent(snapshot.id)).status).toBe('approved');

  await getTestDb().delete(rolePermissions).where(and(
    eq(rolePermissions.roleId, requester.roleId),
    inArray(rolePermissions.permissionId, getTestDb().select({ id: permissions.id }).from(permissions)
      .where(and(eq(permissions.resource, revoke.resource), eq(permissions.action, revoke.action)))),
  ));
  await clearPermissionCache(requester.id);

  await releaseApprovedIntent(snapshot.id);
  return readIntent(snapshot.id);
}

let f: Fixture;
beforeEach(async () => { f = await seedFixture(); });

describe('AI software removal: approve, pin, release (real Postgres, real handler)', () => {
  runDb('approve then release runs exactly the pinned device ids, with the AI origin and the requester recorded', async () => {
    const snapshot = await createIntent(f, f.full, [f.d2, f.d1]);
    expect(snapshot.status).toBe('pending_approval');
    const pending = await readIntent(snapshot.id);
    expect(pending.effectDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(await commandsFor(f)).toHaveLength(0);

    expect((await approve(f, f.full, snapshot.requesterApprovalRequestId!)).status).toBe(200);
    expect((await readIntent(snapshot.id)).status).toBe('approved');
    expect(await commandsFor(f)).toHaveLength(0);

    await releaseApprovedIntent(snapshot.id);
    const released = await readIntent(snapshot.id);
    expect(released.errorCode).toBeNull();
    expect(released.status).toBe('completed');

    const commands = await commandsFor(f);
    expect(commands.every((c) => c.type === 'software_uninstall')).toBe(true);
    expect(commands.map((c) => c.deviceId).sort()).toEqual([f.d1, f.d2].sort());
    const [run] = await runsFor(f);
    expect(await runsFor(f)).toHaveLength(1);
    for (const c of commands) {
      const payload = c.payload as Record<string, unknown>;
      expect(payload.source).toBe('software_inventory');
      expect(payload.removalRunId).toBe(run!.id);
      expect(c.aiInitiatorKind).toBe('ai_assistant');
      expect(c.aiSessionId).toBe(f.sessionId);
    }
    expect(run!.requestedByUserId).toBe(f.full.id);
    // Without keep removing the run names no list (#14781).
    expect(run).toMatchObject({ keepRemoving: false, policyId: null });
    const targets = await getTestDb().select().from(softwareRemovalRunTargets)
      .where(eq(softwareRemovalRunTargets.runId, run!.id));
    expect(targets.map((t) => t.targetDeviceUuid).sort()).toEqual([f.d1, f.d2].sort());
  });

  runDb('keepRemoving success: the Default Blocklist is armed for the title and the commands carry its policy id', async () => {
    const snapshot = await createIntent(f, f.full, [f.d1, f.d2], { keepRemoving: true });
    expect((await readIntent(snapshot.id)).effectDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.orgId, f.orgId))).toHaveLength(0);
    expect((await approve(f, f.full, snapshot.requesterApprovalRequestId!)).status).toBe(200);
    expect(await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.orgId, f.orgId))).toHaveLength(0);

    await releaseApprovedIntent(snapshot.id);
    const released = await readIntent(snapshot.id);
    expect(released.errorCode).toBeNull();
    expect(released.status).toBe('completed');

    const policies = await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.orgId, f.orgId));
    expect(policies).toHaveLength(1);
    const policy = policies[0]!;
    expect(policy.name).toBe('Default Blocklist');
    expect(policy.mode).toBe('blocklist');
    expect(policy.enforceMode).toBe(true);
    const rules = (policy.rules as { software: Array<Record<string, unknown>> }).software;
    const rule = rules.find((r) => r.name === TITLE);
    expect(rule, JSON.stringify(policy.rules)).toMatchObject({ name: TITLE, vendor: VENDOR, autoRemove: true });

    const commands = await commandsFor(f);
    expect(commands.map((c) => c.deviceId).sort()).toEqual([f.d1, f.d2].sort());
    const [run] = await runsFor(f);
    expect(await runsFor(f)).toHaveLength(1);
    // The run records keep removing and the list it armed (#14781).
    expect(run).toMatchObject({ keepRemoving: true, policyId: policy.id });
    for (const c of commands) {
      expect(c.type).toBe('software_uninstall');
      const payload = c.payload as Record<string, unknown>;
      expect(payload.policyId).toBe(policy.id);
      expect(payload.removalRunId).toBe(run!.id);
      expect(c.aiInitiatorKind).toBe('ai_assistant');
      expect(c.aiSessionId).toBe(f.sessionId);
    }
  });

  runDb('a device set that differs from the pinned digest fails closed: no command, no run', async () => {
    const snapshot = await createIntent(f, f.full, [f.d1, f.d2]);
    expect((await readIntent(snapshot.id)).effectDigest).toMatch(/^[0-9a-f]{64}$/);
    expect((await approve(f, f.full, snapshot.requesterApprovalRequestId!)).status).toBe(200);

    const widened = removeInput(f, [f.d1, f.d2, f.d3]);
    const widenedDigest = computeArgumentDigest(canonicalizeArguments(widened));
    // The row's content trigger refuses this edit; replica mode switches it off for this one transaction.
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.update(actionIntents)
        // argument_digest and the approval's bound digest are rewritten to match, so both argument checks
        // pass and only the pinned effect digest can catch the wider set.
        .set({ arguments: widened, argumentDigest: widenedDigest })
        .where(eq(actionIntents.id, snapshot.id));
      await tx.update(approvalRequests).set({ boundArgumentDigest: widenedDigest })
        .where(eq(approvalRequests.id, snapshot.requesterApprovalRequestId!));
    });
    const tampered = await readIntent(snapshot.id);
    expect((tampered.arguments as { deviceIds: string[] }).deviceIds).toHaveLength(3);

    await releaseApprovedIntent(snapshot.id);
    const released = await readIntent(snapshot.id);
    expect(released.status).toBe('failed');
    expect(released.errorCode).toBe('content_changed');
    expect(released.executedAt).toBeNull();
    expect(await commandsFor(f)).toHaveLength(0);
    expect(await runsFor(f)).toHaveLength(0);
  });

  runDb('a caller without devices.execute is refused and no intent is created; the full caller is admitted', async () => {
    const input = removeInput(f, [f.d1]);
    const denied = await checkToolPermission(TOOL, input, authFor(f, f.noExecute));
    expect(denied).toBe('Insufficient permissions: requires devices.execute');
    const intents = await withSystemDbAccessContext(() => db.select({ id: actionIntents.id }).from(actionIntents)
      .where(eq(actionIntents.requestedByUserId, f.noExecute.id)));
    expect(intents).toHaveLength(0);
    expect(await runsFor(f)).toHaveLength(0);
    expect(await commandsFor(f)).toHaveLength(0);

    // The approve route and the release path both refuse: release revalidates the REQUESTER's permission.
    // (Approving as the under-privileged requester is itself refused by the approvals route.)
    const unapproved = await createIntent(f, f.noExecute, [f.d1]);
    expect((await approve(f, f.noExecute, unapproved.requesterApprovalRequestId!)).status).toBe(403);
    const released = await releaseAfterRevoking(PERMISSIONS.DEVICES_EXECUTE, [f.d1]);
    expect(released.status).toBe('failed');
    expect(released.errorCode).toBe('rbac_denied');
    expect(released.executedAt).toBeNull();
    expect(await runsFor(f)).toHaveLength(0);
    expect(await commandsFor(f)).toHaveLength(0);

    // Control: the same call for the caller who holds devices.execute.
    expect(await checkToolPermission(TOOL, input, authFor(f, f.full))).toBeNull();
    expect((await createIntent(f, f.full, [f.d1])).status).toBe('pending_approval');
  });

  runDb('keepRemoving without devices.write is refused at the permission check and writes nothing', async () => {
    const keep = removeInput(f, [f.d1], { keepRemoving: true });
    const denied = await checkToolPermission(TOOL, keep, authFor(f, f.noWrite));
    expect(denied).toBe('Insufficient permissions: requires devices.write');
    expect(await runsFor(f)).toHaveLength(0);
    expect(await commandsFor(f)).toHaveLength(0);
    expect(await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.orgId, f.orgId))).toHaveLength(0);

    // The approve route and the release path both refuse: release revalidates the REQUESTER's permission.
    const unapproved = await createIntent(f, f.noWrite, [f.d1], { keepRemoving: true });
    expect((await approve(f, f.noWrite, unapproved.requesterApprovalRequestId!)).status).toBe(403);
    const released = await releaseAfterRevoking(PERMISSIONS.DEVICES_WRITE, [f.d1], { keepRemoving: true });
    expect(released.status).toBe('failed');
    expect(released.errorCode).toBe('rbac_denied');
    expect(released.executedAt).toBeNull();
    expect(await runsFor(f)).toHaveLength(0);
    expect(await commandsFor(f)).toHaveLength(0);
    expect(await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.orgId, f.orgId))).toHaveLength(0);

    // Control: the same user's remove WITHOUT keepRemoving passes the same check and creates an intent.
    expect(await checkToolPermission(TOOL, removeInput(f, [f.d1]), authFor(f, f.noWrite))).toBeNull();
    expect((await createIntent(f, f.noWrite, [f.d1])).status).toBe('pending_approval');
  });
});

describe('AI keep_removing_off: approve and release (#14640, real Postgres, real handler)', () => {
  const offInput = () => ({ action: 'keep_removing_off', orgId: f.orgId, softwareName: TITLE, vendor: VENDOR });

  /** A Default Blocklist that keeps removing the title and one other, with one queued automatic uninstall of each. */
  async function seedKept(orgId: string, deviceId: string) {
    const [policy] = await getTestDb().insert(softwarePolicies).values({
      orgId, name: 'Default Blocklist', mode: 'blocklist', enforceMode: true, isActive: true,
      rules: { software: [{ name: TITLE, vendor: VENDOR, autoRemove: true }, { name: 'Other Tool', autoRemove: true }] },
    } as typeof softwarePolicies.$inferInsert).returning({ id: softwarePolicies.id });
    const queue = async (name: string) => {
      const [row] = await getTestDb().insert(deviceCommands).values({
        deviceId, type: 'software_uninstall', status: 'pending',
        payload: { name, version: '6.0.1', policyId: policy!.id, source: 'software_policy' },
      }).returning({ id: deviceCommands.id });
      return row!.id;
    };
    return { policyId: policy!.id, automatic: await queue(TITLE), otherTitle: await queue('Other Tool') };
  }
  const rulesOf = async (policyId: string) => {
    const [row] = await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
    return (row!.rules as { software: Array<Record<string, unknown>> }).software;
  };
  const statusOf = async (id: string) => {
    const [row] = await getTestDb().select({ status: deviceCommands.status }).from(deviceCommands).where(eq(deviceCommands.id, id));
    return row!.status;
  };

  runDb('the flag is off, the title stays on the list and its queued automatic uninstall is cancelled', async () => {
    const kept = await seedKept(f.orgId, f.d1);
    const org2 = await createOrganization({ partnerId: f.partnerId });
    const site2 = await createSite({ orgId: org2.id });
    const second = await seedKept(org2.id, await seedDevice(org2.id, site2!.id));

    const snapshot = await createActionIntent(authFor(f, f.full), { toolName: TOOL, input: offInput(), source: 'chat' });
    expect(snapshot.status).toBe('pending_approval');
    expect((await approve(f, f.full, snapshot.requesterApprovalRequestId!)).status).toBe(200);
    // Nothing changes before the release.
    expect((await rulesOf(kept.policyId))[0]).toHaveProperty('autoRemove', true);
    expect(await statusOf(kept.automatic)).toBe('pending');

    await releaseApprovedIntent(snapshot.id);
    const released = await readIntent(snapshot.id);
    expect(released.errorCode).toBeNull();
    expect(released.status).toBe('completed');

    expect(await rulesOf(kept.policyId)).toEqual([{ name: TITLE, vendor: VENDOR }, { name: 'Other Tool', autoRemove: true }]);
    expect(await statusOf(kept.automatic)).toBe('cancelled');
    expect(await statusOf(kept.otherTitle)).toBe('pending');
    const audits = await getTestDb().select().from(softwarePolicyAudit).where(eq(softwarePolicyAudit.policyId, kept.policyId));
    expect(audits).toEqual([expect.objectContaining({
      action: 'inventory_keep_removing_off', actor: 'user', actorId: f.full.id,
      details: expect.objectContaining({ softwareName: TITLE, vendor: VENDOR, cancelled: 1 }),
    })]);

    // The other organization's list and queue are untouched.
    expect((await rulesOf(second.policyId))[0]).toHaveProperty('autoRemove', true);
    expect(await statusOf(second.automatic)).toBe('pending');
  });

  runDb('through another vendor nothing is turned off, and the answer names the rule that still removes the title', async () => {
    const { policyId } = await seedKept(f.orgId, f.d1);
    const setRules = (software: unknown[]) => getTestDb().update(softwarePolicies)
      .set({ rules: { software } as typeof softwarePolicies.$inferInsert.rules }).where(eq(softwarePolicies.id, policyId));
    const off = async (vendor?: string) => {
      const auth = authFor(f, f.full);
      const ctx = buildDbAccessContext({ scope: 'organization', orgId: f.orgId, accessibleOrgIds: [f.orgId], partnerId: f.partnerId, userId: f.full.id });
      const raw = await withDbAccessContext(ctx, () => executeTool(TOOL, { ...offInput(), vendor }, auth));
      return JSON.parse(raw) as { message: string; turnedOff: boolean; stillKeepsRemoving?: unknown[] };
    };

    // The rule has no vendor, so it covers every vendor; the inventory's vendor does not name it.
    await setRules([{ name: TITLE, autoRemove: true }]);
    const missed = await off(VENDOR);
    expect(missed).toMatchObject({ turnedOff: false, stillKeepsRemoving: [{ name: TITLE, vendor: null, wildcard: false }] });
    expect(await rulesOf(policyId)).toEqual([{ name: TITLE, autoRemove: true }]);
    // The rule has a vendor and the caller gave none.
    await setRules([{ name: TITLE, vendor: VENDOR, autoRemove: true }, { name: 'Other Tool', autoRemove: true }]);
    expect(await off()).toMatchObject({ turnedOff: false, stillKeepsRemoving: [{ name: TITLE, vendor: VENDOR, wildcard: false }] });
    // A wildcard rule beside the title's own; a rule for another vendor is another title.
    await setRules([
      { name: TITLE, vendor: VENDOR, autoRemove: true }, { name: 'Zoo*', autoRemove: true }, { name: TITLE, vendor: 'Someone Else', autoRemove: true },
    ]);
    expect(await off(VENDOR)).toMatchObject({ turnedOff: true, stillKeepsRemoving: [{ name: 'Zoo*', vendor: null, wildcard: true }] });
    // The same rule on a list that is not enforced, or not active, removes nothing: it is reported as set only.
    for (const state of [{ enforceMode: false, isActive: true }, { enforceMode: true, isActive: false }]) {
      await getTestDb().update(softwarePolicies).set(state).where(eq(softwarePolicies.id, policyId));
      const idle = await off(VENDOR);
      expect(idle, JSON.stringify(state)).toMatchObject({ keepRemovingNotEnforced: [{ name: 'Zoo*', vendor: null, wildcard: true }] });
      expect(idle, JSON.stringify(state)).not.toHaveProperty('stillKeepsRemoving');
    }
  });

  runDb('the stored summary names the title and the organization, for keep_removing_off and stop_removal', async () => {
    const [org] = await getTestDb().select({ name: organizations.name }).from(organizations).where(eq(organizations.id, f.orgId));
    for (const action of ['keep_removing_off', 'stop_removal']) {
      const snapshot = await createActionIntent(authFor(f, f.full), { toolName: TOOL, input: { ...offInput(), action }, source: 'chat' });
      const { impactSummary } = await readIntent(snapshot.id);
      expect(impactSummary, action).toContain(`"${TITLE}" (vendor "${VENDOR}") in "${org!.name}"`);
    }
    // The name is read only for a caller who can reach the organization, and only for these two actions.
    const input = offInput();
    expect(await resolveInventoryActionOrgName(TOOL, input, f.orgId, { canAccessOrg: () => false })).toBeNull();
    expect(await resolveInventoryActionOrgName(TOOL, { ...input, action: 'clear' }, f.orgId, authFor(f, f.full))).toBeNull();
  });

  runDb('a caller without devices.write or devices.execute is refused; the full caller is admitted', async () => {
    expect(await checkToolPermission(TOOL, offInput(), authFor(f, f.noWrite))).toBe('Insufficient permissions: requires devices.write');
    expect(await checkToolPermission(TOOL, offInput(), authFor(f, f.noExecute))).toBe('Insufficient permissions: requires devices.execute');
    expect(await checkToolPermission(TOOL, offInput(), authFor(f, f.full))).toBeNull();
  });
});
