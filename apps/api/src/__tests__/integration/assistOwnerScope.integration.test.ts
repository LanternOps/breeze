import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { withDbAccessContext } from '../../db';
import { aiSessions, devices, helperPrincipalTokens } from '../../db/schema';
import { helperRoutes } from '../../routes/helper';
import { hashPrincipalToken, lookupLivePrincipalToken, mintPrincipalToken, revokePrincipalTokens } from '../../services/helperPrincipalTokens';
import { createOrganization, createPartner, createSite } from './db-utils';
import { seedAgentDevice } from './deviceReattachFixtures';
import { getTestDb } from './setup';

const app = new Hono().route('/helper', helperRoutes);
const keyA = 'win:S-1-5-21-1001';
const keyB = 'win:S-1-5-21-1002';
function request(token: string, path = '/chat/sessions', method = 'GET', body?: unknown) {
  return app.request('/helper' + path, { method, headers: { authorization: 'Bearer ' + token,
    'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function fixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id, settings: { helper: { enabled: true } } });
  const site = await createSite({ orgId: org.id });
  const device = await seedAgentDevice({ orgId: org.id, siteId: site.id });
  const [row] = await getTestDb().select({ epoch: devices.ownershipEpoch }).from(devices).where(eq(devices.id, device.id));
  const ctx = { scope: 'organization' as const, orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [] };
  const mint = (key: string) => withDbAccessContext(ctx, () => mintPrincipalToken({
    agentId: device.agentId, orgId: org.id, deviceId: device.id, ownershipEpoch: row!.epoch,
    principalKind: 'windows_sid', principalKey: key, displayUsername: 'Same display name', winSessionId: null,
  }));
  const session = async (principalKey?: string) => {
    const [s] = await getTestDb().insert(aiSessions).values({ deviceId: device.id, orgId: org.id, userId: null,
      model: 'test', contextSnapshot: { source: 'helper', principalKey, helperUser: 'Alice' } }).returning({ id: aiSessions.id });
    return s!.id;
  };
  return { device, ctx, mint, session, partner };
}

it("owner B sees none of owner A's assistant data; a typed helperUser never changes what a principal sees", async () => {
  const { mint, session } = await fixture();
  const { token } = await mint(keyB);
  const other = await session(keyA);
  const own = await session(keyB);
  const legacy = await session();
  for (const query of ['', '?helperUser=Alice', '?helperUser=unknown']) {
    const list = await request(token, '/chat/sessions' + query);
    expect(list.status).toBe(200);
    const sessions = await list.json() as { id: string; helperUser: string | null }[];
    expect(sessions.map(s => s.helperUser)).toEqual(['Same display name']);
    const ids = sessions.map(s => s.id);
    expect(ids).toEqual([own]);
    expect(ids).not.toContain(legacy);
  }
  const path = '/chat/sessions/' + other;
  for (const [route, method, body] of [
    [path + '/messages', 'GET', undefined], [path + '/messages', 'POST', { content: 'hello' }],
    [path + '/tool-results', 'POST', { toolUseId: 'tool', output: 'x' }], [path, 'DELETE', undefined],
    [path + '/flag', 'POST', {}], ['/screenshots', 'POST', { imageBase64: 'eA==', width: 1, height: 1, sessionId: other }],
  ] as const) {
    const response = await request(token, route, method, body);
    expect([method, route, response.status, await response.json()]).toEqual([method, route, 404, { error: 'Session not found' }]);
  }
});

it('an enforced device refuses the device credential before minting; an unenforced device keeps its sessions', async () => {
  const { device, session } = await fixture();
  const old = await session();
  await session(keyA);
  const list = await request(device.helperToken);
  expect(list.status).toBe(200);
  expect(await list.json()).toEqual([expect.objectContaining({ id: old, helperUser: 'Alice' })]);
  await getTestDb().update(devices).set({ assistIdentityEnforcedAt: new Date() }).where(eq(devices.id, device.id));
  const response = await request(device.helperToken);
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: 'principal_required' });
});

it.each(['re-enrolment', 'reattachment', 'ownership change', 'revoke'])('refuses a credential minted before %s', async change => {
  const { device, mint, ctx, partner } = await fixture();
  const { id, token } = await mint(keyA);
  expect((await request(token)).status).toBe(200);
  if (change === 'revoke') await withDbAccessContext(ctx, () => revokePrincipalTokens(device.id, { issuanceId: id, reason: 'session_ended' }));
  else if (change === 'ownership change') {
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    await getTestDb().update(devices).set({ orgId: org.id, siteId: site.id }).where(eq(devices.id, device.id));
  }
  else await getTestDb().update(devices).set({ agentId: randomUUID(),
    ...(change === 'reattachment' ? { lastReattachedAt: new Date() } : {}) }).where(eq(devices.id, device.id));
  expect((await request(token, '/chat/sessions/' + randomUUID() + '/tool-results', 'POST', {toolUseId: 'x'})).status).toBe(401);
});

it('refuses a retained issuance after only the same-org ownership epoch advances', async () => {
  const { device, ctx, mint } = await fixture();
  const issued = await mint(keyA);
  expect((await request(issued.token)).status).toBe(200);
  // Normal ownership moves also change org and clear issuances. Isolate the epoch
  // comparison in this fixture using the test admin's transaction-local setting.
  await getTestDb().transaction(async tx => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.update(devices).set({ ownershipEpoch: sql`${devices.ownershipEpoch} + 1` }).where(eq(devices.id, device.id));
  });
  expect(await getTestDb().select({ id: helperPrincipalTokens.id }).from(helperPrincipalTokens)
    .where(eq(helperPrincipalTokens.id, issued.id))).toEqual([{ id: issued.id }]);
  expect((await request(issued.token)).status).toBe(401);
  expect(await withDbAccessContext(ctx, () => lookupLivePrincipalToken(hashPrincipalToken(issued.token)))).toBeNull();
});
