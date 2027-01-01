import './setup';
import { afterEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  deploymentResults,
  devices,
  softwareCatalog,
  softwareDeployments,
  softwareVersions,
} from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';
import { softwareDeploymentSiteScopePredicate } from '../../routes/software';
import type { AuthContext } from '../../middleware/auth';
import type { UserPermissions } from '../../services/permissions';
import { cancelSoftwareDeployment, retrySoftwareDeployment } from '../../services/softwareDeploymentLifecycle';
import { endOpenPaths, holdOpen, startUntilItWaits } from './helpers/heldLocks';
import { createPolicyWindowDeployment, seedWindowOrganizations, type WindowOrganization } from './policyWindowDeployment.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

describe('software deployment parent site scope', () => {
  runDb('shows only parents whose complete result set remains inside the site ceiling', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const allowedSite = await createSite({ orgId: org.id });
    const hiddenSite = await createSite({ orgId: org.id });
    const testDb = getTestDb();

    const [allowedDevice, hiddenDevice] = await testDb.insert(devices).values([
      {
        orgId: org.id,
        siteId: allowedSite.id,
        agentId: `site-scope-allowed-${Date.now()}`,
        hostname: 'site-scope-allowed',
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: 'test',
        status: 'online',
        enrolledAt: new Date(),
      },
      {
        orgId: org.id,
        siteId: hiddenSite.id,
        agentId: `site-scope-hidden-${Date.now()}`,
        hostname: 'site-scope-hidden',
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: 'test',
        status: 'online',
        enrolledAt: new Date(),
      },
    ]).returning({ id: devices.id });

    const [catalog] = await testDb.insert(softwareCatalog).values({ orgId: org.id, name: 'scope fixture' }).returning();
    const [version] = await testDb.insert(softwareVersions).values({
      catalogId: catalog!.id,
      version: '1.0.0',
      downloadUrl: 'https://example.invalid/package.exe',
    }).returning();
    const makeDeployment = (name: string) => testDb.insert(softwareDeployments).values({
      orgId: org.id,
      name,
      softwareVersionId: version!.id,
      deploymentType: 'install',
      targetType: 'devices',
      scheduleType: 'immediate',
    }).returning({ id: softwareDeployments.id });
    const [allowedOnly] = await makeDeployment('allowed-only');
    const [hiddenOnly] = await makeDeployment('hidden-only');
    const [mixed] = await makeDeployment('mixed');
    const [empty] = await makeDeployment('empty');
    await testDb.insert(deploymentResults).values([
      { deploymentId: allowedOnly!.id, deviceId: allowedDevice!.id },
      { deploymentId: hiddenOnly!.id, deviceId: hiddenDevice!.id },
      { deploymentId: mixed!.id, deviceId: allowedDevice!.id },
      { deploymentId: mixed!.id, deviceId: hiddenDevice!.id },
    ]);

    const visible = await withSystemDbAccessContext(() => db
      .select({ id: softwareDeployments.id })
      .from(softwareDeployments)
      .where(and(
        eq(softwareDeployments.orgId, org.id),
        softwareDeploymentSiteScopePredicate(
          softwareDeployments.id,
          { allowedSiteIds: [allowedSite.id] } as never,
        ),
      )));
    expect(visible.map((row) => row.id)).toEqual([allowedOnly!.id]);

    const emptyCeiling = await withSystemDbAccessContext(() => db
      .select({ id: softwareDeployments.id })
      .from(softwareDeployments)
      .where(and(
        eq(softwareDeployments.orgId, org.id),
        softwareDeploymentSiteScopePredicate(
          softwareDeployments.id,
          { allowedSiteIds: [] } as never,
        ),
      )));
    expect(emptyCeiling).toEqual([]);

    const unrestricted = await withSystemDbAccessContext(() => db
      .select({ id: softwareDeployments.id })
      .from(softwareDeployments)
      .where(and(
        eq(softwareDeployments.orgId, org.id),
        softwareDeploymentSiteScopePredicate(softwareDeployments.id, undefined),
      )));
    expect(new Set(unrestricted.map((row) => row.id))).toEqual(
      new Set([allowedOnly!.id, hiddenOnly!.id, mixed!.id, empty!.id]),
    );
  });
});

