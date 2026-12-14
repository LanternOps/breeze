/**
 * Deploy-key alerts (#8318 wave D-2, spec 2026-10-12 §10.5) against real
 * Postgres + Redis.
 *
 * Proven here:
 *   - the recipients are the partner's full partner admins: all-org access and
 *     a role granting devices:write AND organizations:write; never a
 *     technician limited to selected orgs, nor someone with one permission;
 *   - an alert is a partner-wide in-app notification (org NULL) per
 *     recipient, linking to the key tab, written past forced RLS;
 *   - the same alert in the same period is sent once: the Redis marker stops
 *     it, and without the marker the notification dedupe key does;
 *   - the daily expiry job warns exactly the active keys expiring within 30
 *     days, once each, and nothing while the platform flag is off;
 *   - the cap alerts fire when a cap is reached (§10.5): on the enrollment
 *     that fills the key's sub-cap or the partner's holding area, and on a
 *     refusal by either; an enrollment below the cap raises nothing; the
 *     rate bucket's refusal raises the rate alert. End to end through the
 *     route.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/deployKeyAlerts.integration.test.ts
 */
import './setup';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import {
  assignUserToPartner,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { seedParkedDevice } from './unassignedPoolFixtures';
import { devicePoolAssignmentEvents, partnerDeployKeys, partners, userNotifications } from '../../db/schema';
import {
  DEPLOY_KEY_ALERT_LINK,
  deployKeyAlertDedupeKey,
  raiseDeployKeyAlert,
  resolveDeployKeyAlertRecipients,
} from '../../services/deployKeys/alerts';
import { runDeployKeyExpiryWarningOnce } from '../../jobs/deployKeyExpiryWarning';
import { generateDeployKey, hashDeployKey } from '../../services/deployKeys/keyFormat';
import { getOrCreateUnassignedPoolOrg } from '../../services/unassignedPool/poolOrg';
import { enrollmentRoutes } from '../../routes/agents/enrollment';
import { getRedis } from '../../services/redis';
import { DEPLOY_KEY_RATE, PARKED_DEVICES_PER_PARTNER_MAX } from '../../services/unassignedPool/limits';
import { PERMISSIONS } from '../../services/permissions';

const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const name of ['PRE_ASSIGNMENT_ENROLLMENT_ENABLED', 'AGENT_ENROLL_RATE_LIMIT', 'AGENT_ENROLLMENT_SECRET', 'BREEZE_BILLING_URL']) {
    saved[name] = process.env[name];
  }
  process.env.AGENT_ENROLL_RATE_LIMIT = '1000';
  delete process.env.BREEZE_BILLING_URL;
});
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

let partnerId: string;
let admins: { full: string; limited: string; devicesOnly: string; disabled: string };

async function partnerMember(roleId: string, orgAccess: 'all' | 'selected', status: 'active' | 'disabled' = 'active') {
  const user = await createUser({ partnerId, email: `alert-${randomUUID()}@example.com`, status });
  await assignUserToPartner(user.id, partnerId, roleId, orgAccess);
  return user.id;
}

beforeEach(async () => {
  process.env.PRE_ASSIGNMENT_ENROLLMENT_ENABLED = 'true';
  delete process.env.AGENT_ENROLLMENT_SECRET;
  const partner = await createPartner({ status: 'active' });
  partnerId = partner.id;
  await getTestDb().update(partners).set({ deployKeyEnrollmentEnabled: true }).where(eq(partners.id, partnerId));

  const adminRole = await createRole({ scope: 'partner', partnerId, name: `admin-${randomUUID()}` });
  await grantRolePermissions(adminRole.id, [PERMISSIONS.DEVICES_WRITE, PERMISSIONS.ORGS_WRITE]);
  const devicesRole = await createRole({ scope: 'partner', partnerId, name: `devices-${randomUUID()}` });
  await grantRolePermissions(devicesRole.id, [PERMISSIONS.DEVICES_WRITE]);
  admins = {
    full: await partnerMember(adminRole.id, 'all'),
    limited: await partnerMember(adminRole.id, 'selected'),
    devicesOnly: await partnerMember(devicesRole.id, 'all'),
    disabled: await partnerMember(adminRole.id, 'all', 'disabled'),
  };
});

