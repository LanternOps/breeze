/**
 * An edit of a discovery profile changes only what is in the PATCH body, on real Postgres through the real router
 * (#14916). The bodies are the ones the web form sends (`profilePatch` in `discoveryProfileEdit.ts`): a field that
 * was not edited is absent, and a stored secret that stays inside an edited login is sent as its mask.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { discoveryProfiles } from '../../db/schema';
import { discoveryRoutes } from '../../routes/discovery';
import { createAccessToken } from '../../services/jwt';
import { decryptSnmpCommunities, decryptSnmpCredentials } from '../../services/snmpSecrets';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const MASK = '********';
const COMMUNITIES = ['community-one', 'community-two', 'community-three'];
const LOGIN = {
  version: 'v3', username: 'poller', authProtocol: 'sha256', authPassphrase: 'auth-secret',
  privacyProtocol: 'aes', privacyPassphrase: 'privacy-secret', contextName: 'core',
};

let send: (method: string, path: string, body?: unknown) => Promise<Response>;
let siteId: string;

beforeEach(async () => {
  const app = new Hono().route('/discovery', discoveryRoutes);
  const env = await setupTestEnvironment();
  siteId = env.site.id;
  const token = await createAccessToken({
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id, partnerId: env.partner.id,
    scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  send = async (method, path, body) => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
});

async function createProfile(schedule: Record<string, unknown>): Promise<string> {
  const res = await send('POST', '/discovery/profiles', {
    siteId, name: 'Made by the API', subnets: ['10.0.0.0/24'], excludeIps: ['10.0.0.9'], methods: ['ping', 'snmp', 'mdns'],
    schedule, snmpCommunities: COMMUNITIES, snmpCredentials: LOGIN, identifyOS: true, timeout: 30, concurrency: 8,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** The stored row with its secrets in the clear, without what every save changes. */
async function stored(id: string) {
  const [row] = await getTestDb().select().from(discoveryProfiles).where(eq(discoveryProfiles.id, id));
  const { updatedAt: _updatedAt, snmpCommunities, snmpCredentials, ...rest } = row!;
  return { ...rest, snmpCommunities: decryptSnmpCommunities(snmpCommunities), snmpCredentials: decryptSnmpCredentials(snmpCredentials) };
}

describe('PATCH /discovery/profiles/:id with only what was edited', () => {
  it.each([
    ['manual', { type: 'manual' }],
    ['an interval', { type: 'interval', intervalMinutes: 45 }],
    ['a cron the form has no fields for', { type: 'cron', cron: '*/15 8-18 * * 1-5', timezone: 'Asia/Tokyo' }],
  ])('a new name keeps every other column, with a schedule that is %s', async (_name, schedule) => {
    const id = await createProfile(schedule);
    const before = await stored(id);
    expect(before.schedule).toEqual(schedule);
    expect(before.snmpCommunities).toEqual(COMMUNITIES);

    expect((await send('PATCH', `/discovery/profiles/${id}`, { name: 'Renamed' })).status).toBe(200);
    expect(await stored(id)).toEqual({ ...before, name: 'Renamed' });
  });

  it('the profile is read with one mask per community and no secret value', async () => {
    const id = await createProfile({ type: 'manual' });
    const res = await send('GET', `/discovery/profiles/${id}`);
    const text = await res.text();
    expect((JSON.parse(text) as { snmpCommunities: string[] }).snmpCommunities).toEqual([MASK, MASK, MASK]);
    for (const secret of [...COMMUNITIES, LOGIN.authPassphrase, LOGIN.privacyPassphrase]) expect(text).not.toContain(secret);
  });

  it('a new SNMP port keeps the passphrases, the communities and the fields the form does not know', async () => {
    const id = await createProfile({ type: 'manual' });
    const before = await stored(id);
    const res = await send('PATCH', `/discovery/profiles/${id}`, {
      snmpCredentials: { ...LOGIN, authPassphrase: MASK, privacyPassphrase: MASK, port: 1161 },
    });
    expect(res.status).toBe(200);
    expect(await stored(id)).toEqual({ ...before, snmpCredentials: { ...LOGIN, port: 1161 } });
  });

  it('new communities replace the stored ones and touch nothing else', async () => {
    const id = await createProfile({ type: 'manual' });
    const before = await stored(id);
    expect((await send('PATCH', `/discovery/profiles/${id}`, { snmpCommunities: ['new'] })).status).toBe(200);
    expect(await stored(id)).toEqual({ ...before, snmpCommunities: ['new'] });
  });

  it('two people: the second edit of the SNMP login is refused and changes nothing, until the profile is read again', async () => {
    const id = await createProfile({ type: 'manual' });
    const read = async () => ((await (await send('GET', `/discovery/profiles/${id}`)).json()) as { updatedAt: string }).updatedAt;
    const both = await read();
    expect((await send('PATCH', `/discovery/profiles/${id}`, { snmpCommunities: ['first'], updatedAt: both })).status).toBe(200);
    const before = await stored(id);

    const refused = await send('PATCH', `/discovery/profiles/${id}`, { name: 'Second', snmpCommunities: ['second'], updatedAt: both });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe('PROFILE_CHANGED');
    expect(await stored(id)).toEqual(before);

    expect((await send('PATCH', `/discovery/profiles/${id}`, { snmpCommunities: ['second'], updatedAt: await read() })).status).toBe(200);
    expect((await stored(id)).snmpCommunities).toEqual(['second']);
  });

  it('a stored schedule in an unknown time zone may be sent back as it is, and must name a known one when the profile is turned on', async () => {
    const id = await createProfile({ type: 'manual' });
    const schedule = { type: 'cron', cron: '0 2 * * *', timezone: 'Not/A_Zone' };
    await getTestDb().update(discoveryProfiles).set({ schedule, enabled: false }).where(eq(discoveryProfiles.id, id));

    expect((await send('PATCH', `/discovery/profiles/${id}`, { name: 'Renamed', schedule })).status).toBe(200);
    const before = await stored(id);
    expect(before).toMatchObject({ name: 'Renamed', schedule, enabled: false });

    for (const body of [{ enabled: true }, { schedule: { ...schedule, cron: '0 3 * * *' } }]) {
      const refused = await send('PATCH', `/discovery/profiles/${id}`, body);
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { issues: unknown[] }).issues).toEqual([expect.objectContaining({ path: ['schedule', 'timezone'] })]);
      expect(await stored(id)).toEqual(before);
    }

    expect((await send('PATCH', `/discovery/profiles/${id}`, { enabled: true, schedule: { ...schedule, timezone: 'UTC' } })).status).toBe(200);
  });
});