describe('cancel and retry of a policy window deployment by a person limited to one site', () => {
  afterEach(endOpenPaths);

  /** As someone of `org` who may open only `siteId`. */
  function person(org: WindowOrganization, siteId: string) {
    const call = (deploymentId: string) => ({
      auth: { user: { id: '11111111-1111-4111-8111-111111111111' }, scope: 'organization', orgId: org.orgId } as unknown as AuthContext,
      permissions: { allowedSiteIds: [siteId] } as unknown as UserPermissions,
      orgId: org.orgId, deploymentId, audit: () => undefined,
    });
    const inOrg = <T>(fn: () => Promise<T>) => withDbAccessContext({
      scope: 'organization', orgId: org.orgId, accessibleOrgIds: [org.orgId], accessiblePartnerIds: [], currentPartnerId: null,
    }, fn);
    return {
      cancel: (id: string) => inOrg(() => cancelSoftwareDeployment({ ...call(id), payload: {} })),
      retry: (id: string, deviceIds?: string[]) => inOrg(() => retrySoftwareDeployment({
        ...call(id), payload: deviceIds ? { deviceIds } : {}, createdBy: null, deliveries: [],
      })),
    };
  }
  const rowsOf = (deploymentId: string) => getTestDb().select().from(deploymentResults)
    .where(eq(deploymentResults.deploymentId, deploymentId)).orderBy(deploymentResults.id);

  runDb('works on a deployment of that site, and the numbers count its devices', async () => {
    const { first } = await seedWindowOrganizations();
    const states = ['waiting', 'queued', 'handed_over', 'failed'] as const;
    const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: states.map((state) => ({ state, site: 1 as const })) });
    const { cancel, retry } = person(first, first.siteIds[1]);
    expect((await retry(deploymentId)).body).toEqual({ retriedDeviceIds: [rows[3]!.deviceId], skippedDeviceIds: [] });
    expect(await cancel(deploymentId)).toMatchObject({ status: 200, body: { cancelledWaiting: 2, cancelledQueued: 1, alreadyHandedOver: 1 } });
  });

  runDb('404 and nothing changed: the other site, a deployment over both sites, the other organization', async () => {
    const { first, second } = await seedWindowOrganizations();
    const states = ['waiting', 'queued', 'handed_over', 'failed'] as const;
    const other = await createPolicyWindowDeployment({ org: first, rows: states.map((state) => ({ state, site: 1 as const })) });
    const mixed = await createPolicyWindowDeployment({ org: first, rows: states.flatMap((state) => [{ state, site: 0 as const }, { state, site: 1 as const }]) });
    const foreign = await createPolicyWindowDeployment({ org: second, rows: [...states] });
    const { cancel, retry } = person(first, first.siteIds[0]);
    for (const { deploymentId, rows } of [other, mixed, foreign]) {
      const before = await rowsOf(deploymentId);
      const refused = { status: 404, body: { error: 'Deployment not found' } };
      expect(await cancel(deploymentId)).toEqual(refused);
      expect(await retry(deploymentId)).toEqual(refused);
      expect(await retry(deploymentId, rows.map(({ deviceId }) => deviceId))).toEqual(refused);
      expect(await rowsOf(deploymentId)).toEqual(before);
    }
  });

  for (const action of ['cancel', 'retry'] as const) {
    for (const which of ['it would change', 'that has finished'] as const) {
      runDb(`a device ${which} goes to another site while the ${action} waits for the deployment: 404, and nothing is changed`, async () => {
        const { first } = await seedWindowOrganizations();
        const state = action === 'cancel' ? 'waiting' : 'failed';
        const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: [which === 'it would change' ? state : 'completed', state] });
        const before = await rowsOf(deploymentId);
        const held = await holdOpen(() => db.select().from(softwareDeployments).where(eq(softwareDeployments.id, deploymentId)).for('update'));
        const { cancel, retry } = person(first, first.siteIds[0]);
        const [running] = await startUntilItWaits(() => (action === 'cancel' ? cancel(deploymentId) : retry(deploymentId)));
        // The action has read the sites already, and the device goes only now.
        await getTestDb().update(devices).set({ siteId: first.siteIds[1] }).where(eq(devices.id, rows[0]!.deviceId));
        await held.release();
        expect(await running).toEqual({ status: 404, body: { error: 'Deployment not found' } });
        expect(await rowsOf(deploymentId)).toEqual(before);
      });
    }

    runDb(`a device that goes to another site while the ${action} waits: 404, and its row is left alone`, async () => {
      const { first } = await seedWindowOrganizations();
      const state = action === 'cancel' ? 'waiting' : 'failed';
      const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: [state, state] });
      const [moved, stays] = rows as [typeof rows[0], typeof rows[0]];
      const before = (await rowsOf(deploymentId)).find(({ id }) => id === moved.resultId);
      const site = await holdOpen(async () => {
        await db.select().from(devices).where(eq(devices.id, moved.deviceId)).for('update');
        await db.update(devices).set({ siteId: first.siteIds[1] }).where(eq(devices.id, moved.deviceId));
      });
      const { cancel, retry } = person(first, first.siteIds[0]);
      const [running] = await startUntilItWaits(() => (action === 'cancel' ? cancel(deploymentId) : retry(deploymentId, [moved.deviceId, stays.deviceId])));
      await site.release();
      // The deployment is no longer all in this person's sites.
      expect(await running).toEqual({ status: 404, body: { error: 'Deployment not found' } });
      expect((await rowsOf(deploymentId)).find(({ id }) => id === moved.resultId)).toEqual(before);
    });
  }
});