async function seedKey(overrides: Partial<{ expiresInDays: number; status: 'active' | 'revoked'; maxParked: number; forPartner: string }> = {}) {
  const owner = overrides.forPartner ?? partnerId;
  await getOrCreateUnassignedPoolOrg(owner);
  const plaintext = generateDeployKey();
  const [row] = await getTestDb().insert(partnerDeployKeys).values({
    partnerId: owner,
    name: 'Front desk image',
    imageLabel: `win11-${randomUUID().slice(0, 6)}`,
    keyHash: hashDeployKey(plaintext),
    expiresAt: new Date(Date.now() + (overrides.expiresInDays ?? 200) * 86_400_000),
    maxUsage: 1000,
    maxParked: overrides.maxParked ?? 20,
    status: overrides.status ?? 'active',
    ...(overrides.status === 'revoked' ? { revokedAt: new Date() } : {}),
  }).returning();
  return { row: row!, plaintext };
}

async function notificationsFor(userIds: string[]) {
  return getTestDb().select().from(userNotifications).where(inArray(userNotifications.userId, userIds));
}

async function waitForNotifications(userId: string, count: number, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const rows = await notificationsFor([userId]);
    if (rows.length >= count || Date.now() > until) return rows;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('recipients', () => {
  it('are the active full partner admins holding both permissions, nobody else', async () => {
    expect(await resolveDeployKeyAlertRecipients(partnerId)).toEqual([admins.full]);
  });
});

describe('raiseDeployKeyAlert', () => {
  it('writes one partner-wide notification per recipient, once per period', async () => {
    const { row } = await seedKey();
    const alert = { kind: 'key_parked_cap' as const, partnerId, deployKeyId: row.id, parkedCount: 3, maxParked: 3 };
    expect(await raiseDeployKeyAlert(alert)).toEqual({ status: 'sent', recipients: 1 });

    const sent = await notificationsFor(Object.values(admins));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      userId: admins.full,
      orgId: null,
      type: 'security',
      link: DEPLOY_KEY_ALERT_LINK,
      dedupeKey: deployKeyAlertDedupeKey(alert, new Date()),
      metadata: { kind: 'key_parked_cap', partnerId, deployKeyId: row.id },
    });
    expect(sent[0]!.message).toContain('Front desk image');

    // The Redis marker stops the repeat.
    expect(await raiseDeployKeyAlert(alert)).toEqual({ status: 'duplicate' });
    // Without the marker, the notification dedupe key does.
    await getRedis()!.del(`${deployKeyAlertDedupeKey(alert, new Date())}:marker`);
    expect(await raiseDeployKeyAlert(alert)).toEqual({ status: 'duplicate' });
    expect(await notificationsFor([admins.full])).toHaveLength(1);
  });

  it('a key of another partner is not found and notifies nobody', async () => {
    const other = await createPartner({ status: 'active' });
    const { row } = await seedKey({ forPartner: other.id });
    expect(await raiseDeployKeyAlert({ kind: 'expiring', partnerId, deployKeyId: row.id, expiresAt: row.expiresAt }))
      .toEqual({ status: 'key_not_found' });
    expect(await notificationsFor(Object.values(admins))).toEqual([]);
  });
});

describe('daily expiry warning', () => {
  it('warns the active keys expiring within 30 days, once each', async () => {
    const soon = await seedKey({ expiresInDays: 10 });
    const edge = await seedKey({ expiresInDays: 29 });
    await seedKey({ expiresInDays: 45 });
    await seedKey({ expiresInDays: 10, status: 'revoked' });
    const expired = await seedKey({ expiresInDays: 10 });
    // The lifetime CHECK wants expires_at after created_at: move both back.
    await getTestDb().update(partnerDeployKeys)
      .set({ createdAt: sql`now() - interval '30 days'`, expiresAt: sql`now() - interval '1 day'` })
      .where(eq(partnerDeployKeys.id, expired.row.id));

    const first = await runDeployKeyExpiryWarningOnce();
    const mine = (await notificationsFor([admins.full])).map((n) => (n.metadata as { deployKeyId: string }).deployKeyId).sort();
    expect(mine).toEqual([soon.row.id, edge.row.id].sort());
    expect(first.sent).toBeGreaterThanOrEqual(2);

    await runDeployKeyExpiryWarningOnce();
    expect(await notificationsFor([admins.full])).toHaveLength(2);
  });

  it('does nothing while the platform flag is off', async () => {
    await seedKey({ expiresInDays: 10 });
    process.env.PRE_ASSIGNMENT_ENROLLMENT_ENABLED = 'false';
    expect(await runDeployKeyExpiryWarningOnce()).toMatchObject({ candidates: 0, sent: 0 });
    expect(await notificationsFor([admins.full])).toEqual([]);
  });
});

