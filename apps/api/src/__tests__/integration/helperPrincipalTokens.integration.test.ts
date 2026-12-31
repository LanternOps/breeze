/**
 * Real-PostgreSQL contract for `helper_principal_tokens` (#13240 W04, Task 16):
 * per-person Breeze Assist credentials. RLS shape 1 (direct org_id), a
 * composite (device_id, org_id) FK to devices, one live credential per device
 * and owner, deleted on a device org move and with the device, and live only
 * while bound to the device's current install, ownership and org.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies } from '../../db/schema';
import { coreRoutes } from '../../routes/devices/core';
import { helperRoutes } from '../../routes/helper';
import { createAccessToken } from '../../services/jwt';
import { executeOrgMerge } from '../../services/orgMerge';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import {
  hashPrincipalToken,
  lookupLivePrincipalToken,
  mintPrincipalToken,
  revokePrincipalTokens,
} from '../../services/helperPrincipalTokens';
import { createDevice, createOrganization, createPartner, createSite, createUser, setupTestEnvironment } from './db-utils';
import { seedAgentDevice } from './deviceReattachFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const admin = <T extends Record<string, unknown>>(query: SQL) =>
  getTestDb().execute(query) as unknown as Promise<T[]>;

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

function sqlstate(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let i = 0; cur && typeof cur === 'object' && i < 5; i++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

async function refusal(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (err) {
    return err;
  }
  throw new Error('expected the statement to be refused, but it succeeded');
}

async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const deviceA = (await createDevice({ orgId: orgA.id, siteId: siteA.id })).id;
  const deviceB = (await createDevice({ orgId: orgB.id, siteId: siteB.id })).id;
  const user = await createUser({ partnerId: partner.id, orgId: orgA.id });
  return { partnerId: partner.id, orgA: orgA.id, orgB: orgB.id, siteA: siteA.id, siteB: siteB.id, deviceA, deviceB, userId: user.id };
}

async function deviceBinding(deviceId: string) {
  const [row] = await admin<{ agent_id: string; ownership_epoch: number; org_id: string }>(
    sql`SELECT agent_id, ownership_epoch, org_id::text FROM devices WHERE id = ${deviceId}::uuid`,
  );
  return row!;
}

/** Mint through the service, in the device's own org context (the agent route's context). */
async function mint(deviceId: string, principalKey = 'win:S-1-5-21-1-2-3-1001') {
  const d = await deviceBinding(deviceId);
  return withDbAccessContext(orgContext(d.org_id), () => mintPrincipalToken({
    deviceId,
    orgId: d.org_id,
    agentId: d.agent_id,
    ownershipEpoch: d.ownership_epoch,
    principalKey,
    principalKind: principalKey.startsWith('mac:') ? 'macos_guid' : principalKey.startsWith('lin:') ? 'linux_uid' : 'windows_sid',
    displayUsername: 'alice',
    winSessionId: 1,
  }));
}

const lookup = (token: string) => withSystemDbAccessContext(() => lookupLivePrincipalToken(hashPrincipalToken(token)));

const tokensOf = (deviceId: string) => admin<{ id: string; org_id: string; revoked_at: string | null; revoke_reason: string | null }>(
  sql`SELECT id::text, org_id::text, revoked_at::text, revoke_reason FROM helper_principal_tokens WHERE device_id = ${deviceId}::uuid ORDER BY issued_at`,
);

