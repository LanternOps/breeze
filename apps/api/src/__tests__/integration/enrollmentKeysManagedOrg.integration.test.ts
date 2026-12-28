/**
 * A partner member reaches the partner's Quick Support org (it is in every
 * partner member's accessible set), but no enrollment key may be minted
 * there through the generic key routes: a key in that org would enroll
 * devices into an org Breeze manages. Real PostgreSQL/Redis.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import { createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { enrollmentKeys } from '../../db/schema';
import { enrollmentKeyRoutes } from '../../routes/enrollmentKeys';
import { deviceRoutes } from '../../routes/devices';
import { createAccessToken } from '../../services/jwt';

const runDb = it.runIf(!!process.env.DATABASE_URL);

describe('enrollment keys on the partner\'s Quick Support org', () => {
  runDb('are refused by every generic mint route, and no key is written', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const token = await createAccessToken({
      sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: null, partnerId: env.partner.id,
      scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    const qs = (await createOrganization({ partnerId: env.partner.id, type: 'quick_support', name: 'Quick Support' }))!;
    const qsSite = await createSite({ orgId: qs.id, name: 'Quick Support' });
    const app = new Hono();
    app.route('/enrollment-keys', enrollmentKeyRoutes);
    app.route('/devices', deviceRoutes);
    const post = (path: string, body?: unknown) => app.request(path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    const created = await post('/enrollment-keys', { orgId: qs.id, siteId: qsSite.id, name: 'qs key' });
    expect(created.status, await created.clone().text()).toBe(409);
    expect(await created.json()).toMatchObject({ code: 'ORG_PROTECTED' });

    const parent = await post('/enrollment-keys/add-device-parent', { orgId: qs.id, siteId: qsSite.id });
    expect(parent.status, await parent.clone().text()).toBe(409);
    expect(await parent.json()).toMatchObject({ code: 'ORG_PROTECTED' });

    const onboarding = await post(`/devices/onboarding-token?orgId=${qs.id}`, {});
    expect(onboarding.status, await onboarding.clone().text()).toBe(409);
    expect(await onboarding.json()).toMatchObject({ code: 'ORG_PROTECTED' });

    expect(await getTestDb().select({ id: enrollmentKeys.id }).from(enrollmentKeys).where(eq(enrollmentKeys.orgId, qs.id)))
      .toEqual([]);

    // The partner's own customer org is unaffected.
    const ordinary = await post('/enrollment-keys', { orgId: env.organization.id, siteId: env.site.id, name: 'customer key' });
    expect(ordinary.status, await ordinary.clone().text()).toBe(201);
  });

  runDb('refuses rotating a key already there, and leaves the key unchanged', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const token = await createAccessToken({
      sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: null, partnerId: env.partner.id,
      scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    const qs = (await createOrganization({ partnerId: env.partner.id, type: 'quick_support', name: 'Quick Support' }))!;
    const qsSite = await createSite({ orgId: qs.id, name: 'Quick Support' });
    // A key written before key creation was refused there.
    const [stored] = await getTestDb().insert(enrollmentKeys).values({
      orgId: qs.id, siteId: qsSite.id, name: 'legacy qs key',
      key: randomUUID().replaceAll('-', '').padEnd(64, '0'),
      maxUsage: 5, usageCount: 5, expiresAt: new Date(Date.now() + 86_400_000), createdBy: env.user.id,
    }).returning();
    const app = new Hono();
    app.route('/enrollment-keys', enrollmentKeyRoutes);

    const rotated = await app.request(`/enrollment-keys/${stored!.id}/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(rotated.status, await rotated.clone().text()).toBe(409);
    expect(await rotated.json()).toMatchObject({ code: 'ORG_PROTECTED' });

    const [after] = await getTestDb().select().from(enrollmentKeys).where(eq(enrollmentKeys.id, stored!.id));
    expect(after).toMatchObject({
      key: stored!.key, usageCount: 5, credentialGeneration: stored!.credentialGeneration,
    });
  });
});
