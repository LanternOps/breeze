/** Real-PostgreSQL proof that established agent sockets follow credential generations. */
import './setup';

import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { devices, organizations, partners } from '../../db/schema';
import {
  isAgentDeviceStillAuthorized,
  publishAgentCredentialRevocation,
} from '../../routes/agentWs';
import { getRedis } from '../../services/redis';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

describe('agent websocket credential generation (real PostgreSQL)', () => {
  runDb('allows the admitted generation, then denies it after replacement and row removal', async () => {
    const role = await withSystemDbAccessContext(() => db.execute(sql`
      SELECT current_user AS who, rolsuper, rolbypassrls
      FROM pg_roles WHERE rolname = current_user
    `)) as unknown as Array<{ who: string; rolsuper: boolean; rolbypassrls: boolean }>;
    expect(role[0]).toMatchObject({ who: 'breeze_app', rolsuper: false, rolbypassrls: false });

    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const agentId = `ws-generation-${randomUUID()}`;
    const oldHash = digest('brz_old_generation');
    const replacementHash = digest('brz_replacement_generation');
    const [device] = await getTestDb().insert(devices).values({
      orgId: org.id,
      siteId: site.id,
      agentId,
      agentTokenHash: oldHash,
      hostname: `ws-generation-${randomUUID()}`,
      osType: 'linux',
      osVersion: 'test',
      architecture: 'amd64',
      agentVersion: '0.0.0-test',
      status: 'online',
    }).returning({ id: devices.id });
    expect(device).toBeDefined();

    expect(await isAgentDeviceStillAuthorized(agentId, oldHash)).toBe('authorized');

    await getTestDb().update(devices)
      .set({
        agentTokenHash: replacementHash,
        previousTokenHash: oldHash,
        previousTokenExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(devices.id, device!.id));

    // A previous generation remains valid only inside its explicit grace.
    expect(await isAgentDeviceStillAuthorized(agentId, oldHash)).toBe('authorized');
    await getTestDb().update(devices)
      .set({ previousTokenExpiresAt: new Date(Date.now() - 1) })
      .where(eq(devices.id, device!.id));
    expect(await isAgentDeviceStillAuthorized(agentId, oldHash)).toBe('denied');
    expect(await isAgentDeviceStillAuthorized(agentId, replacementHash)).toBe('authorized');

    // A staged generation follows the same expiry boundary.
    const pendingHash = digest('brz_pending_generation');
    await getTestDb().update(devices)
      .set({ pendingTokenHash: pendingHash, pendingTokenExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(devices.id, device!.id));
    expect(await isAgentDeviceStillAuthorized(agentId, pendingHash)).toBe('authorized');
    await getTestDb().update(devices)
      .set({ pendingTokenExpiresAt: new Date(Date.now() - 1) })
      .where(eq(devices.id, device!.id));
    expect(await isAgentDeviceStillAuthorized(agentId, pendingHash)).toBe('denied');

    await getTestDb().delete(devices).where(eq(devices.id, device!.id));
    expect(await isAgentDeviceStillAuthorized(agentId, replacementHash)).toBe('denied');
  });

  describe('tenant status', () => {
    async function connectedDeviceUnderActiveTenant() {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      const site = await createSite({ orgId: org.id });
      const agentId = `ws-tenant-${randomUUID()}`;
      const tokenHash = digest(`brz_tenant_${agentId}`);
      await getTestDb().insert(devices).values({
        orgId: org.id,
        siteId: site.id,
        agentId,
        agentTokenHash: tokenHash,
        hostname: agentId,
        osType: 'linux',
        osVersion: 'test',
        architecture: 'amd64',
        agentVersion: '0.0.0-test',
        status: 'online',
      });
      return { partnerId: partner.id, orgId: org.id, agentId, tokenHash };
    }

    runDb('reads the tenant as the application role', async () => {
      const role = await withSystemDbAccessContext(() => db.execute(sql`
        SELECT current_user AS who, rolsuper, rolbypassrls
        FROM pg_roles WHERE rolname = current_user
      `)) as unknown as Array<{ who: string; rolsuper: boolean; rolbypassrls: boolean }>;
      expect(role[0]).toMatchObject({ who: 'breeze_app', rolsuper: false, rolbypassrls: false });
    });

    const cases: Array<[string, (t: { partnerId: string; orgId: string }) => Promise<unknown>, 'authorized' | 'denied']> = [
      ['a pending partner', (t) => getTestDb().update(partners).set({ status: 'pending' }).where(eq(partners.id, t.partnerId)), 'denied'],
      ['a suspended partner', (t) => getTestDb().update(partners).set({ status: 'suspended' }).where(eq(partners.id, t.partnerId)), 'denied'],
      ['a suspended organization', (t) => getTestDb().update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, t.orgId)), 'denied'],
      ['a trial organization', (t) => getTestDb().update(organizations).set({ status: 'trial' }).where(eq(organizations.id, t.orgId)), 'authorized'],
      ['a soft-deleted organization', (t) => getTestDb().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, t.orgId)), 'denied'],
    ];

    for (const [label, change, expected] of cases) {
      runDb(`a connection under ${label} is ${expected}`, async () => {
        const tenant = await connectedDeviceUnderActiveTenant();
        expect(await isAgentDeviceStillAuthorized(tenant.agentId, tenant.tokenHash)).toBe('authorized');
        await change(tenant);
        expect(await isAgentDeviceStillAuthorized(tenant.agentId, tenant.tokenHash)).toBe(expected);
      });
    }
  });

  runDb('broadcasts a hash-targeted revocation through real Redis for peer instances', async () => {
    const redis = getRedis();
    if (!redis) throw new Error('Redis is required for this integration test');
    const subscriber = redis.duplicate({ connectionName: 'credential-revocation-integration-peer', commandTimeout: undefined });
    const received = new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('revocation broadcast timed out')), 2_000);
      subscriber.on('message', (channel, message) => {
        if (channel !== 'agent-credential:revoked') return;
        clearTimeout(timeout);
        resolve(message);
      });
    });

    try {
      await subscriber.subscribe('agent-credential:revoked');
      const tokenHash = digest('brz_cross_instance_revocation');
      await expect(publishAgentCredentialRevocation({
        agentId: 'agent-cross-instance',
        revokedTokenHashes: [tokenHash],
      })).resolves.toBe('published');
      expect(JSON.parse(await received)).toEqual({
        agentId: 'agent-cross-instance',
        revokedTokenHashes: [tokenHash],
      });
    } finally {
      await subscriber.quit();
    }
  });
});
