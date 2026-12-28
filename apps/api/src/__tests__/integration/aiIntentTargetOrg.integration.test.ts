/**
 * Integration test — #11181: an AI call that names another org in reach files its intent in THAT org, against real
 * Postgres as the unprivileged `breeze_app` role, through the REAL durable pipeline: the chat gate's target decision
 * (`intentTargetOrg.ts`) -> `createActionIntent` (approver fan-out) -> approve via `approvalRoutes` ->
 * `releaseApprovedIntent` (the worker's function), with the requesting session gone.
 *
 * A partner admin whose session is bound to org A asks for `manage_org_portal_settings:set_sensitive_access` on org B
 * (W18 four-eyes, partner-axis release #11135).
 *
 * Proven:
 *   - the intent row is org B's, and the approval card goes to org B's approver only — never org A's;
 *   - org B's approver approves, the worker releases, and the flag lands on org B (org A's row untouched);
 *   - CONTROL (the defect): filed in the session org, the same call's card goes to org A's approver;
 *   - an org of another partner is refused before anything is filed: no intent row in any org.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withSystemDbAccessContext } from '../../db';
import { partnerUsers, portalBranding } from '../../db/schema';
import { actionIntents } from '../../db/schema/actionIntents';
import { approvalRequests } from '../../db/schema/approvals';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { approvalRoutes } from '../../routes/approvals';
import { releaseApprovedIntent } from '../../jobs/intentReleaseWorker';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { decideIntentOrg, INTENT_ORG_OUT_OF_REACH, resolveIntentTarget } from '../../services/actionIntents/intentTargetOrg';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache, PERMISSIONS } from '../../services/permissions';
import {
  assignUserToPartner, createOrganization, createPartner, createRole, createUser, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Person = { id: string; email: string; roleId: string };

/** A partner-scope session bound to `sessionOrgId`, reaching every org in `reach`. */
function partnerSession(user: Person, partnerId: string, sessionOrgId: string, reach: string[]): AuthContext {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures(reach);
  return {
    principal: { kind: 'user_session' },
    user: { id: user.id, email: user.email, name: 'Fixture', isPlatformAdmin: false },
    token: { sub: user.id, email: user.email, roleId: user.roleId, orgId: sessionOrgId, partnerId, scope: 'partner', type: 'access', mfa: true },
    partnerId,
    orgId: sessionOrgId,
    scope: 'partner',
    accessibleOrgIds: reach,
    partnerOrgAccess: 'all',
    orgCondition,
    canAccessOrg,
    canAccessSite: () => true,
  } as unknown as AuthContext;
}

