/**
 * Upload session caps under concurrent creates, through the real software
 * router on real Postgres as `breeze_app`. Object storage is mocked; auth,
 * RBAC, RLS and the session writes are real.
 *
 * The create route reads the owner's active sessions and then inserts the new
 * one. Two creates that both read before either inserts would each see room
 * under the cap, so the read and the insert run under a per-owner lock. These
 * tests pin:
 *   1. a burst of creates from one user lands exactly the per-user cap;
 *   2. a burst from several users of one org lands exactly the per-org cap;
 *   3. both interleavings against a create that holds the owner lock: the
 *      waiting create sees the other's committed sessions (429), and when the
 *      other commits nothing the waiting create still succeeds (201);
 *   4. a burst from several partner admins against a partner-owned package
 *      lands exactly the per-owner cap (the partner's own lock key).
 */
import './setup';
import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, isNull } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

vi.mock('../../services/s3Storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/s3Storage')>()),
  isS3Configured: () => true,
  uploadBinary: vi.fn(async () => undefined),
  deleteBinary: vi.fn(async () => undefined),
}));
vi.mock('../../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/auditEvents')>()),
  writeRouteAudit: vi.fn(),
}));

import { getTestDb } from './setup';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createRole,
  createUser,
  grantRolePermissions,
  setupTestEnvironment,
} from './db-utils';
import { softwareCatalog, softwareUploadSessions } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import {
  MAX_ACTIVE_UPLOAD_SESSIONS_PER_ORG,
  MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER,
} from '../../routes/softwareUploads';

const runDb = it.runIf(!!process.env.DATABASE_URL && !!process.env.DATABASE_URL_APP);

type OwnerLockSql = (owner: { kind: 'organization'; orgId: string }) => SQL;

