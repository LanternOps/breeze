/**
 * Integration test: an AI write that names its target as a DEVICE is filed in the device's org, against real Postgres
 * as the unprivileged `breeze_app` role: the chat gate's decision (`intentDeviceTarget.ts`) -> `createActionIntent`
 * (approver fan-out) -> the release check (`intentTargetRelease.ts`).
 *
 * A partner admin whose session is bound to org A names a device of sibling org B.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { devices, organizations, partnerUsers } from '../../db/schema';
import { actionIntents } from '../../db/schema/actionIntents';
import { approvalRequests } from '../../db/schema/approvals';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { buildAuthContextForIntent } from '../../services/actionIntents/actorContext';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { INTENT_DEVICES_SPAN_ORGS, decideIntentDeviceOrg, resolveIntentDeviceTarget } from '../../services/actionIntents/intentDeviceTarget';
import { INTENT_ORG_OUT_OF_REACH } from '../../services/actionIntents/intentTargetOrg';
import { TARGET_ORG_CHANGED, refuseForeignTargetRelease } from '../../services/actionIntents/intentTargetRelease';
import { revalidateApprovedIntentForRelease } from '../../services/actionIntents/revalidateRelease';
import { PERMISSIONS } from '../../services/permissions';
import {
  assignUserToOrganization, assignUserToPartner, createDevice, createOrganization, createPartner, createRole, createSite, createUser,
  grantRolePermissions,
} from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const TOOL = 'edr_endpoint_action';
const release = (deviceId: string) => ({ action: 'unisolate', deviceId });

async function orgWithDevice(partnerId: string) {
  const org = await createOrganization({ partnerId });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  return { org, site, device };
}

async function orgApprover(partnerId: string, orgId: string): Promise<string> {
  const role = await createRole({ scope: 'organization', orgId, name: `device approver ${randomUUID()}` });
  await grantRolePermissions(role.id, [PERMISSIONS.APPROVALS_DECIDE, PERMISSIONS.DEVICES_READ, PERMISSIONS.DEVICES_EXECUTE]);
  const user = await createUser({ partnerId, orgId, email: `dev-app-${randomUUID()}@example.com` });
  await assignUserToOrganization(user.id, orgId, role.id);
  return user.id;
}

async function seed() {
  const partner = await createPartner();
  const a = await orgWithDevice(partner.id);
  const b = await orgWithDevice(partner.id);
  const foreign = await orgWithDevice((await createPartner()).id);
  const role = await createRole({ scope: 'partner', partnerId: partner.id, name: `device requester ${randomUUID()}` });
  await grantRolePermissions(role.id, [PERMISSIONS.ORGS_READ, PERMISSIONS.DEVICES_READ, PERMISSIONS.DEVICES_EXECUTE]);
  const user = await createUser({ partnerId: partner.id, orgId: null, email: `dev-req-${randomUUID()}@example.com` });
  await assignUserToPartner(user.id, partner.id, role.id, 'all');
  const reach = [a.org.id, b.org.id];
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures(reach);
  const session = {
    principal: { kind: 'user_session' },
    user: { id: user.id, email: user.email, name: 'Fixture', isPlatformAdmin: false },
    token: { sub: user.id, email: user.email, roleId: role.id, orgId: a.org.id, partnerId: partner.id, scope: 'partner', type: 'access', mfa: true },
    partnerId: partner.id, orgId: a.org.id, scope: 'partner', accessibleOrgIds: reach, partnerOrgAccess: 'all',
    orgCondition, canAccessOrg, canAccessSite: () => true,
  } as unknown as AuthContext;
  return { a, b, foreign, session, approverA: await orgApprover(partner.id, a.org.id), approverB: await orgApprover(partner.id, b.org.id) };
}

const decide = async (session: AuthContext, input: Record<string, unknown>, tool = TOOL) =>
  decideIntentDeviceOrg(await resolveIntentDeviceTarget(tool, input), { reach: session, approvalScope: 'four_eyes' });

async function file(session: AuthContext, orgId: string, input: Record<string, unknown>) {
  const snapshot = await createActionIntent(session, { toolName: TOOL, input, source: 'chat', orgId } as never);
  return withSystemDbAccessContext(async () => {
    const [intent] = await db.select().from(actionIntents).where(eq(actionIntents.id, snapshot.id));
    const cards = await db.select({ userId: approvalRequests.userId }).from(approvalRequests).where(eq(approvalRequests.intentId, snapshot.id));
    return { intent: intent!, cards: cards.map((card) => card.userId) };
  });
}

describe('an AI write that names a device of a sibling org', () => {
  runDb('is filed in the device\'s org and decided by that org\'s approver only', async () => {
    const s = await seed();
    // The gate runs inside the session's own org context: the read must not depend on it.
    const decision = await withDbAccessContext(
      { scope: 'organization', orgId: s.a.org.id, accessibleOrgIds: [s.a.org.id] }, () => decide(s.session, release(s.b.device.id)));
    expect(decision).toEqual({ kind: 'target', orgId: s.b.org.id });

    const { intent, cards } = await file(s.session, s.b.org.id, release(s.b.device.id));
    expect(intent.orgId).toBe(s.b.org.id);
    expect(cards).toContain(s.approverB);
    expect(cards).not.toContain(s.approverA);
    expect(await refuseForeignTargetRelease(intent)).toBeNull();
    expect(await revalidateApprovedIntentForRelease(intent, { boundArgumentDigest: intent.argumentDigest })).toMatchObject({ ok: true });
  });

  runDb('another partner\'s device, and one that does not exist, get the same refusal', async () => {
    const s = await seed();
    const refusal = { kind: 'refuse', error: INTENT_ORG_OUT_OF_REACH };
    expect(await decide(s.session, release(s.foreign.device.id))).toEqual(refusal);
    expect(await decide(s.session, release(randomUUID()))).toEqual(refusal);
  });

  runDb('devices of two orgs cannot share one approval', async () => {
    const s = await seed();
    expect(await decide(s.session, { action: 'rollback', deviceIds: [s.a.device.id, s.b.device.id] }, 'manage_patches'))
      .toEqual({ kind: 'refuse', error: INTENT_DEVICES_SPAN_ORGS });
  });

  runDb('a request that sits in another org than its device does not run', async () => {
    const s = await seed();
    const { intent } = await file(s.session, s.a.org.id, release(s.b.device.id));
    // Through the function both release paths call, with nothing stubbed.
    expect(await revalidateApprovedIntentForRelease(intent, { boundArgumentDigest: intent.argumentDigest }))
      .toMatchObject({ ok: false, errorCode: TARGET_ORG_CHANGED });
  });

  runDb('a requester limited to some organizations keeps the partner\'s own Quick Support org, and only that one', async () => {
    const s = await seed();
    const partnerId = s.session.partnerId!;
    const support = await orgWithDevice(partnerId);
    await withSystemDbAccessContext(() => db.update(organizations).set({ type: 'quick_support' }).where(eq(organizations.id, support.org.id)));
    await withSystemDbAccessContext(() => db.update(organizations).set({ type: 'quick_support' }).where(eq(organizations.id, s.foreign.org.id)));
    const role = await createRole({ scope: 'partner', partnerId, name: `limited ${randomUUID()}` });
    await grantRolePermissions(role.id, [PERMISSIONS.DEVICES_READ, PERMISSIONS.DEVICES_EXECUTE]);
    const user = await createUser({ partnerId, orgId: null, email: `dev-lim-${randomUUID()}@example.com` });
    await assignUserToPartner(user.id, partnerId, role.id, 'selected');
    await withSystemDbAccessContext(() => db.update(partnerUsers).set({ orgIds: [s.a.org.id] }).where(eq(partnerUsers.userId, user.id)));
    const rebuilt = (orgId: string) => withSystemDbAccessContext(() => buildAuthContextForIntent({
      id: randomUUID(), orgId, partnerId, requestedByUserId: user.id, requestingApiKeyId: null, requestingAgentRunId: null, source: 'chat',
      originPrincipalKind: 'user_session', actionName: 'execute_command', arguments: {},
    } as never));
    expect((await rebuilt(support.org.id))?.accessibleOrgIds).toEqual([support.org.id]);
    expect((await rebuilt(s.a.org.id))?.accessibleOrgIds).toEqual([s.a.org.id]);
    expect(await rebuilt(s.b.org.id)).toBeNull();
    expect(await rebuilt(s.foreign.org.id)).toBeNull();
    // Only while that organization is live, as in a live session.
    await withSystemDbAccessContext(() => db.update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, support.org.id)));
    expect(await rebuilt(support.org.id)).toBeNull();
    await withSystemDbAccessContext(() => db.update(organizations).set({ status: 'active', deletedAt: new Date() }).where(eq(organizations.id, support.org.id)));
    expect(await rebuilt(support.org.id)).toBeNull();
  });

  runDb('nor does one whose device moved while it waited', async () => {
    const s = await seed();
    const { intent } = await file(s.session, s.b.org.id, release(s.b.device.id));
    await withSystemDbAccessContext(() => db.update(devices).set({ orgId: s.a.org.id, siteId: s.a.site.id }).where(eq(devices.id, s.b.device.id)));
    expect(await refuseForeignTargetRelease(intent)).toMatchObject({ ok: false, errorCode: TARGET_ORG_CHANGED });
  });
});
