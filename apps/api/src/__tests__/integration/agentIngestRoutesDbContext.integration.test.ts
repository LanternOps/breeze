/**
 * The patch, hardware, changes and peripheral-event routes through the real
 * agentAuthMiddleware, as breeze_app under forced RLS (#13958).
 *
 * agentAuthMiddleware opens no transaction for them; each route opens its own
 * org-scoped context. A missing or wrong context would write nothing (forced
 * RLS), so the stored rows are the evidence that the scope is right.
 */
import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import {
  deviceChangeLog,
  deviceHardware,
  devicePatches,
  devices,
  peripheralEvents,
  peripheralPolicies,
} from '../../db/schema';
import { agentRoutes } from '../../routes/agents';
import { changesRoutes } from '../../routes/agents/changes';
import { inventoryRoutes } from '../../routes/agents/inventory';
import { patchesRoutes } from '../../routes/agents/patches';
import { peripheralRoutes } from '../../routes/agents/peripherals';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

async function seedDevice() {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const agentId = `agent-13958-${randomUUID()}`;
  const token = `brz_${randomUUID()}`;
  const [row] = await getTestDb().insert(devices).values({
    orgId: env.organization.id,
    siteId: env.site.id,
    agentId,
    agentTokenHash: createHash('sha256').update(token).digest('hex'),
    hostname: 'ingest-box',
    osType: 'windows',
    osVersion: '11',
    architecture: 'amd64',
    agentVersion: '1.0.0',
    status: 'online',
  }).returning({ id: devices.id });
  return { id: row!.id, orgId: env.organization.id, siteId: env.site.id, partnerId: env.partner.id, agentId, token };
}

type Device = Awaited<ReturnType<typeof seedDevice>>;

