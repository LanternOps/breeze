/**
 * Real-Postgres proof that a blocked mobile device stays blocked across the
 * user's own unregister and a later re-registration.
 *
 * The block is enforced by looking up `mobile_devices` on the signed `mdid`
 * claim (middleware/mobileDeviceBlocked.ts). Unregistering a blocked device
 * keeps its row as a blocked marker (push tokens cleared) instead of deleting
 * it, and `POST /mobile/devices` keys the row it writes on the signed
 * installation id, so the lookup still finds the block afterwards.
 *
 * Driven end-to-end through Hono with only the auth middleware mocked; `db`
 * is the real breeze_app pool.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';

let activeAuth: { userId: string; orgId: string; partnerId: string; sid?: string; mdid?: string } | null = null;

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      if (!activeAuth) return c.json({ error: 'Unauthorized' }, 401);
      c.set('auth', {
        scope: 'organization',
        user: { id: activeAuth.userId, email: 'mobile@test', name: 'Mobile User' },
        orgId: activeAuth.orgId,
        partnerId: activeAuth.partnerId,
        accessibleOrgIds: [activeAuth.orgId],
        canAccessOrg: (id: string) => id === activeAuth?.orgId,
        token: { sid: activeAuth.sid, ...(activeAuth.mdid ? { mdid: activeAuth.mdid } : {}) },
      });
      return withDbAccessContext(
        {
          scope: 'organization',
          orgId: activeAuth.orgId,
          accessibleOrgIds: [activeAuth.orgId],
          accessiblePartnerIds: [activeAuth.partnerId],
          userId: activeAuth.userId,
        },
        () => next()
      );
    },
    requirePermission: () => (_c: any, next: any) => next(),
    requireMfa: () => (_c: any, next: any) => next(),
  };
});

import { db, withSystemDbAccessContext } from '../../db';
import { mobileDevices, refreshTokenFamilies } from '../../db/schema';
import { getBoundMobileDeviceBlock } from '../../middleware/mobileDeviceBlocked';
import { createOrganization, createPartner, createUser } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);
// setup.ts truncates the tenant tables before every test.
afterEach(() => {
  activeAuth = null;
});

async function buildApp() {
  const { mobileRoutes } = await import('../../routes/mobile');
  const app = new Hono();
  app.route('/mobile', mobileRoutes);
  return app;
}

function unique() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function seedUser() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({
    partnerId: partner.id,
    orgId: org.id,
    email: `mobile-unregister-${unique()}@example.test`,
  });
  // Registering asks for a session that is still signed in.
  const sid = randomUUID();
  await withSystemDbAccessContext(() =>
    db.insert(refreshTokenFamilies).values({ familyId: sid, userId: user.id, absoluteExpiresAt: new Date(Date.now() + 3600_000) }));
  return { partnerId: partner.id, orgId: org.id, userId: user.id, sid };
}

async function seedDevice(
  userId: string,
  deviceId: string,
  status: 'active' | 'blocked',
  fcmToken = `fcm-${unique()}`
) {
  const [row] = await withSystemDbAccessContext(() =>
    db
      .insert(mobileDevices)
      .values({
        userId,
        deviceId,
        platform: 'android',
        fcmToken,
        ...(status === 'blocked'
          ? { status: 'blocked' as const, blockedAt: new Date(), blockedReason: 'lost phone' }
          : {}),
      })
      .returning({ id: mobileDevices.id })
  );
  return { id: row!.id, fcmToken };
}

async function rowById(id: string) {
  const [row] = await withSystemDbAccessContext(() =>
    db.select().from(mobileDevices).where(eq(mobileDevices.id, id))
  );
  return row ?? null;
}

async function registerDevice(app: Hono, bodyDeviceId: string, headers: Record<string, string> = {}) {
  return app.request('/mobile/devices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ deviceId: bodyDeviceId, platform: 'android', fcmToken: `fcm-${unique()}` }),
  });
}

async function deviceIdsForUser(userId: string) {
  const rows = await withSystemDbAccessContext(() =>
    db.select({ deviceId: mobileDevices.deviceId }).from(mobileDevices).where(eq(mobileDevices.userId, userId))
  );
  return rows.map((r) => r.deviceId);
}

describe('mobile device unregister keeps an admin block (real Postgres)', () => {
  runDb('unregistering a blocked device, then registering again, stays blocked', async () => {
    const { userId, orgId, partnerId, sid } = await seedUser();
    const installId = `install-${unique()}`;
    const blocked = await seedDevice(userId, installId, 'blocked');
    expect(await getBoundMobileDeviceBlock(userId, installId)).toEqual({ reason: 'lost phone' });

    const app = await buildApp();
    activeAuth = { userId, orgId, partnerId, sid };
    const del = await app.request(`/mobile/devices/${blocked.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);

    // The row stays as a blocked marker; its push tokens are cleared.
    const marker = await rowById(blocked.id);
    expect(marker?.status).toBe('blocked');
    expect(marker?.deviceId).toBe(installId);
    expect(marker?.fcmToken).toBeNull();
    expect(marker?.notificationsEnabled).toBe(false);

    // Re-register from the blocked install, naming a different id in the body.
    // The auth layer is mocked here on purpose: in production authMiddleware
    // refuses a token bound to a blocked install before the route runs. This
    // drives the route itself, to show that the row it writes is keyed on the
    // signed installation id (a fresh row beside the marker) and never on the
    // body id, so the block lookup still sees the marker.
    activeAuth = { userId, orgId, partnerId, sid, mdid: installId };
    const bodyId = `body-${unique()}`;
    const reg = await registerDevice(app, bodyId);
    expect(reg.status).toBe(201);

    const ids = await deviceIdsForUser(userId);
    expect(ids).not.toContain(bodyId);
    expect(ids).toContain(installId);
    expect(ids.filter((id) => id !== installId)).toEqual([expect.stringMatching(new RegExp(`^${installId}-\\d+$`))]);
    expect(await getBoundMobileDeviceBlock(userId, installId)).toEqual({ reason: 'lost phone' });
  });

  runDb('push-token unregister of a blocked device keeps the block', async () => {
    const { userId, orgId, partnerId, sid } = await seedUser();
    const installId = `install-${unique()}`;
    const blocked = await seedDevice(userId, installId, 'blocked');

    const app = await buildApp();
    activeAuth = { userId, orgId, partnerId, sid };
    const res = await app.request('/mobile/notifications/unregister', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: blocked.fcmToken }),
    });
    expect(res.status).toBe(200);

    const marker = await rowById(blocked.id);
    expect(marker?.status).toBe('blocked');
    expect(marker?.fcmToken).toBeNull();
    expect(await getBoundMobileDeviceBlock(userId, installId)).toEqual({ reason: 'lost phone' });
  });

  runDb('unregistering an active device still removes its row', async () => {
    const { userId, orgId, partnerId, sid } = await seedUser();
    const active = await seedDevice(userId, `install-${unique()}`, 'active');

    const app = await buildApp();
    activeAuth = { userId, orgId, partnerId, sid };
    const del = await app.request(`/mobile/devices/${active.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await rowById(active.id)).toBeNull();

    const missing = await app.request(`/mobile/devices/${active.id}`, { method: 'DELETE' });
    expect(missing.status).toBe(404);
  });

  runDb('push-token unregister of an active device still removes its row', async () => {
    const { userId, orgId, partnerId, sid } = await seedUser();
    const active = await seedDevice(userId, `install-${unique()}`, 'active');

    const app = await buildApp();
    activeAuth = { userId, orgId, partnerId, sid };
    const res = await app.request('/mobile/notifications/unregister', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: active.fcmToken }),
    });
    expect(res.status).toBe(200);
    expect(await rowById(active.id)).toBeNull();
  });

  runDb('a user cannot unregister another user\'s device', async () => {
    const owner = await seedUser();
    const other = await createUser({
      partnerId: owner.partnerId,
      orgId: owner.orgId,
      email: `mobile-unregister-other-${unique()}@example.test`,
    });
    const device = await seedDevice(owner.userId, `install-${unique()}`, 'blocked');

    const app = await buildApp();
    activeAuth = { userId: other.id, orgId: owner.orgId, partnerId: owner.partnerId };
    const del = await app.request(`/mobile/devices/${device.id}`, { method: 'DELETE' });
    expect(del.status).toBe(404);
    const row = await rowById(device.id);
    expect(row?.status).toBe('blocked');
    expect(row?.fcmToken).toBe(device.fcmToken);
  });

  runDb('registration keys on the signed installation id, not the body id', async () => {
    const { userId, orgId, partnerId, sid } = await seedUser();
    const installId = `install-${unique()}`;
    const bodyId = `body-${unique()}`;

    const app = await buildApp();
    activeAuth = { userId, orgId, partnerId, sid, mdid: installId };
    const reg = await registerDevice(app, bodyId);
    expect(reg.status).toBe(201);
    expect((await reg.json()).deviceId).toBe(installId);

    expect(await deviceIdsForUser(userId)).toEqual([installId]);
  });

  runDb('registration with only the installation header keys on the header', async () => {
    const { userId, orgId, partnerId, sid } = await seedUser();
    const headerId = `install-${unique()}`;

    const app = await buildApp();
    activeAuth = { userId, orgId, partnerId, sid };
    const reg = await registerDevice(app, `body-${unique()}`, { 'X-Breeze-Mobile-Device-Id': headerId });
    expect(reg.status).toBe(201);
    expect(await deviceIdsForUser(userId)).toEqual([headerId]);
  });

  runDb('registration without a signed installation id or the header is refused', async () => {
    const { userId, orgId, partnerId, sid } = await seedUser();

    const app = await buildApp();
    activeAuth = { userId, orgId, partnerId, sid };
    const reg = await registerDevice(app, `body-${unique()}`);
    expect(reg.status).toBe(400);
    expect((await reg.json()).code).toBe('installation_id_required');
    expect(await deviceIdsForUser(userId)).toEqual([]);
  });
});
