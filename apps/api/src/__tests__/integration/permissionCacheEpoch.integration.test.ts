/**
 * Rights that were taken away do not stay in another process's memory when the
 * invalidation in Redis never arrives. Every change here is committed straight
 * to Postgres, without `clearPermissionCache`: that is what this process sees
 * when the change was made elsewhere and the counter in Redis was lost.
 */
import './setup';

import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { organizationUsers, permissions, rolePermissions } from '../../db/schema';
import { authMiddleware, requirePermission } from '../../middleware/auth';
import { clearPermissionCache, getUserPermissions, hasPermission } from '../../services/permissions';
import { createSite, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL && !!process.env.REDIS_URL);

type Environment = Awaited<ReturnType<typeof setupTestEnvironment>>;

function buildApp() {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.get('/scripts', requirePermission('scripts', 'write'), (c) => c.json({ sites: c.get('permissions' as never) }));
  return app;
}

const call = (app: Hono, env: Environment) =>
  app.request('/scripts', { headers: { Authorization: `Bearer ${env.token}` } });

/** Another process removes `scripts:write` from the role; nothing reaches this one. */
async function removeGrantElsewhere(env: Environment) {
  const [grant] = await getTestDb().select({ id: permissions.id }).from(permissions)
    .innerJoin(rolePermissions, eq(rolePermissions.permissionId, permissions.id))
    .where(and(eq(rolePermissions.roleId, env.role.id), eq(permissions.resource, 'scripts')));
  await getTestDb().delete(rolePermissions).where(and(
    eq(rolePermissions.roleId, env.role.id),
    eq(rolePermissions.permissionId, grant!.id),
  ));
}

const mayWriteScripts = async (env: Environment) => {
  const rights = await getUserPermissions(env.user.id, {
    orgId: env.organization.id, partnerId: env.partner.id,
  });
  return rights !== null && hasPermission(rights, 'scripts', 'write');
};

describe('permission cache against the durable permission version', () => {
  let env: Environment;

  beforeEach(async () => {
    await clearPermissionCache();
    env = await setupTestEnvironment({
      rolePermissions: [{ resource: 'scripts', action: 'write' }, { resource: 'devices', action: 'read' }],
    });
  });
  afterEach(() => { vi.useRealTimers(); });

  runDb('a removed right is gone on the next request', async () => {
    const app = buildApp();
    expect((await call(app, env)).status).toBe(200);
    expect((await call(app, env)).status).toBe(200);

    await removeGrantElsewhere(env);

    expect((await call(app, env)).status).toBe(403);
  });

  runDb('so is a site that was taken away', async () => {
    const other = await createSite({ orgId: env.organization.id, name: 'Other site' });
    const app = buildApp();
    expect((await call(app, env)).status).toBe(200);

    await getTestDb().update(organizationUsers).set({ siteIds: [other.id] }).where(and(
      eq(organizationUsers.userId, env.user.id),
      eq(organizationUsers.orgId, env.organization.id),
    ));

    const response = await call(app, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ sites: { allowedSiteIds: [other.id] } });
  });

  runDb('a right that was added is there on the next request', async () => {
    await removeGrantElsewhere(env);
    await clearPermissionCache();
    const app = buildApp();
    expect((await call(app, env)).status).toBe(403);
    const [grant] = await getTestDb().select({ id: permissions.id }).from(permissions)
      .where(and(eq(permissions.resource, 'scripts'), eq(permissions.action, 'write')));
    await getTestDb().insert(rolePermissions).values({ roleId: env.role.id, permissionId: grant!.id });
    expect((await call(app, env)).status).toBe(200);
  });

  runDb('without a request of that user (a worker, an approver list) it is gone after half a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(await mayWriteScripts(env)).toBe(true);
    await removeGrantElsewhere(env);

    vi.setSystemTime(Date.now() + 31_000);
    expect(await mayWriteScripts(env)).toBe(false);
  });

  runDb('unchanged rights are still served from memory in between', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = await getUserPermissions(env.user.id, { orgId: env.organization.id });
    vi.setSystemTime(Date.now() + 31_000);
    // The first look after the half minute may load once more, to learn the version.
    const second = await getUserPermissions(env.user.id, { orgId: env.organization.id });
    vi.setSystemTime(Date.now() + 31_000);
    expect(await getUserPermissions(env.user.id, { orgId: env.organization.id })).toBe(second);
    expect(second).toEqual(first);
  });
});