/** Mounted at the production prefix: the middleware matches the absolute path. */
async function put(device: Device, action: string, body: unknown): Promise<Response> {
  const app = new Hono();
  app.route('/api/v1/agents', agentRoutes);
  return app.request(`/api/v1/agents/${device.agentId}/${action}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${device.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const owner = (device: Device) => ({ deviceId: device.id, orgId: device.orgId });
const key = (label: string) => `itest-13958-${label}-${randomUUID().slice(0, 8)}`;
const thirdParty = (externalId: string) => ({ name: externalId, source: 'third_party', externalId, packageId: externalId, version: '1.0.0' });
const event = (eventId: string, over: Record<string, unknown> = {}) => ({
  eventId, eventType: 'connected', peripheralType: 'storage', occurredAt: new Date().toISOString(), ...over,
});

async function seedPolicy(policyOwner: { orgId: string } | { partnerId: string }): Promise<string> {
  const [row] = await getTestDb().insert(peripheralPolicies)
    .values({ name: 'USB block', deviceClass: 'storage', action: 'block', targetType: 'organization', ...policyOwner })
    .returning({ id: peripheralPolicies.id });
  return row!.id;
}

/** The route behind an agent context that no longer matches the device row. */
async function putAs(
  agent: { deviceId: string; orgId: string; partnerId: string; agentId: string },
  action: string,
  body: unknown,
): Promise<Response> {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', { ...agent, siteId: randomUUID(), role: 'agent', isPreAssignment: false } as never);
    await next();
  });
  for (const routes of [patchesRoutes, changesRoutes, inventoryRoutes, peripheralRoutes]) app.route('/agents', routes);
  return app.request(`/agents/${agent.agentId}/${action}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Rows any of these routes stored for the device. */
async function storedRows(deviceId: string): Promise<number> {
  const testDb = getTestDb();
  const found = [
    await testDb.select({ id: devicePatches.deviceId }).from(devicePatches).where(eq(devicePatches.deviceId, deviceId)),
    await testDb.select({ id: deviceChangeLog.deviceId }).from(deviceChangeLog).where(eq(deviceChangeLog.deviceId, deviceId)),
    await testDb.select({ id: deviceHardware.deviceId }).from(deviceHardware).where(eq(deviceHardware.deviceId, deviceId)),
    await testDb.select({ id: peripheralEvents.deviceId }).from(peripheralEvents).where(eq(peripheralEvents.deviceId, deviceId)),
  ];
  return found.reduce((sum, rows) => sum + rows.length, 0);
}

const REPORTS: Array<[string, () => unknown]> = [
  ['patches/pending', () => ({ patches: [thirdParty(key('p'))] })],
  ['patches/installed', () => ({ installed: [thirdParty(key('i'))] })],
  ['patches', () => ({ patches: [thirdParty(key('c'))], installed: [] })],
  ['changes', () => ({ changes: [{ timestamp: new Date().toISOString(), changeType: 'software', changeAction: 'added', subject: 'x' }] })],
  ['hardware', () => ({ cpuModel: 'Test CPU' })],
  ['peripherals/events', () => ({ events: [event('evt-1')] })],
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('agent ingest routes in their own org contexts (real Postgres, #13958)', () => {
  it.each(['patches/pending', 'patches/installed', 'patches'])('%s stores the device\'s rows, with new and with known catalog entries', async (action) => {
    const device = await seedDevice();
    const [a, b] = [key('a'), key('b')];
    const body = (ids: string[]) => ({
      ...(action === 'patches/installed' ? {} : { patches: ids.map(thirdParty) }),
      ...(action === 'patches/pending' ? {} : { installed: action === 'patches' ? [] : ids.map(thirdParty) }),
    });

    // First report: both catalog rows are new, so it takes the allowance.
    const first = await put(device, action, body([a, b]));
    expect(first.status, await first.clone().text()).toBe(200);
    expect(await first.json()).toMatchObject({ success: true, deferred: 0 });
    // Second report: both rows exist.
    expect((await put(device, action, body([a, b]))).status).toBe(200);

    const rows = await getTestDb()
      .select({ deviceId: devicePatches.deviceId, orgId: devicePatches.orgId, status: devicePatches.status })
      .from(devicePatches).where(eq(devicePatches.deviceId, device.id));
    const status = action === 'patches/installed' ? 'installed' : 'pending';
    expect(rows).toEqual([{ ...owner(device), status }, { ...owner(device), status }]);
  });

  it('changes stores the device\'s rows', async () => {
    const device = await seedDevice();
    const res = await put(device, 'changes', {
      changes: [{ timestamp: new Date().toISOString(), changeType: 'software', changeAction: 'added', subject: 'openssl' }],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await getTestDb().select({ deviceId: deviceChangeLog.deviceId, orgId: deviceChangeLog.orgId })
      .from(deviceChangeLog).where(eq(deviceChangeLog.deviceId, device.id))).toEqual([owner(device)]);
  });

  it('hardware stores the device\'s row', async () => {
    const device = await seedDevice();
    const res = await put(device, 'hardware', { cpuModel: 'Test CPU', ramTotalMb: 8192 });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await getTestDb().select({ deviceId: deviceHardware.deviceId, orgId: deviceHardware.orgId, cpuModel: deviceHardware.cpuModel })
      .from(deviceHardware).where(eq(deviceHardware.deviceId, device.id))).toEqual([{ ...owner(device), cpuModel: 'Test CPU' }]);
  });

  it('peripherals/events accepts a policy of the device\'s org or its partner, and refuses any other', async () => {
    const device = await seedDevice();
    const other = await seedDevice();
    const stored = () => getTestDb()
      .select({ deviceId: peripheralEvents.deviceId, orgId: peripheralEvents.orgId, policyId: peripheralEvents.policyId })
      .from(peripheralEvents).where(eq(peripheralEvents.deviceId, device.id)).orderBy(peripheralEvents.sourceEventId);

    const foreign = [await seedPolicy({ orgId: other.orgId }), await seedPolicy({ partnerId: other.partnerId }), randomUUID()];
    for (const policyId of foreign) {
      const refused = await put(device, 'peripherals/events', { events: [event('evt-0', { policyId })] });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ invalidPolicyIds: [policyId] });
    }
    expect(await stored()).toEqual([]);

    const orgPolicy = await seedPolicy({ orgId: device.orgId });
    const partnerPolicy = await seedPolicy({ partnerId: device.partnerId });
    const res = await put(device, 'peripherals/events', {
      events: [event('evt-1', { policyId: orgPolicy }), event('evt-2', { policyId: partnerPolicy }), event('evt-3')],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await stored()).toEqual([
      { ...owner(device), policyId: orgPolicy },
      { ...owner(device), policyId: partnerPolicy },
      { ...owner(device), policyId: null },
    ]);
  });

  it.each(REPORTS)('%s answers 404 and stores nothing once the device has left the authenticated org', async (action, body) => {
    const device = await seedDevice();
    const former = await seedDevice();
    const res = await putAs(
      { deviceId: device.id, agentId: device.agentId, orgId: former.orgId, partnerId: former.partnerId }, action, body());
    expect(res.status).toBe(404);
    expect(await storedRows(device.id)).toBe(0);
  });

  // These two build their rows from the authenticated device id, so the row
  // that now carries the agent id must still be that device.
  it.each(REPORTS.filter(([action]) => action === 'changes' || action === 'peripherals/events'))(
    '%s answers 404 and stores nothing once the agent id belongs to another device row',
    async (action, body) => {
      const current = await seedDevice();
      const [former] = await getTestDb().insert(devices).values({
        orgId: current.orgId, siteId: current.siteId, agentId: `agent-13958-${randomUUID()}`, hostname: 'former',
        osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
      }).returning({ id: devices.id });
      const res = await putAs(
        { deviceId: former!.id, agentId: current.agentId, orgId: current.orgId, partnerId: current.partnerId }, action, body());
      expect(res.status).toBe(404);
      expect(await storedRows(current.id)).toBe(0);
      expect(await storedRows(former!.id)).toBe(0);
    },
  );

  it('a peripheral batch whose second chunk is rejected stores none of it', async () => {
    const device = await seedDevice();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // 201 events = two inserts. A lone UTF-16 surrogate is valid JSON text but
    // not valid jsonb, so the second insert fails after the first succeeded.
    const events = Array.from({ length: 201 }, (_, i) => event(`evt-${i}`, i === 200 ? { details: { path: 'bad\ud800' } } : {}));
    expect((await put(device, 'peripherals/events', { events })).status).toBe(500);
    expect(await getTestDb().select({ id: peripheralEvents.id }).from(peripheralEvents)
      .where(eq(peripheralEvents.deviceId, device.id))).toEqual([]);
  });
});
