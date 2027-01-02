/**
 * Turning a software policy off, or deleting it, ends the elevations that it
 * approved and asks the device to clean up, on real rows and as the caller.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { db, runOutsideDbContext, withDbAccessContext } from '../../db';
import { elevationRequests, pamActuations, softwarePolicies } from '../../db/schema';
import { currentOwnershipEpochSql } from '../../services/deviceOwnershipEpoch';
import type { AuthContext } from '../../middleware/auth';
import { registerComplianceTools } from '../../services/aiToolsCompliance';
import { registerPolicyPrereqTools } from '../../services/aiToolsPolicyPrereqs';
import { cleanupSoftwarePolicyElevations } from '../../services/softwarePolicyService';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { orgContext } from './helpers/flowRls';
import { getTestDb } from './setup';

const HASH = 'a'.repeat(64);

describe('cleanupSoftwarePolicyElevations', () => {
  let partnerId: string;
  let orgId: string;
  let siteId: string;
  let deviceId: string;

  beforeEach(async () => {
    partnerId = (await createPartner()).id;
    orgId = (await createOrganization({ partnerId })).id;
    siteId = (await createSite({ orgId })).id;
    deviceId = (await createDevice({ orgId, siteId })).id;
  });

  const policy = async () => (await getTestDb().insert(softwarePolicies).values({
    orgId, name: `Tools ${randomUUID()}`, mode: 'allowlist', rules: { software: [] }, isActive: true,
  }).returning({ id: softwarePolicies.id }))[0]!.id;

  async function elevation(softwarePolicyMatchId: string | null, status: 'approved' | 'auto_approved' | 'denied' | 'expired', onDevice = false) {
    const [row] = await getTestDb().insert(elevationRequests).values({
      orgId, siteId, deviceId, deviceEpoch: currentOwnershipEpochSql(deviceId), flowType: 'uac_intercept', subjectUsername: 'ana', reason: 'Install',
      targetExecutablePath: 'C:\\tools\\setup.exe', targetExecutableHash: HASH, status, softwarePolicyMatchId,
      ...(status === 'denied' ? { denialReason: 'Blocked by software policy' } : status === 'expired' ? { expiredAt: new Date() } : { approvedAt: new Date() }),
    }).returning({ id: elevationRequests.id });
    if (onDevice) {
      await getTestDb().insert(pamActuations).values({
        orgId, deviceId, deviceEpoch: currentOwnershipEpochSql(deviceId), elevationRequestId: row!.id, requestRevision: 1, generation: 1, desiredState: 'active', observedState: 'verified_active',
        targetExecutablePath: 'C:\\tools\\setup.exe', targetExecutableHash: HASH, subjectUsername: 'ana',
      });
    }
    return row!.id;
  }
  const statusOf = async (id: string) => (await getTestDb().select().from(elevationRequests).where(eq(elevationRequests.id, id)))[0]!;

  it('ends the elevations of this policy only, and has the device clean up the one it holds', async () => {
    const [turnedOff, other] = [await policy(), await policy()];
    const held = await elevation(turnedOff, 'auto_approved', true);
    const notYetHeld = await elevation(turnedOff, 'approved');
    const kept = {
      denied: await elevation(turnedOff, 'denied'),
      expired: await elevation(turnedOff, 'expired'),
      auto_approved: await elevation(other, 'auto_approved', true),
      approved: await elevation(null, 'approved'),
    };

    const ended = await withDbAccessContext(orgContext(orgId, partnerId), () => db.transaction((tx) => cleanupSoftwarePolicyElevations(tx, turnedOff)));

    expect(ended).toBe(2);
    for (const id of [held, notYetHeld]) expect(await statusOf(id)).toMatchObject({ status: 'revoked', revokedAt: expect.any(Date) });
    for (const [status, id] of Object.entries(kept)) expect((await statusOf(id)).status).toBe(status);
    const actuations = await getTestDb().select().from(pamActuations);
    expect(actuations.find((row) => row.elevationRequestId === held)).toMatchObject({ desiredState: 'cleanup', generation: 2 });
    expect(actuations.find((row) => row.elevationRequestId === kept.auto_approved)).toMatchObject({ desiredState: 'active', generation: 1 });
  });

  it.each(['manage_software_policy', 'manage_software_policies'])('%s: turning a policy off ends its elevations, another change does not', async (name) => {
    const user = await createUser({ partnerId, orgId });
    const auth = {
      user: { id: user.id, email: 'tech@example.com', name: 'Tech', isPlatformAdmin: false }, token: { mfa: true },
      scope: 'organization', orgId, partnerId, accessibleOrgIds: [orgId],
      orgCondition: (column: Parameters<typeof eq>[0]) => eq(column, orgId), canAccessOrg: (id: string) => id === orgId,
    } as unknown as AuthContext;
    const registry: Parameters<typeof registerComplianceTools>[0] = new Map();
    registerComplianceTools(registry);
    registerPolicyPrereqTools(registry);
    // As aiTools.ts runs a tool: inside the caller's own DB context transaction.
    const run = async (input: Record<string, unknown>) => JSON.parse(await runOutsideDbContext(() =>
      withDbAccessContext(orgContext(orgId, partnerId, user.id), async () => registry.get(name)!.handler({ action: 'update', ...input }, auth))));
    const policyId = await policy();
    const held = await elevation(policyId, 'auto_approved', true);

    expect(await run({ policyId, name: 'Renamed' })).toMatchObject({ success: true });
    expect((await statusOf(held)).status).toBe('auto_approved');
    expect(await run({ policyId, isActive: false })).toMatchObject({ success: true });
    expect((await statusOf(held)).status).toBe('revoked');
  });
});
