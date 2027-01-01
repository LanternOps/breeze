/**
 * DELETE /software/catalog/:id/versions/:versionId (#13702) against the real
 * Postgres as breeze_app: what is removed, what is refused, and that a
 * deployment of an organization the caller cannot see also keeps the version.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';

const h = vi.hoisted(() => ({
  deleteObjects: vi.fn(async (_keys: string[]) => undefined),
  audit: vi.fn(),
  auth: null as null | { scope: 'organization' | 'partner'; partnerId: string; orgId: string | null; orgIds: string[] },
}));
vi.mock('../../services/s3Storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/s3Storage')>()),
  deleteObjects: h.deleteObjects,
}));
vi.mock('../../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeRouteAudit: h.audit,
  writeAuditEvent: vi.fn(),
}));
vi.mock('../../middleware/auth', async (importOriginal) => {
  const { withDbAccessContext } = await import('../../db');
  return {
    ...(await importOriginal<typeof import('../../middleware/auth')>()),
    authMiddleware: (c: any, next: any) => {
      const { scope, partnerId, orgId, orgIds } = h.auth!;
      c.set('auth', {
        scope, partnerId, orgId, accessibleOrgIds: orgIds,
        partnerOrgAccess: scope === 'partner' ? 'all' : undefined,
        canAccessOrg: (id: string) => orgIds.includes(id),
        user: { id: null, email: 'integration@test' },
      });
      c.set('permissions', { permissions: [{ resource: '*', action: '*' }] });
      return withDbAccessContext({
        scope, orgId, accessibleOrgIds: orgIds,
        accessiblePartnerIds: scope === 'partner' ? [partnerId] : null, userId: null,
      }, () => next());
    },
    requireScope: () => (_c: any, next: any) => next(),
    requirePermission: () => (_c: any, next: any) => next(),
    requireMfa: () => (_c: any, next: any) => next(),
  };
});

import { getTestDb } from './setup';
import { softwareCatalog, softwareDeployments, softwareVersions } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';

async function remove(catalogId: string, versionId: string) {
  const { softwareRoutes } = await import('../../routes/software');
  const { authMiddleware } = await import('../../middleware/auth');
  const app = new Hono();
  app.use('*', authMiddleware as never);
  app.route('/software', softwareRoutes);
  return app.request(`/software/catalog/${catalogId}/versions/${versionId}`, { method: 'DELETE' });
}

async function seedPackage(owner: { orgId: string } | { partnerId: string }) {
  const [catalog] = await getTestDb().insert(softwareCatalog).values({ ...owner, name: 'Acme Tool' }).returning();
  const [old, latest] = await getTestDb().insert(softwareVersions).values([
    { catalogId: catalog!.id, version: '1.0.0', isLatest: false, s3Key: 'software/acme/1.msi' },
    { catalogId: catalog!.id, version: '2.0.0', isLatest: true, s3Key: 'software/acme/2.msi' },
  ]).returning();
  return { catalogId: catalog!.id, oldId: old!.id, latestId: latest!.id };
}

const deploy = (orgId: string, softwareVersionId: string, names: string[]) =>
  getTestDb().insert(softwareDeployments).values(names.map((name, i) => ({
    orgId, name, softwareVersionId, deploymentType: 'install', targetType: 'device', scheduleType: 'immediate',
    createdAt: new Date(Date.UTC(2026, 0, 1 + i)),
  })));

const versionsOf = async (catalogId: string) =>
  (await getTestDb().select({ version: softwareVersions.version }).from(softwareVersions)
    .where(eq(softwareVersions.catalogId, catalogId))).map((row) => row.version).sort();

describe('delete one software version (#13702)', () => {
  let partnerId: string;
  let orgId: string;
  beforeEach(async () => {
    h.deleteObjects.mockReset();
    h.deleteObjects.mockResolvedValue(undefined);
    h.audit.mockReset();
    partnerId = (await createPartner()).id;
    orgId = (await createOrganization({ partnerId })).id;
    h.auth = { scope: 'organization', partnerId, orgId, orgIds: [orgId] };
  });

  it('removes an unused version with its installer, and nothing else', async () => {
    const { catalogId, oldId } = await seedPackage({ orgId });
    const res = await remove(catalogId, oldId);
    expect(res.status).toBe(200);
    expect(await versionsOf(catalogId)).toEqual(['2.0.0']);
    expect(h.deleteObjects.mock.calls).toEqual([[['software/acme/1.msi']]]);
    expect(h.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'software.catalog.version.delete', resourceId: oldId, details: { version: '1.0.0' },
    }));
    expect((await remove(catalogId, oldId)).status).toBe(404);
  });

  it('refuses the latest version', async () => {
    const { catalogId, latestId } = await seedPackage({ orgId });
    const res = await remove(catalogId, latestId);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'VERSION_IS_LATEST' });
    expect(await versionsOf(catalogId)).toEqual(['1.0.0', '2.0.0']);
    expect(h.deleteObjects).not.toHaveBeenCalled();
  });

  it('refuses a deployed version and names the newest five deployments', async () => {
    const { catalogId, oldId } = await seedPackage({ orgId });
    await deploy(orgId, oldId, ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7']);
    const res = await remove(catalogId, oldId);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'This version is kept for the history of 7 deployments: d7, d6, d5, d4, d3 and 2 more',
      code: 'VERSION_HAS_DEPLOYMENTS', deploymentCount: 7, deployments: ['d7', 'd6', 'd5', 'd4', 'd3'],
    });
    expect(await versionsOf(catalogId)).toEqual(['1.0.0', '2.0.0']);
    expect(h.deleteObjects).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('counts, but does not name, a deployment the caller cannot see', async () => {
    const hidden = await createOrganization({ partnerId });
    const { catalogId, oldId } = await seedPackage({ partnerId });
    await deploy(hidden.id, oldId, ['Secret rollout']);
    h.auth = { scope: 'partner', partnerId, orgId: null, orgIds: [orgId] };
    const res = await remove(catalogId, oldId);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'This version is kept for the history of 1 deployment',
      code: 'VERSION_HAS_DEPLOYMENTS', deploymentCount: 1, deployments: [],
    });
    expect(await versionsOf(catalogId)).toEqual(['1.0.0', '2.0.0']);
  });

  it('does not reach another package or another organization', async () => {
    const mine = await seedPackage({ orgId });
    const other = await createOrganization({ partnerId });
    const theirs = await seedPackage({ orgId: other.id });
    expect((await remove(mine.catalogId, theirs.oldId)).status).toBe(404);
    expect((await remove(theirs.catalogId, theirs.oldId)).status).toBe(404);
    expect(await versionsOf(theirs.catalogId)).toEqual(['1.0.0', '2.0.0']);
  });

  it('keeps the version when the storage fails', async () => {
    const { catalogId, oldId } = await seedPackage({ orgId });
    h.deleteObjects.mockRejectedValue(new Error('storage down'));
    expect((await remove(catalogId, oldId)).status).toBe(500);
    expect(await versionsOf(catalogId)).toEqual(['1.0.0', '2.0.0']);
    expect(h.audit).not.toHaveBeenCalled();
  });
});