async function approve(approver: Person, partnerId: string, approvalRowId: string) {
  const token = await createAccessToken({
    sub: approver.id, email: approver.email, roleId: approver.roleId, orgId: null, partnerId, scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const app = new Hono();
  app.route('/approvals', approvalRoutes);
  return app.request(`/approvals/${approvalRowId}/approve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

/** Partner staff who reach this one organization: portal disclosure is the partner's to approve. */
async function orgApprover(partnerId: string, orgId: string): Promise<Person> {
  const role = await createRole({ scope: 'partner', partnerId, name: `11181 approver ${randomUUID()}` });
  await grantRolePermissions(role.id, [PERMISSIONS.APPROVALS_DECIDE]);
  const user = await createUser({ partnerId, orgId: null, email: `i11181-app-${randomUUID()}@example.com` });
  await assignUserToPartner(user.id, partnerId, role.id, 'selected');
  await withSystemDbAccessContext(() => db.update(partnerUsers).set({ orgIds: [orgId] }).where(eq(partnerUsers.userId, user.id)));
  return { id: user.id, email: user.email, roleId: role.id };
}

async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const foreignOrg = await createOrganization({ partnerId: (await createPartner()).id });

  const requesterRole = await createRole({ scope: 'partner', partnerId: partner.id, name: `11181 ${randomUUID()}` });
  await grantRolePermissions(requesterRole.id, [PERMISSIONS.ORGS_READ, PERMISSIONS.ORGS_WRITE]);
  const requesterRow = await createUser({ partnerId: partner.id, orgId: null, email: `i11181-req-${randomUUID()}@example.com` });
  await assignUserToPartner(requesterRow.id, partner.id, requesterRole.id, 'all');
  const requester: Person = { id: requesterRow.id, email: requesterRow.email, roleId: requesterRole.id };

  return {
    partner, orgA, orgB, foreignOrg,
    approverA: await orgApprover(partner.id, orgA.id),
    approverB: await orgApprover(partner.id, orgB.id),
    session: partnerSession(requester, partner.id, orgA.id, [orgA.id, orgB.id]),
  };
}

const input = (orgId: string) => ({ action: 'set_sensitive_access', orgId, flags: { enablePatchDetail: true } });
const cardsOf = (intentId: string) => withSystemDbAccessContext(() =>
  db.select({ id: approvalRequests.id, userId: approvalRequests.userId }).from(approvalRequests).where(eq(approvalRequests.intentId, intentId)));
const intentsOf = (orgId: string) => withSystemDbAccessContext(() => db.select().from(actionIntents).where(eq(actionIntents.orgId, orgId)));

/** The chat gate's decision (createSessionPreToolUse), then the real filing. */
async function fileAsChat(session: AuthContext, toolInput: Record<string, unknown>) {
  const decision = decideIntentOrg(await resolveIntentTarget('manage_org_portal_settings', toolInput), session);
  if (decision.kind === 'refuse') return { kind: 'refused' as const, error: decision.error };
  const orgId = decision.kind === 'target' ? decision.orgId : session.orgId!;
  const snapshot = await createActionIntent(session, { toolName: 'manage_org_portal_settings', input: toolInput, source: 'chat', orgId } as never);
  return { kind: 'filed' as const, snapshot };
}

describe('set_sensitive_access by a partner session bound to another org (#11181)', () => {
  runDb('is filed in the org it changes, carded to that org\'s approver, and released there by the worker', async () => {
    const f = await seed();
    const filed = await fileAsChat(f.session, input(f.orgB.id));
    if (filed.kind !== 'filed') throw new Error(`refused: ${filed.error}`);
    const { snapshot } = filed;
    expect(snapshot.status, JSON.stringify(snapshot)).toBe('pending_approval');

    const [row] = await withSystemDbAccessContext(() => db.select().from(actionIntents).where(eq(actionIntents.id, snapshot.id)));
    expect(row!.orgId).toBe(f.orgB.id);
    const cards = await cardsOf(snapshot.id);
    expect(cards.map((c) => c.userId)).toContain(f.approverB.id);
    expect(cards.map((c) => c.userId)).not.toContain(f.approverA.id);

    const card = cards.find((c) => c.userId === f.approverB.id)!;
    const res = await approve(f.approverB, f.partner.id, card.id);
    expect(res.status, await res.clone().text()).toBe(200);
    clearPermissionCache();
    await releaseApprovedIntent(snapshot.id);

    const [released] = await withSystemDbAccessContext(() => db.select().from(actionIntents).where(eq(actionIntents.id, snapshot.id)));
    expect(released!.status, JSON.stringify(released!.result)).toBe('completed');
    const [branding] = await getTestDb().select().from(portalBranding).where(eq(portalBranding.orgId, f.orgB.id));
    expect(branding?.enablePatchDetail).toBe(true);
    await expect(getTestDb().select().from(portalBranding).where(eq(portalBranding.orgId, f.orgA.id))).resolves.toHaveLength(0);
  });

  runDb('CONTROL (the defect): filed in the session org, the card for org B\'s change goes to org A\'s approver', async () => {
    const f = await seed();
    const snapshot = await createActionIntent(f.session, {
      toolName: 'manage_org_portal_settings', input: input(f.orgB.id), source: 'chat', orgId: f.orgA.id,
    } as never);
    const cards = await cardsOf(snapshot.id);
    expect(cards.map((c) => c.userId)).toContain(f.approverA.id);
    expect(cards.map((c) => c.userId)).not.toContain(f.approverB.id);
  });

  runDb('an org of another partner is refused before anything is filed, in any org', async () => {
    const f = await seed();
    const filed = await fileAsChat(f.session, input(f.foreignOrg.id));
    expect(filed).toEqual({ kind: 'refused', error: INTENT_ORG_OUT_OF_REACH });
    for (const org of [f.orgA, f.orgB, f.foreignOrg]) await expect(intentsOf(org.id)).resolves.toHaveLength(0);
  });
});
