/**
 * POST /software/catalog/:id/make-partner-wide (#15261), against real postgres
 * as breeze_app so the dual-axis RLS policies are what decide the reads and the
 * ownership change. Auth middleware is stubbed; the request DB context is real.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';

type Auth = {
  scope: 'organization' | 'partner';
  orgId: string | null;
  partnerId: string;
  accessibleOrgIds: string[];
  partnerOrgAccess?: 'all' | 'selected';
};
let activeAuth: Auth;
let denyExecute = false;

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      const auth = activeAuth;
      c.set('auth', {
        ...auth,
        canAccessOrg: (id: string) => auth.accessibleOrgIds.includes(id),
        user: { id: null, email: 'integration@test' },
      });
      return withDbAccessContext(
        {
          scope: auth.scope,
          orgId: auth.orgId,
          accessibleOrgIds: auth.accessibleOrgIds,
          accessiblePartnerIds: auth.scope === 'partner' ? [auth.partnerId] : [],
          currentPartnerId: auth.partnerId,
          userId: null,
        },
        () => next(),
      );
    },
    requireScope: (...scopes: string[]) => (c: any, next: any) =>
      scopes.includes(activeAuth.scope) ? next() : c.json({ error: 'Forbidden' }, 403),
    requirePermission: (_resource: string, action: string) => (c: any, next: any) =>
      denyExecute && action === 'execute' ? c.json({ error: 'Permission denied' }, 403) : next(),
    requireMfa: () => (_c: any, next: any) => next(),
  };
});

vi.mock('../../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeRouteAudit: vi.fn(),
  writeAuditEvent: vi.fn(),
}));

import { getTestDb } from './setup';
import {
  automationResourceBindings,
  automations,
  softwareCatalog,
  softwareDeployments,
  softwareUploadSessions,
  softwareVersions,
} from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';
import { writeRouteAudit } from '../../services/auditEvents';

async function buildApp() {
  const { softwareRoutes } = await import('../../routes/software');
  const app = new Hono();
  app.route('/software', softwareRoutes);
  return app;
}

async function seed(options: { name?: string; installScripts?: boolean } = {}) {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const [catalog] = await getTestDb().insert(softwareCatalog)
    .values({ orgId: orgA.id, name: options.name ?? 'Acme Tool' })
    .returning();
  const [version] = await getTestDb().insert(softwareVersions)
    .values({
      catalogId: catalog!.id,
      version: '1.0.0',
      isLatest: true,
      ...(options.installScripts ? { preInstallScript: 'echo hi', installScriptsEnabled: true } : {}),
    })
    .returning();
  activeAuth = {
    scope: 'partner',
    orgId: null,
    partnerId: partner.id,
    accessibleOrgIds: [orgA.id, orgB.id],
    partnerOrgAccess: 'all',
  };
  return { partner, orgA, orgB, catalog: catalog!, version: version! };
}

const move = async (id: string, orgId: string) =>
  (await buildApp()).request(`/software/catalog/${id}/make-partner-wide?orgId=${orgId}`, { method: 'POST' });

const ownerOf = async (id: string) => {
  const [row] = await getTestDb()
    .select({ orgId: softwareCatalog.orgId, partnerId: softwareCatalog.partnerId })
    .from(softwareCatalog)
    .where(eq(softwareCatalog.id, id));
  return row;
};

const listedIds = async (query: string) => {
  const res = await (await buildApp()).request(`/software/catalog?limit=100${query}`);
  expect(res.status).toBe(200);
  return ((await res.json()).data as Array<{ id: string }>).map((row) => row.id);
};

beforeEach(() => {
  denyExecute = false;
  vi.mocked(writeRouteAudit).mockClear();
});

describe('POST /software/catalog/:id/make-partner-wide (#15261)', () => {
  it('moves the same row to the partner, keeping its version and deployment history', async () => {
    const { partner, orgA, orgB, catalog, version } = await seed();
    await getTestDb().insert(softwareDeployments).values({
      orgId: orgA.id,
      name: 'Deploy Acme',
      softwareVersionId: version.id,
      deploymentType: 'install',
      targetType: 'device',
      scheduleType: 'immediate',
    });
    expect(await listedIds(`&orgId=${orgB.id}`)).not.toContain(catalog.id);

    const res = await move(catalog.id, orgA.id);

    expect(res.status).toBe(200);
    expect(await ownerOf(catalog.id)).toEqual({ orgId: null, partnerId: partner.id });
    expect(await listedIds(`&orgId=${orgB.id}`)).toContain(catalog.id);
    const versions = await (await buildApp())
      .request(`/software/catalog/${catalog.id}/versions?orgId=${orgB.id}`);
    expect(versions.status).toBe(200);
    expect(JSON.stringify(await versions.json())).toContain(version.id);
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'software.catalog.make_partner_wide',
      details: { previousOrgId: orgA.id, partnerId: partner.id },
    }));

    // The accepted trade-off: the original organization's own users lose it.
    activeAuth = { scope: 'organization', orgId: orgA.id, partnerId: partner.id, accessibleOrgIds: [orgA.id] };
    expect(await listedIds('')).not.toContain(catalog.id);
    // Their deployment history is still there.
    expect(await getTestDb().select({ id: softwareDeployments.id }).from(softwareDeployments)
      .where(eq(softwareDeployments.softwareVersionId, version.id))).toHaveLength(1);
  });

  it('keeps an automation that deploys the package pointed at its new owner', async () => {
    const { partner, orgA, catalog } = await seed();
    const [automation] = await getTestDb().insert(automations).values({
      orgId: orgA.id,
      name: 'Install Acme',
      trigger: { type: 'manual' },
      actions: [{ type: 'deploy_software', catalogId: catalog.id }],
    }).returning();
    await getTestDb().insert(automationResourceBindings).values({
      automationId: automation!.id,
      orgId: orgA.id,
      resourceKind: 'software_catalog',
      resourceId: catalog.id,
      expectedResourceOrgId: orgA.id,
    });

    expect((await move(catalog.id, orgA.id)).status).toBe(200);

    const [binding] = await getTestDb().select().from(automationResourceBindings)
      .where(eq(automationResourceBindings.automationId, automation!.id));
    expect(binding).toMatchObject({
      orgId: orgA.id,
      state: 'active',
      expectedResourceOrgId: null,
      expectedResourcePartnerId: partner.id,
    });
  });

  it('refuses a name another partner-wide package already has', async () => {
    const { partner, orgA, catalog } = await seed();
    await getTestDb().insert(softwareCatalog).values({ orgId: null, partnerId: partner.id, name: ' ACME TOOL ' });

    const res = await move(catalog.id, orgA.id);

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain('ACME TOOL');
    expect(await ownerOf(catalog.id)).toEqual({ orgId: orgA.id, partnerId: null });
  });

  it('refuses while an installer upload is active', async () => {
    const { orgA, catalog } = await seed();
    await getTestDb().insert(softwareUploadSessions).values({
      orgId: orgA.id,
      catalogId: catalog.id,
      fileName: 'a.msi',
      fileSize: 10,
      chunkSize: 5,
      tempPath: '/tmp/a',
      ownerInstanceId: 'test',
    });

    expect((await move(catalog.id, orgA.id)).status).toBe(409);
    expect(await ownerOf(catalog.id)).toEqual({ orgId: orgA.id, partnerId: null });
  });

  it('needs devices.execute when a version carries install scripts', async () => {
    const { orgA, catalog } = await seed({ installScripts: true });
    denyExecute = true;

    expect((await move(catalog.id, orgA.id)).status).toBe(403);
    expect(await ownerOf(catalog.id)).toEqual({ orgId: orgA.id, partnerId: null });

    denyExecute = false;
    expect((await move(catalog.id, orgA.id)).status).toBe(200);
  });

  it('refuses a partner user without access to every organization', async () => {
    const { orgA, catalog } = await seed();
    activeAuth.partnerOrgAccess = 'selected';

    expect((await move(catalog.id, orgA.id)).status).toBe(403);
    expect(await ownerOf(catalog.id)).toEqual({ orgId: orgA.id, partnerId: null });
  });

  it('refuses an organization user', async () => {
    const { partner, orgA, catalog } = await seed();
    activeAuth = { scope: 'organization', orgId: orgA.id, partnerId: partner.id, accessibleOrgIds: [orgA.id] };

    expect((await move(catalog.id, orgA.id)).status).toBe(403);
    expect(await ownerOf(catalog.id)).toEqual({ orgId: orgA.id, partnerId: null });
  });

  it('answers 404 to another partner and changes nothing', async () => {
    const { orgA, catalog } = await seed();
    const other = await seed({ name: 'Other' });

    expect((await move(catalog.id, orgA.id)).status).toBe(404);
    expect(other.partner.id).toBe(activeAuth.partnerId);
    expect(await ownerOf(catalog.id)).toEqual({ orgId: orgA.id, partnerId: null });
  });

  it('refuses an integration package and an archived one', async () => {
    const { orgA, catalog } = await seed();
    await getTestDb().update(softwareCatalog).set({ integrationProvider: 'huntress' })
      .where(eq(softwareCatalog.id, catalog.id));
    expect((await move(catalog.id, orgA.id)).status).toBe(403);

    await getTestDb().update(softwareCatalog).set({ integrationProvider: null, deletedAt: new Date() })
      .where(eq(softwareCatalog.id, catalog.id));
    expect((await move(catalog.id, orgA.id)).status).toBe(404);
    expect(await ownerOf(catalog.id)).toEqual({ orgId: orgA.id, partnerId: null });
  });

  it('answers 409 for a package that is already partner-wide', async () => {
    const { orgA, catalog } = await seed();
    expect((await move(catalog.id, orgA.id)).status).toBe(200);

    expect((await move(catalog.id, orgA.id)).status).toBe(409);
  });
});
