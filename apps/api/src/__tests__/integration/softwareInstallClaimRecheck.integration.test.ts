/**
 * An install whose deployment a person cancelled is not handed to the device
 * afterwards. A cancel ends the commands that still wait; one that was just
 * being sent goes back to waiting when that delivery fails, and is judged when
 * it is claimed again. Real Postgres, as `breeze_app`, on both claim legs.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareInstallClaimRecheck.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deploymentResults, deviceCommands, softwareCatalog, softwareDeployments, softwareVersions } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import '../../services/deviceActionCommandRevalidation';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice, releaseClaimedCommandDelivery } from '../../services/commandDispatch';
import { cancelSoftwareDeployment } from '../../services/softwareDeploymentLifecycle';
import { createDevice, createOrganization, createPartner, createSite, deviceAgentId } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const AGENT_CAPS = { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 } as const;

describe('an install at the claim', () => {
  let t: { orgId: string; siteId: string; deviceId: string; versionId: string };
  let context: DbAccessContext;

  beforeEach(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await createDevice({ orgId: org.id, siteId: site.id });
    const [catalog] = await getTestDb().insert(softwareCatalog).values({ orgId: org.id, name: 'Example App' }).returning();
    const [version] = await getTestDb().insert(softwareVersions)
      .values({ catalogId: catalog!.id, version: '1.0.0', downloadUrl: 'https://example.invalid/package.exe' }).returning();
    t = { orgId: org.id, siteId: site.id, deviceId: device.id, versionId: version!.id };
    context = { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], currentPartnerId: partner.id };
  });

  /** A started deployment to one device, with its command queued. */
  async function deployed(deviceId = t.deviceId) {
    const [deployment] = await getTestDb().insert(softwareDeployments).values({
      orgId: t.orgId, name: `deploy ${randomUUID()}`, softwareVersionId: t.versionId, deploymentType: 'install',
      targetType: 'devices', scheduleType: 'immediate', dispatchedAt: new Date(),
    }).returning();
    const [command] = await getTestDb().insert(deviceCommands).values({
      deviceId, type: 'software_install', status: 'pending', submittedOrgId: t.orgId,
      payload: { deploymentId: deployment!.id, retryCount: 0, softwareName: 'Example App' },
    }).returning();
    await getTestDb().insert(deploymentResults).values({
      deploymentId: deployment!.id, deviceId, status: 'pending', deviceCommandId: command!.id,
    });
    return { deploymentId: deployment!.id, commandId: command!.id };
  }
  const cancel = (deploymentId: string) => withDbAccessContext(context, () => cancelSoftwareDeployment({
    auth: { user: { id: randomUUID() } } as AuthContext, permissions: undefined, orgId: t.orgId, deploymentId, payload: {}, audit: vi.fn(),
  }));
  const push = (commandId: string) => claimPendingCommandForDelivery(commandId);
  async function heartbeat() {
    const agentId = await deviceAgentId(t.deviceId);
    const claimed = await withDbAccessContext(context, () =>
      claimPendingCommandsForDevice({ deviceId: t.deviceId, agentId, installIncarnation: 1 }, 10, 'agent', undefined, { ...AGENT_CAPS }));
    return claimed.map((c) => c.id);
  }
  const command = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;
  const resultStatus = async (deploymentId: string) =>
    (await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.deploymentId, deploymentId)))[0]!.status;

  /** The push claims it, a person cancels the deployment meanwhile, and the push then fails. */
  async function cancelledWhileSending() {
    const sent = await deployed();
    const claim = await push(sent.commandId);
    if (claim.status !== 'claimed') throw new Error(claim.status);
    expect((await cancel(sent.deploymentId)).status).toBe(200);
    expect((await command(sent.commandId)).status).toBe('sent');
    await releaseClaimedCommandDelivery(sent.commandId, claim.executedAt, 'later');
    expect((await command(sent.commandId)).status).toBe('pending');
    return sent;
  }

  runDb.each([
    ['heartbeat', async (id: string) => (await heartbeat()).includes(id)],
    ['push', async (id: string) => (await push(id)).status === 'claimed'],
  ] as const)('is not delivered by a %s after its deployment was cancelled while it was being sent', async (_leg, delivers) => {
    const sent = await cancelledWhileSending();
    expect(await delivers(sent.commandId)).toBe(false);
    const row = await command(sent.commandId);
    expect(row.status).toBe('cancelled');
    expect(row.result).toMatchObject({ reason: 'deployment_cancelled', error: expect.stringMatching(/deployment was cancelled/) });
    expect(await resultStatus(sent.deploymentId)).toBe('cancelled');
  });

  runDb('does not keep the installs of other deployments from the device', async () => {
    const cancelled = await cancelledWhileSending();
    const wanted = await deployed();
    expect(await heartbeat()).toEqual([wanted.commandId]);
    expect((await command(cancelled.commandId)).status).toBe('cancelled');
    expect(await resultStatus(wanted.deploymentId)).toBe('pending');
  });

  runDb('is delivered again when the delivery failed and nobody cancelled it', async () => {
    const { commandId } = await deployed();
    const claim = await push(commandId);
    if (claim.status !== 'claimed') throw new Error(claim.status);
    await releaseClaimedCommandDelivery(commandId, claim.executedAt, 'later');
    expect(await heartbeat()).toEqual([commandId]);
  });

  runDb('of the same deployment for another device does not decide', async () => {
    const other = await createDevice({ orgId: t.orgId, siteId: t.siteId });
    const { deploymentId, commandId } = await deployed();
    await getTestDb().insert(deploymentResults).values({ deploymentId, deviceId: other.id, status: 'cancelled' });
    expect(await heartbeat()).toEqual([commandId]);
  });

  runDb('whose deployment has no result for the device is delivered', async () => {
    const { deploymentId, commandId } = await deployed();
    await getTestDb().delete(deploymentResults).where(eq(deploymentResults.deploymentId, deploymentId));
    expect(await heartbeat()).toEqual([commandId]);
  });

  runDb('without a deployment is delivered', async () => {
    const [row] = await getTestDb().insert(deviceCommands).values({
      deviceId: t.deviceId, type: 'software_install', status: 'pending', submittedOrgId: t.orgId, payload: { deploymentId: 'not-an-id' },
    }).returning();
    const claimed = await withSystemDbAccessContext(() => push(row!.id));
    expect(claimed.status).toBe('claimed');
  });
});
