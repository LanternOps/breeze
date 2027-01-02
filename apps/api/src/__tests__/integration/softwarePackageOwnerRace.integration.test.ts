/**
 * Writes that race "make partner-wide" (#15261), against real postgres. A
 * second connection holds the move open while the organization's own user
 * writes to the package; the write must not land on the partner-wide result.
 */
import './setup';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';

type Auth = {
  scope: 'organization' | 'partner';
  orgId: string | null;
  partnerId: string;
  accessibleOrgIds: string[];
  partnerOrgAccess?: 'all' | 'selected';
};
let activeAuth: Auth;
let denyExecute = false;

const requestAuth = () => {
  const auth = activeAuth;
  return {
    ...auth,
    canAccessOrg: (id: string) => auth.accessibleOrgIds.includes(id),
    user: { id: null, email: 'integration@test' },
    token: { mfa: true },
  };
};
const dbContextOf = (auth: Auth) => ({
  scope: auth.scope,
  orgId: auth.orgId,
  accessibleOrgIds: auth.accessibleOrgIds,
  accessiblePartnerIds: auth.scope === 'partner' ? [auth.partnerId] : [],
  currentPartnerId: auth.partnerId,
  userId: null,
});

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      c.set('auth', requestAuth());
      return withDbAccessContext(dbContextOf(activeAuth), () => next());
    },
    requireScope: () => (_c: any, next: any) => next(),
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
import { softwareCatalog, softwareInstallMethods, softwareVersions } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';

let app: Hono;
// Built once, up front: a slow first import must not outlast the held change.
beforeAll(async () => { app = await buildApp(); });

async function buildApp() {
  const { softwareRoutes } = await import('../../routes/software');
  const { softwareInstallMethodRoutes } = await import('../../routes/softwareInstallMethods');
  const app = new Hono();
  app.route('/software', softwareRoutes);
  app.route('/software', softwareInstallMethodRoutes);
  return app;
}

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [catalog] = await getTestDb().insert(softwareCatalog)
    .values({ orgId: org.id, name: 'Acme Tool' })
    .returning();
  const [older] = await getTestDb().insert(softwareVersions)
    .values({ catalogId: catalog!.id, version: '0.9.0', isLatest: false })
    .returning();
  await getTestDb().insert(softwareVersions)
    .values({ catalogId: catalog!.id, version: '1.0.0', isLatest: true });
  activeAuth = { scope: 'organization', orgId: org.id, partnerId: partner.id, accessibleOrgIds: [org.id] };
  return { partner, org, catalog: catalog!, older: older! };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `write` while another transaction is part way through a change, then commits that change. */
async function during<T>(
  change: (tx: Parameters<Parameters<ReturnType<typeof getTestDb>['transaction']>[0]>[0]) => Promise<void>,
  write: () => Promise<T>,
): Promise<T> {
  let commit!: () => void;
  let started!: () => void;
  const held = new Promise<void>((resolve) => { commit = resolve; });
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const other = getTestDb().transaction(async (tx) => {
    await change(tx);
    started();
    await held;
  });
  await ready;
  const pending = write();
  await Promise.race([pending, pause(750)]);
  commit();
  await other;
  return pending;
}

/** The same locks, in the same order, as makeCatalogItemPartnerWide. */
const duringMove = <T>(catalogId: string, partnerId: string, write: () => Promise<T>) =>
  during(async (tx) => {
    await tx.execute(sql`SELECT id FROM software_catalog WHERE id = ${catalogId}::uuid FOR UPDATE`);
    await tx.update(softwareCatalog).set({ orgId: null, partnerId }).where(eq(softwareCatalog.id, catalogId));
  }, write);