async function partnerToken(userId: string, email: string, roleId: string, partnerId: string) {
  return createAccessToken({
    sub: userId,
    email,
    roleId,
    orgId: null,
    partnerId,
    scope: 'partner',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
}

async function orgToken(userId: string, email: string, roleId: string, partnerId: string, orgId: string) {
  return createAccessToken({
    sub: userId,
    email,
    roleId,
    orgId,
    partnerId,
    scope: 'organization',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
}

async function seed(extraUsers = 0) {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const partnerId = env.partner.id;
  const orgId = env.organization.id;
  const database = getTestDb();
  const [catalog] = await database.insert(softwareCatalog).values({
    orgId,
    name: 'Synthetic Installer',
    vendor: 'Example Vendor',
    category: 'utility',
  }).returning();
  if (!catalog) throw new Error('failed to seed the org catalog row');

  const users = [{
    id: env.user.id,
    token: await orgToken(env.user.id, env.user.email, env.role.id, partnerId, orgId),
  }];
  for (let i = 0; i < extraUsers; i += 1) {
    const user = await createUser({ partnerId, orgId });
    const role = await createRole({ scope: 'organization', orgId });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToOrganization(user.id, orgId, role.id);
    users.push({ id: user.id, token: await orgToken(user.id, user.email, role.id, partnerId, orgId) });
  }

  const app = new Hono();
  const { softwareRoutes } = await import('../../routes/software');
  app.route('/software', softwareRoutes);

  const create = (token: string) =>
    app.request(`/software/catalog/${catalog.id}/versions/uploads`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'installer.msi',
        fileSize: 1024,
        chunkSize: 256 * 1024,
        version: '1.0.0',
        supportedOs: ['windows'],
      }),
    });

  const sessionCount = async () =>
    (await database.select({ id: softwareUploadSessions.id })
      .from(softwareUploadSessions)
      .where(eq(softwareUploadSessions.orgId, orgId))).length;

  return { database, orgId, catalog, users, create, sessionCount };
}

function statuses(responses: Response[]): number[] {
  return responses.map((r) => r.status).sort();
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('upload session caps under concurrent creates (breeze_app)', () => {
  runDb('a burst of creates from one user lands exactly the per-user cap', async () => {
    const { users, create, sessionCount } = await seed();
    const burst = MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER + 4;

    const responses = await Promise.all(Array.from({ length: burst }, () => create(users[0]!.token)));
    const codes = statuses(responses);

    expect(codes.filter((s) => s === 201)).toHaveLength(MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER);
    expect(codes.filter((s) => s === 429)).toHaveLength(burst - MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER);
    expect(await sessionCount()).toBe(MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER);
  });

  runDb('a burst from several users of one org lands exactly the per-org cap', async () => {
    // Enough users that the per-user caps sum past the per-org cap.
    const userCount = Math.ceil(MAX_ACTIVE_UPLOAD_SESSIONS_PER_ORG / MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER) + 1;
    const { users, create, sessionCount } = await seed(userCount - 1);

    const responses = await Promise.all(users.flatMap((u) =>
      Array.from({ length: MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER }, () => create(u.token))));
    const codes = statuses(responses);

    expect(codes.filter((s) => s === 201)).toHaveLength(MAX_ACTIVE_UPLOAD_SESSIONS_PER_ORG);
    expect(await sessionCount()).toBe(MAX_ACTIVE_UPLOAD_SESSIONS_PER_ORG);
  });

  runDb('a burst from several partner admins against a partner-owned package lands exactly the per-owner cap', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' }); // orgAccess 'all'
    const partnerId = env.partner.id;
    const childOrgId = env.organization.id;
    const database = getTestDb();
    const [catalog] = await database.insert(softwareCatalog).values({
      partnerId,
      name: 'Synthetic Installer',
      vendor: 'Example Vendor',
      category: 'utility',
    }).returning();
    if (!catalog) throw new Error('failed to seed the partner catalog row');

    // Enough admins that the per-user caps sum past the per-owner cap.
    const userCount = Math.ceil(MAX_ACTIVE_UPLOAD_SESSIONS_PER_ORG / MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER) + 1;
    const tokens = [await partnerToken(env.user.id, env.user.email, env.role.id, partnerId)];
    for (let i = 1; i < userCount; i += 1) {
      const user = await createUser({ partnerId, orgId: null });
      const role = await createRole({ scope: 'partner', partnerId });
      await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
      await assignUserToPartner(user.id, partnerId, role.id, 'all');
      tokens.push(await partnerToken(user.id, user.email, role.id, partnerId));
    }

    const app = new Hono();
    const { softwareRoutes } = await import('../../routes/software');
    app.route('/software', softwareRoutes);
    const create = (token: string) =>
      app.request(`/software/catalog/${catalog.id}/versions/uploads?orgId=${childOrgId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: 'installer.msi',
          fileSize: 1024,
          chunkSize: 256 * 1024,
          version: '1.0.0',
          supportedOs: ['windows'],
        }),
      });

    const responses = await Promise.all(tokens.flatMap((token) =>
      Array.from({ length: MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER }, () => create(token))));
    const codes = statuses(responses);

    expect(codes.filter((s) => s === 201)).toHaveLength(MAX_ACTIVE_UPLOAD_SESSIONS_PER_ORG);
    const partnerSessions = await database.select({ id: softwareUploadSessions.id })
      .from(softwareUploadSessions)
      .where(and(isNull(softwareUploadSessions.orgId), eq(softwareUploadSessions.partnerId, partnerId)));
    expect(partnerSessions).toHaveLength(MAX_ACTIVE_UPLOAD_SESSIONS_PER_ORG);
  });

  describe('a create that waits on another holding the owner lock', () => {
    async function holdOwnerLock(
      database: ReturnType<typeof getTestDb>,
      orgId: string,
      whileHeld: (tx: Parameters<Parameters<ReturnType<typeof getTestDb>['transaction']>[0]>[0]) => Promise<void>,
    ) {
      const mod = await import('../../services/softwareUploadOwner') as { uploadOwnerSessionCreateLockSql?: OwnerLockSql };
      expect(typeof mod.uploadOwnerSessionCreateLockSql).toBe('function');
      const lockSql = mod.uploadOwnerSessionCreateLockSql!({ kind: 'organization', orgId });

      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let signalLocked!: () => void;
      const locked = new Promise<void>((resolve) => { signalLocked = resolve; });
      const holder = database.transaction(async (tx) => {
        await tx.execute(lockSql);
        signalLocked();
        await released;
        await whileHeld(tx);
      });
      await locked;
      return { release, holder };
    }

    runDb('sees the sessions the lock holder committed and is refused', async () => {
      const { database, orgId, catalog, users, create, sessionCount } = await seed();
      const { release, holder } = await holdOwnerLock(database, orgId, async (tx) => {
        await tx.insert(softwareUploadSessions).values(
          Array.from({ length: MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER }, () => {
            const id = randomUUID();
            return {
              id,
              orgId,
              catalogId: catalog.id,
              fileName: 'installer.msi',
              fileSize: 1024,
              chunkSize: 256 * 1024,
              bytesReceived: 0,
              status: 'active',
              tempPath: `/nonexistent/session-${id}.part`,
              ownerInstanceId: randomUUID(),
              versionMetadata: { version: '1.0.0' },
              createdBy: users[0]!.id,
            };
          }),
        );
      });

      const pending = Promise.resolve(create(users[0]!.token));
      const early = await Promise.race([pending.then(() => 'settled'), sleep(500).then(() => 'waiting')]);
      expect(early).toBe('waiting');

      release();
      await holder;
      const res = await pending;
      expect(res.status, await res.clone().text()).toBe(429);
      expect(await sessionCount()).toBe(MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER);
    });

    runDb('proceeds once the lock holder commits without adding a session', async () => {
      const { database, orgId, users, create, sessionCount } = await seed();
      const { release, holder } = await holdOwnerLock(database, orgId, async () => undefined);

      const pending = Promise.resolve(create(users[0]!.token));
      const early = await Promise.race([pending.then(() => 'settled'), sleep(500).then(() => 'waiting')]);
      expect(early).toBe('waiting');

      release();
      await holder;
      const res = await pending;
      expect(res.status, await res.clone().text()).toBe(201);
      expect(await sessionCount()).toBe(1);
    });
  });

  runDb('sequential creates still succeed up to the per-user cap, then refuse', async () => {
    const { users, create, sessionCount } = await seed();
    for (let i = 0; i < MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER; i += 1) {
      const res = await create(users[0]!.token);
      expect(res.status, await res.clone().text()).toBe(201);
    }
    const refused = await create(users[0]!.token);
    expect(refused.status).toBe(429);
    expect(await sessionCount()).toBe(MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER);
  });
});
