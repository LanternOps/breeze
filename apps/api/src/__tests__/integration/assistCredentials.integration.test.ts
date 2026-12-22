import './setup';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { devices, helperPrincipalTokens, organizations } from '../../db/schema';
import { agentRoutes } from '../../routes/agents';
import { createOrganization, createPartner, createSite } from './db-utils';
import { seedAgentDevice } from './deviceReattachFixtures';
import { getTestDb } from './setup';

it('serializes simultaneous agent mints; delayed logoff leaves the replacement live, and disabling Assist revokes it', async () => {
  const db = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id, settings: { helper: { enabled: true } } });
  const site = await createSite({ orgId: org.id });
  const device = await seedAgentDevice({ orgId: org.id, siteId: site.id });
  await db.update(devices).set({ assistIdentityEnforcedAt: new Date(), assistPrincipalProtocolVersion: 1 })
    .where(eq(devices.id, device.id));

  const app = new Hono().route('/api/v1/agents', agentRoutes);
  const path = '/api/v1/agents/' + device.agentId + '/assist-credentials';
  const post = (suffix: string, body: unknown) => app.request(path + suffix, {
    method: 'POST', headers: { authorization: 'Bearer ' + device.agentToken, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const mint = () => post('', { principalKind: 'windows_sid', principalKey: 'win:S-1-5-21-1001' });
  const tokens = () => db.select().from(helperPrincipalTokens).where(eq(helperPrincipalTokens.deviceId, device.id));

  const responses = await Promise.all([mint(), mint()]);
  expect(responses.map(r => r.status)).toEqual([201, 201]);
  const issued = await tokens();
  expect(issued).toHaveLength(2);
  const first = issued.find(row => row.revokeReason === 'rotated');
  const replacement = issued.find(row => row.revokedAt === null);
  expect(first).toBeDefined();
  expect(replacement).toBeDefined();
  expect((await post('/revoke', { issuanceId: first!.id, reason: 'session_ended' })).status).toBe(204);
  expect((await tokens()).find(row => row.id === replacement!.id)?.revokedAt).toBeNull();

  await db.update(organizations).set({ settings: { helper: { enabled: false } } }).where(eq(organizations.id, org.id));
  const disabled = await mint();
  expect(disabled.status).toBe(403);
  expect(await disabled.json()).toMatchObject({ code: 'assist_identity_off' });
  expect((await tokens()).find(row => row.id === replacement!.id)?.revokeReason).toBe('assist_disabled');
});