describe('enrollments raise the cap and rate alerts', () => {
  function app(): Hono {
    const a = new Hono();
    a.route('/agents', enrollmentRoutes);
    return a;
  }
  const enroll = async (enrollmentKey: string) => {
    const hostname = `parked-${randomUUID().slice(0, 8)}`;
    const res = await app().request('/agents/enroll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enrollmentKey, hostname, osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '1.0.0-test',
      }),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const kindsFor = async (userId: string) =>
    (await notificationsFor([userId])).map((n) => (n.metadata as { kind: string }).kind).sort();

  const quiet = () => new Promise((resolve) => setTimeout(resolve, 300));

  it('the enrollment that fills the key\'s sub-cap alerts; one below it does not', async () => {
    const { row, plaintext } = await seedKey({ maxParked: 2 });
    expect((await enroll(plaintext)).status).toBe(201);
    await quiet();
    expect(await kindsFor(admins.full)).toEqual([]);

    expect((await enroll(plaintext)).status).toBe(201);
    const rows = await waitForNotifications(admins.full, 1);
    expect(rows.map((n) => n.metadata)).toEqual([{ kind: 'key_parked_cap', partnerId, deployKeyId: row.id }]);
    expect(rows[0]!.message).toContain('2 of its 2 devices');

    // The refusal that follows the same day sends nothing new.
    expect((await enroll(plaintext)).body.reason).toBe('deploy_key_parked_cap_reached');
    await quiet();
    expect(await kindsFor(admins.full)).toEqual(['key_parked_cap']);
  });

  it('a refusal by the key\'s sub-cap alerts when nothing alerted before', async () => {
    const { row, plaintext } = await seedKey({ maxParked: 1 });
    const pool = await getOrCreateUnassignedPoolOrg(partnerId);
    // Filled outside the route (no fill alert), as after a redeploy mid-day.
    const device = await seedParkedDevice(pool.orgId, pool.siteId);
    await getTestDb().insert(devicePoolAssignmentEvents).values({
      partnerId, deviceId: device.id, deviceAgentId: device.agentId, eventType: 'enrolled',
      toOrgId: pool.orgId, deployKeyId: row.id, deployKeyName: row.name, parkedAt: new Date(),
    });
    expect((await enroll(plaintext)).body.reason).toBe('deploy_key_parked_cap_reached');
    await waitForNotifications(admins.full, 1);
    expect(await kindsFor(admins.full)).toEqual(['key_parked_cap']);
  });

  it('the enrollment that fills the partner\'s holding area alerts', async () => {
    const { plaintext } = await seedKey();
    const pool = await getOrCreateUnassignedPoolOrg(partnerId);
    for (let i = 0; i < PARKED_DEVICES_PER_PARTNER_MAX - 2; i += 1) await seedParkedDevice(pool.orgId, pool.siteId);
    expect((await enroll(plaintext)).status).toBe(201);
    await quiet();
    expect(await kindsFor(admins.full)).toEqual([]);
    expect((await enroll(plaintext)).status).toBe(201);
    const rows = await waitForNotifications(admins.full, 1);
    expect(rows.map((n) => (n.metadata as { kind: string }).kind)).toEqual(['partner_parked_cap']);
    expect(rows[0]!.message).toContain(`${PARKED_DEVICES_PER_PARTNER_MAX} of ${PARKED_DEVICES_PER_PARTNER_MAX} devices`);
  });

  it('a refusal by the partner\'s full holding area alerts', async () => {
    const { plaintext } = await seedKey();
    const pool = await getOrCreateUnassignedPoolOrg(partnerId);
    for (let i = 0; i < PARKED_DEVICES_PER_PARTNER_MAX; i += 1) await seedParkedDevice(pool.orgId, pool.siteId);
    expect((await enroll(plaintext)).body.reason).toBe('parked_cap_reached');
    await waitForNotifications(admins.full, 1);
    expect(await kindsFor(admins.full)).toEqual(['partner_parked_cap']);
  });

  it('the per-key rate bucket', async () => {
    const { row, plaintext } = await seedKey();
    // A fresh key has a fresh bucket: the enrollment after the limit is refused.
    let refused: { status: number; body: Record<string, any> } | null = null;
    for (let i = 0; i <= DEPLOY_KEY_RATE.perKey.limit && !refused; i += 1) {
      const result = await enroll(plaintext);
      if (result.status === 429) refused = result;
    }
    expect(refused?.body.reason).toBe('deploy_key_rate_limited');
    await waitForNotifications(admins.full, 1);
    expect(await kindsFor(admins.full)).toEqual(['rate_exceeded']);
    // The ledger shows only the admitted enrollments.
    const ledger = await getTestDb().select().from(devicePoolAssignmentEvents)
      .where(and(eq(devicePoolAssignmentEvents.deployKeyId, row.id), eq(devicePoolAssignmentEvents.eventType, 'enrolled')));
    expect(ledger).toHaveLength(DEPLOY_KEY_RATE.perKey.limit);
  });
});