const send = async (path: string, method: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

const versionsOf = (catalogId: string) =>
  getTestDb().select().from(softwareVersions)
    .where(eq(softwareVersions.catalogId, catalogId))
    .orderBy(softwareVersions.version);

beforeEach(() => {
  denyExecute = false;
});

describe('writes that race make-partner-wide (#15261)', () => {
  it('refuses a new version', async () => {
    const { partner, catalog } = await seed();

    const res = await duringMove(catalog.id, partner.id, () =>
      send(`/software/catalog/${catalog.id}/versions`, 'POST', { version: '2.0.0' }));

    expect(res.status).toBe(409);
    expect(await versionsOf(catalog.id)).toHaveLength(2);
  });

  it('refuses a version edit', async () => {
    const { partner, catalog, older } = await seed();

    const res = await duringMove(catalog.id, partner.id, () =>
      send(`/software/catalog/${catalog.id}/versions/${older.id}`, 'PATCH', { releaseNotes: 'late' }));

    expect(res.status).toBe(409);
    expect((await versionsOf(catalog.id))[0]!.releaseNotes).toBeNull();
  });

  it('refuses a promote', async () => {
    const { partner, catalog, older } = await seed();

    const res = await duringMove(catalog.id, partner.id, () =>
      send(`/software/catalog/${catalog.id}/versions/${older.id}/promote`, 'POST'));

    expect(res.status).toBe(409);
    expect((await versionsOf(catalog.id))[0]!.isLatest).toBe(false);
  });

  it('refuses a package edit', async () => {
    const { partner, catalog } = await seed();

    const res = await duringMove(catalog.id, partner.id, () =>
      send(`/software/catalog/${catalog.id}`, 'PATCH', { name: 'Renamed' }));

    expect(res.status).toBe(409);
    const [row] = await getTestDb().select().from(softwareCatalog).where(eq(softwareCatalog.id, catalog.id));
    expect(row!.name).toBe('Acme Tool');
  });

  it('refuses a new install method', async () => {
    const { partner, catalog } = await seed();

    const res = await duringMove(catalog.id, partner.id, () =>
      send(`/software/catalog/${catalog.id}/install-methods`, 'POST', {
        platform: 'windows', kind: 'winget', packageId: 'Acme.Tool',
      }));

    expect(res.status).toBe(409);
    expect(await getTestDb().select().from(softwareInstallMethods)
      .where(eq(softwareInstallMethods.catalogId, catalog.id))).toHaveLength(0);
  });

  it('refuses the AI tool the same way', async () => {
    const { partner, catalog } = await seed();
    const { registerSoftwareCatalogTools } = await import('../../services/aiToolsSoftwareCatalog');
    const { withDbAccessContext } = await import('../../db');
    const tools = new Map<string, any>();
    registerSoftwareCatalogTools(tools);

    const out = await duringMove(catalog.id, partner.id, () =>
      withDbAccessContext(dbContextOf(activeAuth), () =>
        tools.get('manage_software_catalog').handler(
          { action: 'update', catalogId: catalog.id, name: 'Renamed' },
          requestAuth(),
        ) as Promise<string>));

    expect(out).toContain('moved or removed');
    const [row] = await getTestDb().select().from(softwareCatalog).where(eq(softwareCatalog.id, catalog.id));
    expect(row!.name).toBe('Acme Tool');
  });

  it('waits for a scripted version being added, then asks for devices.execute', async () => {
    const { org, partner, catalog } = await seed();
    activeAuth = {
      scope: 'partner', orgId: null, partnerId: partner.id, accessibleOrgIds: [org.id], partnerOrgAccess: 'all',
    };
    denyExecute = true;

    // The locks an in-flight version write holds.
    const res = await during(async (tx) => {
      await tx.execute(sql`SELECT id FROM software_catalog WHERE id = ${catalog.id}::uuid FOR KEY SHARE`);
      await tx.insert(softwareVersions)
        .values({ catalogId: catalog.id, version: '2.0.0', preInstallScript: 'echo hi', installScriptsEnabled: true });
    }, () => send(`/software/catalog/${catalog.id}/make-partner-wide?orgId=${org.id}`, 'POST'));

    expect(res.status).toBe(403);
  });
});