describe('helper_principal_tokens contract', () => {
  runDb('runs as a non-bypass app role (so the RLS assertions below are not vacuous)', async () => {
    const [role] = await withSystemDbAccessContext(() => db.execute(sql`
      SELECT current_user AS who, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
    `)) as unknown as Array<{ who: string; rolsuper: boolean; rolbypassrls: boolean }>;
    expect(role).toMatchObject({ who: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  runDb('an administrator reset ends personal helper access only for the reset device', async () => {
    const { organization, site, user, partner, role } = await setupTestEnvironment({
      scope: 'organization', organizationOptions: { settings: { helper: { enabled: true } } },
    });
    const place = { orgId: organization.id, siteId: site.id };
    const target = await seedAgentDevice(place);
    const sibling = await seedAgentDevice(place);
    const first = await mint(target.id);
    const second = await mint(target.id, 'win:S-1-5-21-1-2-3-1002');
    const other = await mint(sibling.id);
    const app = new Hono().route('/devices', coreRoutes).route('/helper', helperRoutes);
    const sessions = (token: string) => app.request('/helper/chat/sessions', {
      headers: { Authorization: `Bearer ${token}` },
    });
    for (const credential of [first, second, other]) {
      expect((await sessions(credential.token)).status).toBe(200);
    }

    const adminToken = await createAccessToken({
      sub: user.id, email: user.email, roleId: role.id, orgId: organization.id,
      partnerId: partner.id, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    const reset = await app.request(`/devices/${target.id}/agent-token/rotate`, {
      method: 'POST', headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(reset.status).toBe(200);
    expect((await sessions(first.token)).status).toBe(401);
    expect((await sessions(second.token)).status).toBe(401);
    expect((await sessions(other.token)).status).toBe(200);
    expect((await tokensOf(target.id)).map(row => row.revoke_reason)).toEqual(['rotated', 'rotated']);
  });

  runDb('prunes issuances ended over 31 days ago while retaining live and recently ended rows', async () => {
    // 31 days, not 7: the technician start lists accounts that used Breeze
    // Assist in the last 30 days (#13964), so an ended row must outlive that window.
    const { deviceA, deviceB } = await seed();
    const oldRevoked = await mint(deviceA);
    const live = await mint(deviceA);
    const endedEightDaysAgo = await mint(deviceA, 'win:S-1-5-21-1-2-3-1010');
    const recent = await mint(deviceB);
    const expired = await mint(deviceB);
    await admin(sql`UPDATE helper_principal_tokens SET issued_at = now() - interval '33 days',
      revoked_at = now() - interval '32 days' WHERE id = ${oldRevoked.id}::uuid`);
    await admin(sql`UPDATE helper_principal_tokens SET issued_at = now() - interval '33 days',
      expires_at = now() - interval '32 days' WHERE id IN (${expired.id}::uuid, ${recent.id}::uuid)`);
    await admin(sql`UPDATE helper_principal_tokens SET issued_at = now() - interval '9 days',
      expires_at = now() - interval '8 days' WHERE id = ${endedEightDaysAgo.id}::uuid`);
    const { runHelperPrincipalTokenRetention } = await import('../../jobs/helperPrincipalTokenRetention');
    await runHelperPrincipalTokenRetention();
    expect((await tokensOf(deviceA)).map(row => row.id).sort()).toEqual([live.id, endedEightDaysAgo.id].sort());
    expect((await tokensOf(deviceB)).map(row => row.id)).toEqual([recent.id]);
  });

  runDb('RLS is enabled and forced', async () => {
    const [row] = await admin<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(sql`
      SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'helper_principal_tokens'
    `);
    expect(row).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  runDb('stores only the sha256 of the credential', async () => {
    const { deviceA } = await seed();
    const minted = await mint(deviceA);
    const [row] = await admin<{ token_hash: string }>(sql`SELECT token_hash FROM helper_principal_tokens WHERE id = ${minted.id}::uuid`);
    expect(row!.token_hash).toBe(hashPrincipalToken(minted.token));
    expect(row!.token_hash).not.toContain(minted.token);
  });

  runDb('one live token per device and owner (unique index)', async () => {
    const { orgA, deviceA } = await seed();
    const d = await deviceBinding(deviceA);
    const insert = (hash: string) => withDbAccessContext(orgContext(orgA), () => db.execute(sql`
      INSERT INTO helper_principal_tokens
        (org_id, device_id, agent_id, ownership_epoch, principal_key, principal_kind, token_hash, expires_at)
      VALUES (${orgA}::uuid, ${deviceA}::uuid, ${d.agent_id}, ${d.ownership_epoch}, 'win:S-1-5-21-9', 'windows_sid',
              ${hash}, now() + interval '1 hour')`));
    await insert('a'.repeat(64));
    expect(sqlstate(await refusal(() => insert('b'.repeat(64))))).toBe('23505');
    // Another owner on the same device is fine.
    await mint(deviceA, 'win:S-1-5-21-1-2-3-1010');
  });

  runDb('mint revokes the earlier live token for the same key; revoke by issuance id leaves the replacement live', async () => {
    const { orgA, deviceA } = await seed();
    const first = await mint(deviceA);
    const second = await mint(deviceA);
    expect(await lookup(first.token)).toBeNull();
    expect((await lookup(second.token))?.id).toBe(second.id);

    // A late logoff for the FIRST credential must not end the second.
    const n = await withDbAccessContext(orgContext(orgA), () => revokePrincipalTokens(deviceA, { issuanceId: first.id, reason: 'session_ended' }));
    expect(n).toBe(0);
    expect((await lookup(second.token))?.id).toBe(second.id);

    expect(await withDbAccessContext(orgContext(orgA), () => revokePrincipalTokens(deviceA, { issuanceId: second.id, reason: 'session_ended' }))).toBe(1);
    expect(await lookup(second.token)).toBeNull();
    expect((await tokensOf(deviceA)).map((r) => r.revoke_reason)).toEqual(['rotated', 'session_ended']);
  });

  runDb("RLS hides another org's tokens", async () => {
    const { orgA, orgB, deviceA, deviceB } = await seed();
    await mint(deviceA);
    await mint(deviceB);
    const seen = (orgId: string) => withDbAccessContext(orgContext(orgId), () =>
      db.execute(sql`SELECT device_id::text FROM helper_principal_tokens WHERE device_id IN (${deviceA}::uuid, ${deviceB}::uuid)`)) as unknown as Promise<Array<{ device_id: string }>>;
    expect((await seen(orgA)).map((r) => r.device_id)).toEqual([deviceA]);
    expect((await seen(orgB)).map((r) => r.device_id)).toEqual([deviceB]);

    // Org A can neither revoke nor forge rows of org B.
    const revokedByA = await withDbAccessContext(orgContext(orgA), () => revokePrincipalTokens(deviceB, { reason: 'session_ended' }));
    expect(revokedByA).toBe(0);
    const d = await deviceBinding(deviceB);
    const forged = await refusal(() => withDbAccessContext(orgContext(orgA), () => db.execute(sql`
      INSERT INTO helper_principal_tokens
        (org_id, device_id, agent_id, ownership_epoch, principal_key, principal_kind, token_hash, expires_at)
      VALUES (${orgB}::uuid, ${deviceB}::uuid, ${d.agent_id}, ${d.ownership_epoch}, 'win:S-1-5-21-1-2-3-1014', 'windows_sid',
              ${'c'.repeat(64)}, now() + interval '1 hour')`)));
    expect(sqlstate(forged)).toBe('42501');
  });

  runDb('a key that does not match its kind is refused by the database', async () => {
    const { orgA, deviceA } = await seed();
    const d = await deviceBinding(deviceA);
    const err = await refusal(() => withDbAccessContext(orgContext(orgA), () => db.execute(sql`
      INSERT INTO helper_principal_tokens
        (org_id, device_id, agent_id, ownership_epoch, principal_key, principal_kind, token_hash, expires_at)
      VALUES (${orgA}::uuid, ${deviceA}::uuid, ${d.agent_id}, ${d.ownership_epoch}, 'mac:ABC', 'windows_sid',
              ${'d'.repeat(64)}, now() + interval '1 hour')`)));
    expect(sqlstate(err)).toBe('23514');
  });

  runDb('lookup returns null after expiry, revoke or a new agent id', async () => {
    const { orgA, deviceA } = await seed();
    const expiring = await mint(deviceA, 'win:S-1-5-21-1-2-3-1011');
    expect((await lookup(expiring.token))?.principalKey).toBe('win:S-1-5-21-1-2-3-1011');
    await admin(sql`UPDATE helper_principal_tokens SET issued_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE id = ${expiring.id}::uuid`);
    expect(await lookup(expiring.token)).toBeNull();

    const revoked = await mint(deviceA, 'win:S-1-5-21-1-2-3-1012');
    await withDbAccessContext(orgContext(orgA), () => revokePrincipalTokens(deviceA, { principalKey: 'win:S-1-5-21-1-2-3-1012', reason: 'session_ended' }));
    expect(await lookup(revoked.token)).toBeNull();

    const reenrolled = await mint(deviceA, 'win:S-1-5-21-1-2-3-1013');
    expect(await lookup(reenrolled.token)).not.toBeNull();
    await admin(sql`UPDATE devices SET agent_id = ${`agent-new-${deviceA.slice(0, 8)}`} WHERE id = ${deviceA}::uuid`);
    expect(await lookup(reenrolled.token)).toBeNull();
  });

  runDb('an org merge repoints the tokens, and the new ownership epoch leaves them dead', async () => {
    const { partnerId, orgA, orgB, deviceA, userId } = await seed();
    const minted = await mint(deviceA);
    const before = await deviceBinding(deviceA);
    await executeOrgMerge({ loserOrgId: orgA, survivorOrgId: orgB, partnerId, performedBy: userId, performedByEmail: 'merge@principal.test' });
    const after = await deviceBinding(deviceA);
    expect(after.org_id).toBe(orgB);
    expect(after.ownership_epoch).toBeGreaterThan(before.ownership_epoch);
    expect((await tokensOf(deviceA)).map((r) => r.org_id)).toEqual([orgB]);
    expect(await lookup(minted.token)).toBeNull();
  }, 120_000);

  runDb('device org move deletes the tokens (the app mover)', async () => {
    const { orgA, orgB, siteB, deviceA, deviceB, userId } = await seed();
    await mint(deviceA);
    await mint(deviceB);
    await withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
      deviceId: deviceA, sourceOrgId: orgA, targetOrgId: orgB, targetSiteId: siteB,
      targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
      actor: { userId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
    })));
    expect(await tokensOf(deviceA)).toEqual([]);
    expect(await tokensOf(deviceB)).toHaveLength(1);
  });

  runDb('device org move deletes the tokens (a raw UPDATE, constraints immediate)', async () => {
    const { orgB, siteB, deviceA } = await seed();
    await mint(deviceA);
    await withSystemDbAccessContext(() => db.execute(sql`UPDATE devices SET org_id = ${orgB}::uuid, site_id = ${siteB}::uuid WHERE id = ${deviceA}::uuid`));
    expect(await tokensOf(deviceA)).toEqual([]);
  });

  runDb('device delete removes the tokens', async () => {
    const { deviceA, deviceB } = await seed();
    await mint(deviceA);
    await mint(deviceB);
    await admin(sql`DELETE FROM devices WHERE id = ${deviceA}::uuid`);
    expect(await tokensOf(deviceA)).toEqual([]);
    expect(await tokensOf(deviceB)).toHaveLength(1);
  });
});

describe('mounted Assist request routes', () => {
  const app = new Hono().route('/api/v1/helper', helperRoutes);
  beforeEach(() => {
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
  });
  afterEach(() => vi.unstubAllEnvs());

  async function fixture() {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id, settings: { helper: { enabled: true } } });
    const site = await createSite({ orgId: org.id });
    const device = await seedAgentDevice({ orgId: org.id, siteId: site.id });
    const alice = await mint(device.id);
    return { org, partner, device, alice };
  }

  function request(token: string, path: string, body?: Record<string, unknown>) {
    return app.request('/api/v1/helper' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
  }

  async function configState(token: string) {
    const result = await request(token, '/config');
    expect(result.status).toBe(200);
    return (await result.json() as { requests: { state: string } }).requests.state;
  }

  runDb('config advertises requests for a credential owner under rollout, support policy and the partner module', async () => {
    const { org, partner, device, alice } = await fixture();
    expect(await configState(device.helperToken)).toBe('off');
    expect(await configState(alice.token)).toBe('on');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'off');
    expect(await configState(alice.token)).toBe('off');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');

    await admin(sql`UPDATE partners SET service_management_mode = 'off' WHERE id = ${partner.id}::uuid`);
    expect(await configState(alice.token)).toBe('off');
    const disabled = await request(alice.token, '/requests', { entryPoint: 'form', text: 'Hello', clientNonce: randomUUID() });
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toEqual({ code: 'service_management_off' });
    await admin(sql`UPDATE partners SET service_management_mode = 'native' WHERE id = ${partner.id}::uuid`);

    const db = getTestDb();
    const [policy] = await db.insert(configurationPolicies).values({ orgId: org.id, name: 'Assist policy' })
      .returning({ id: configurationPolicies.id });
    await db.insert(configPolicyFeatureLinks).values({
      configPolicyId: policy!.id, featureType: 'helper', inlineSettings: { enabled: true, showRequestSupport: false },
    });
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'organization', targetId: org.id });
    expect(await configState(alice.token)).toBe('off');
  });

  // Assist sends the device credential on /config. Requests are offered there
  // once the device signs people in per person (enforced, protocol 1 or later)
  // and every feature gate holds; the personal routes still refuse it.
  runDb('config offers requests on the device credential for a device that signs people in per person', async () => {
    const { partner, device } = await fixture();
    const signIn = (enforced: boolean, protocol: number) => admin(sql`
      UPDATE devices
         SET assist_identity_enforced_at = ${enforced ? sql`now()` : sql`NULL`},
             assist_principal_protocol_version = ${protocol}
       WHERE id = ${device.id}::uuid`);

    await signIn(false, 0);
    expect(await configState(device.helperToken)).toBe('off');
    await signIn(true, 1);
    expect(await configState(device.helperToken)).toBe('on');
    // Re-enrollment keeps the stamp and resets the protocol to 0.
    await signIn(true, 0);
    expect(await configState(device.helperToken)).toBe('off');
    await signIn(false, 1);
    expect(await configState(device.helperToken)).toBe('off');
    await signIn(true, 1);

    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'off');
    expect(await configState(device.helperToken)).toBe('off');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');

    await admin(sql`UPDATE partners SET service_management_mode = 'off' WHERE id = ${partner.id}::uuid`);
    expect(await configState(device.helperToken)).toBe('off');
    await admin(sql`UPDATE partners SET service_management_mode = 'native' WHERE id = ${partner.id}::uuid`);
    expect(await configState(device.helperToken)).toBe('on');

    // The same device credential is still refused on the personal routes.
    const create = await request(device.helperToken, '/requests', { entryPoint: 'form', text: 'Hello', clientNonce: randomUUID() });
    expect(create.status).toBe(403);
    expect(await create.json()).toEqual({ code: 'requests_unavailable' });
    const list = await request(device.helperToken, '/requests');
    expect(list.status).toBe(403);
    expect(await list.json()).toEqual({ code: 'requests_unavailable' });
    const chat = await request(device.helperToken, '/chat/sessions');
    expect(chat.status).toBe(401);
    expect(await chat.json()).toEqual({ code: 'principal_required' });
  });

  runDb('the mounted API binds create, list, thread, reply and read to the presented credential', async () => {
    const { device, alice } = await fixture();
    const bob = await mint(device.id, 'win:S-1-5-21-1-2-3-1002');
    const body = {
      entryPoint: 'form', text: 'Cannot print', clientNonce: randomUUID(), ownerKey: 'win:S-1-5-21-1-2-3-1002',
      principalKey: 'win:S-1-5-21-1-2-3-1002', deviceId: randomUUID(), agentId: randomUUID(), orgId: randomUUID(),
    };
    const devicePost = await request(device.helperToken, '/requests', body);
    expect(devicePost.status).toBe(403);
    expect(await devicePost.json()).toEqual({ code: 'requests_unavailable' });

    const created = await request(alice.token, '/requests', body);
    expect(created.status).toBe(201);
    const summary = await created.json() as { id: string };
    const ownList = await request(alice.token, '/requests');
    expect(await ownList.json()).toEqual({ requests: [summary] });
    const query = new URLSearchParams({ ownerKey: 'win:S-1-5-21-1-2-3-1001', deviceId: device.id });
    expect(await (await request(bob.token, '/requests?' + query)).json()).toEqual({ requests: [] });
    expect((await request(alice.token, '/requests/' + summary.id)).status).toBe(200);

    for (const [suffix, payload] of [
      ['', undefined], ['/replies', { body: 'A reply', clientNonce: randomUUID() }], ['/read', { throughSeq: '0' }],
    ] as const) {
      const foreign = await request(bob.token, '/requests/' + summary.id + suffix, payload);
      const missing = await request(bob.token, '/requests/' + randomUUID() + suffix, payload);
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(await foreign.json()).toEqual(await missing.json());
    }
  });
});
