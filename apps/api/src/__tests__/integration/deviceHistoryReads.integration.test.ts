/**
 * The two histories of a device record as the routes answer them, in real
 * Postgres as breeze_app: GET /devices/:id/events by category, and
 * GET /devices/:id/ip-history with its filters and "load more". What a mocked
 * database cannot show: LIKE on the stored codes, the page boundary below a
 * millisecond, and that another organization's rows stay out.
 *
 * Run: pnpm test-stack up; cd apps/api && npx vitest run --config
 * vitest.integration.config.ts src/__tests__/integration/deviceHistoryReads.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { auditLogs, deviceIpHistory } from '../../db/schema';
import { eventsRoutes } from '../../routes/devices/events';
import { hardwareRoutes } from '../../routes/devices/hardware';
import { createDevice, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

type Env = Awaited<ReturnType<typeof setupTestEnvironment>>;
interface Tenant { env: Env; deviceId: string }

const app = new Hono().route('/devices', eventsRoutes).route('/devices', hardwareRoutes);
const call = (as: Tenant, path: string) => app.request(path, { headers: { Authorization: `Bearer ${as.env.token}` } });

async function tenant(): Promise<Tenant> {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
  return { env, deviceId: device.id };
}

let mine: Tenant;
let theirs: Tenant;
beforeEach(async () => {
  mine = await tenant();
  theirs = await tenant();
});

describe('GET /devices/:id/events by category', () => {
  const ROWS: Array<[action: string, category: string]> = [
    ['device.patch.install.queue', 'patch'],
    ['update_ring.update', 'patch'],
    ['agent.command.install_patches', 'patch'],
    ['device.software.uninstall.queue', 'software'],
    ['software.deployment.create', 'deployment'],
    ['device.maintenance.enable', 'maintenance'],
    ['maintenance_window.create', 'maintenance'],
    ['config_policy.assign', 'policy'],
    ['monitor.check.queue', 'monitoring'],
    ['device.update', 'device'],
    ['deviceXupdate', 'system'],
    ['user.update', 'system'],
  ];
  const audit = (owner: Tenant, action: string, details?: Record<string, unknown>) => ({
    orgId: owner.env.organization.id, actorType: 'user' as const, actorId: randomUUID(), action,
    resourceType: 'device', resourceId: owner.deviceId, result: 'success' as const, details,
  });
  const read = async (query: string) => {
    const res = await call(mine, `/devices/${mine.deviceId}/events?withTotal=true&${query.includes('limit=') ? '' : 'limit=100&'}${query}`);
    expect(res.status).toBe(200);
    return await res.json() as { data: Array<{ id: string; action: string; category: string }>; pagination: { total: number } };
  };

  beforeEach(async () => {
    await getTestDb().insert(auditLogs).values([mine, theirs].flatMap((owner) => ROWS.map(([action]) => audit(owner, action))));
  });

  it('finds under each category the rows that carry its name, and counts the same ones', async () => {
    const all = await read('');
    expect(all.data.map((row) => [row.action, row.category]).sort()).toEqual([...ROWS].sort());
    for (const category of new Set(ROWS.map(([, name]) => name))) {
      const expected = ROWS.filter(([, name]) => name === category).map(([action]) => action).sort();
      const found = await read(`category=${category}`);
      expect(found.data.map((row) => row.action).sort(), category).toEqual(expected);
      expect(new Set(found.data.map((row) => row.category))).toEqual(new Set([category]));
      expect(found.pagination.total).toBe(expected.length);
    }
  });

  it('takes the names that the page sends', async () => {
    expect((await read('category=config_policy')).data.map((row) => row.action)).toEqual(['config_policy.assign']);
    expect((await read('category=monitor')).data.map((row) => row.action)).toEqual(['monitor.check.queue']);
    expect((await call(mine, `/devices/${mine.deviceId}/events?category=nope`)).status).toBe(400);
  });

  it('a correcting entry stands under the category of the entry that it corrects, and under no other', async () => {
    const CORRECTING = 'audit.entry.corrected';
    await getTestDb().insert(auditLogs).values([
      audit(mine, CORRECTING, { correctsEntryId: randomUUID(), correctsAction: 'device.patch.install.queue', outcome: 'not_saved', part: 'request' }),
    ]);
    const under = async (category: string) => (await read(`category=${category}`)).data.some((row) => row.action === CORRECTING);
    expect(await under('patch')).toBe(true);
    expect(await under('device')).toBe(false);
    expect(await under('system')).toBe(false);
  });

  it.each([
    ['no id of an entry', { correctsAction: 'device.patch.install.queue' }, 'system'],
    ['an id that is no text', { correctsEntryId: 7, correctsAction: 'device.patch.install.queue' }, 'system'],
    ['an action that is no text', { correctsEntryId: randomUUID(), correctsAction: 7 }, 'system'],
    ['no details', undefined, 'system'],
    ['both', { correctsEntryId: randomUUID(), correctsAction: 'device.patch.install.queue' }, 'patch'],
  ])('a correcting entry with %s is found under the name that it carries', async (_case, details, name) => {
    const [entry] = await getTestDb().insert(auditLogs).values(audit(mine, 'audit.entry.corrected', details)).returning({ id: auditLogs.id });
    const all = await read('');
    expect(all.data.find((row) => row.id === entry!.id)?.category).toBe(name);
    for (const category of ['patch', 'device', 'system']) {
      expect((await read(`category=${category}`)).data.some((row) => row.id === entry!.id), category).toBe(category === name);
    }
    expect((await read('actions=device.patch.')).data.some((row) => row.id === entry!.id)).toBe(name === 'patch');
  });

  it('a code with upper case letters is found under the name that it carries', async () => {
    await getTestDb().insert(auditLogs).values([audit(mine, 'device.patch.InstallNow'), audit(mine, 'Device.Patch.install')]);
    const names = new Map((await read('')).data.map((row) => [row.action, row.category]));
    expect(names.get('device.patch.InstallNow')).toBe('patch');
    expect(names.get('Device.Patch.install')).toBe('system');
    for (const category of ['patch', 'device', 'system']) {
      const found = (await read(`category=${category}`)).data.map((row) => row.action);
      for (const action of ['device.patch.InstallNow', 'Device.Patch.install']) {
        expect(found.includes(action), `${action} under ${category}`).toBe(names.get(action) === category);
      }
    }
  });

  it('pages a category over rows of the device and rows that only name it, once each, also at the same time', async () => {
    const at = (second: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, second));
    const named = { deviceId: mine.deviceId };
    const ACTION = 'device.software.install.queue';
    const rows = Array.from({ length: 18 }, (_, n) => ({
      ...audit(mine, ACTION),
      // Three at each time: of the device, of something else that names it, and of the device that names it as well.
      timestamp: at(Math.floor(n / 3)),
      ...(n % 3 === 0 ? {} : { details: named }),
      ...(n % 3 === 1 ? { resourceType: 'software', resourceId: randomUUID() } : {}),
    }));
    await getTestDb().insert(auditLogs).values([
      ...rows,
      // Not of the category, in between.
      ...rows.slice(0, 6).map((row) => ({ ...row, action: 'device.update' })),
    ]);
    const expected = [...await getTestDb().execute(sql`
      SELECT id FROM audit_logs WHERE org_id = ${mine.env.organization.id}::uuid AND action LIKE 'device.software.%'
      ORDER BY timestamp DESC, id DESC
    `) as unknown as Array<{ id: string }>].map((row) => row.id);
    expect(expected).toHaveLength(19);

    const seen: string[] = [];
    for (let page = 1; page <= 5; page++) {
      const body = await read(`category=software&page=${page}&limit=4`);
      expect(body.pagination.total).toBe(19);
      expect(body.data.every((row) => row.category === 'software')).toBe(true);
      seen.push(...body.data.map((row) => row.id));
    }
    expect(seen).toEqual(expected);
  });

  describe('searched in another language', () => {
    const found = async (query: string) => (await read(query)).data.map((row) => row.action).sort();
    const WORDS = `search=${encodeURIComponent('Gerät aktualisiert')}`;

    it('finds the actions that the page names, also in a correction of one, and counts the same rows', async () => {
      expect(await found(WORDS)).toEqual([]);
      await getTestDb().insert(auditLogs).values([
        audit(mine, 'audit.entry.corrected', { correctsEntryId: randomUUID(), correctsAction: 'device.update', outcome: 'not_saved', part: 'request' }),
      ]);
      const answer = await read(`${WORDS}&searchActions=device.update,device.maintenance.enable`);
      expect(answer.data.map((row) => row.action).sort()).toEqual(['audit.entry.corrected', 'device.maintenance.enable', 'device.update']);
      expect(answer.pagination.total).toBe(3);
    });

    it('still finds by the text, and keeps to the other filters', async () => {
      expect(await found('search=update_ring&searchActions=device.update')).toEqual(['device.update', 'update_ring.update']);
      expect(await found(`${WORDS}&searchActions=device.update,device.maintenance.enable&category=maintenance`)).toEqual(['device.maintenance.enable']);
    });

    it('passes over a code that it does not know, and codes without a search', async () => {
      expect(await found(`${WORDS}&searchActions=deviceXupdate,user.update,%25,device.`)).toEqual([]);
      expect(await found('searchActions=device.update')).toHaveLength(ROWS.length);
    });

    it('takes the queued commands as a whole', async () => {
      await getTestDb().insert(auditLogs).values([
        audit(mine, 'agent.command.result.submit'),
        // A type that the search has no name for.
        audit(mine, 'agent.command.registry_get'),
      ]);
      expect(await found(`search=Warteschlange&searchActions=${encodeURIComponent('agent.command.*')}`)).toEqual(['agent.command.install_patches', 'agent.command.registry_get']);
    });

    it('refuses more than 100 codes', async () => {
      const codes = (count: number) => Array.from({ length: count }, () => 'device.update').join(',');
      expect(await found(`${WORDS}&searchActions=${codes(250)}`)).toEqual(['device.update']);
      expect((await call(mine, `/devices/${mine.deviceId}/events?${WORDS}&searchActions=${codes(251)}`)).status).toBe(400);
    });
  });

  it('another organization gets nothing of this device', async () => {
    expect((await call(theirs, `/devices/${mine.deviceId}/events?category=patch`)).status).toBe(404);
    expect((await call(theirs, `/devices/${mine.deviceId}/events?search=x&searchActions=device.update`)).status).toBe(404);
  });
});

describe('GET /devices/:id/ip-history', () => {
  interface Page { data: Array<{ ipAddress: string; deviceId: string }>; nextCursor: string | null; interfaces?: string[]; count: number }
  const read = async (query = ''): Promise<Page> => {
    const res = await call(mine, `/devices/${mine.deviceId}/ip-history${query}`);
    expect(res.status).toBe(200);
    return await res.json() as Page;
  };
  const addresses = async (query: string) => (await read(query)).data.map((row) => row.ipAddress).sort();
  const row = (owner: Tenant, ipAddress: string, over: Partial<typeof deviceIpHistory.$inferInsert> = {}) => ({
    orgId: owner.env.organization.id, deviceId: owner.deviceId, interfaceName: 'eth0', ipAddress, isActive: false,
    firstSeen: new Date('2026-11-01T00:00:00Z'), lastSeen: new Date('2026-11-10T00:00:00Z'), ...over,
  });

  it('each filter finds its rows, also together, and only those of this device', async () => {
    await getTestDb().insert(deviceIpHistory).values([
      row(mine, '192.0.2.1', { interfaceName: 'Wi-Fi', assignmentType: 'static', gateway: '198.51.100.1', dnsServers: ['203.0.113.53'] }),
      row(mine, '192.0.2.2', { isActive: true, firstSeen: new Date('2026-12-01T00:00:00Z'), lastSeen: new Date('2026-12-20T00:00:00Z') }),
      row(mine, '2001:db8::1', { ipType: 'ipv6', macAddress: '00:00:5E:00:53:AF' }),
      row(theirs, '192.0.2.99', { interfaceName: 'secret0', isActive: true }),
    ]);
    expect((await read()).interfaces?.sort()).toEqual(['Wi-Fi', 'eth0']);
    expect(await addresses('')).toEqual(['192.0.2.1', '192.0.2.2', '2001:db8::1']);
    expect(await addresses('?interface=Wi-Fi')).toEqual(['192.0.2.1']);
    expect(await addresses('?active_only=true')).toEqual(['192.0.2.2']);
    expect(await addresses('?assignment=static')).toEqual(['192.0.2.1']);
    expect(await addresses('?ip_type=ipv6')).toEqual(['2001:db8::1']);
    expect(await addresses('?search=00:5e:00:53')).toEqual(['2001:db8::1']);
    expect(await addresses('?search=203.0.113.53')).toEqual(['192.0.2.1']);
    expect(await addresses('?search=STATIC')).toEqual(['192.0.2.1']);
    expect(await addresses('?search=ipv6')).toEqual(['2001:db8::1']);
    expect(await addresses('?search=192%252')).toEqual([]);
    // Each word in some field, in any order.
    expect(await addresses('?search=ipv4%20static')).toEqual(['192.0.2.1']);
    expect(await addresses('?search=STATIC%20198.51%20%20wi-fi')).toEqual(['192.0.2.1']);
    expect(await addresses('?search=ipv6%20static')).toEqual([]);
    expect(await addresses('?search=ipv4%20st_tic')).toEqual([]);
    expect(await addresses('?to=2026-11-30T23:59:59.999Z')).toEqual(['192.0.2.1', '2001:db8::1']);
    expect(await addresses('?from=2026-12-20T00:00:00Z')).toEqual(['192.0.2.2']);
    expect(await addresses('?from=2026-11-05T00:00:00Z&to=2026-11-06T00:00:00Z&interface=eth0')).toEqual(['2001:db8::1']);
  });

  it('the names of the interfaces tell a device without any history, whatever the filter', async () => {
    expect((await read('?active_only=true')).interfaces).toEqual([]);
    await getTestDb().insert(deviceIpHistory).values([row(mine, '192.0.2.1'), row(theirs, '192.0.2.99', { isActive: true })]);
    const none = await read('?active_only=true');
    expect(none.data).toEqual([]);
    expect(none.interfaces).toEqual(['eth0']);
  });

  it('"load more" walks every row once in one order, also within a millisecond, while new ones arrive', async () => {
    const seed = (owner: Tenant) => getTestDb().execute(sql`
      INSERT INTO device_ip_history (org_id, device_id, interface_name, ip_address, is_active, first_seen, last_seen)
      SELECT ${owner.env.organization.id}::uuid, ${owner.deviceId}::uuid, 'eth0', '192.0.2.' || g, false,
             timestamp '2026-11-01' + (g / 4) * interval '1 second' + (g % 4 / 2) * interval '250 microseconds', timestamp '2026-11-02'
      FROM generate_series(1, 23) g`);
    await seed(mine);
    await seed(theirs);
    const expected = [...await getTestDb().execute(sql`
      SELECT ip_address FROM device_ip_history WHERE device_id = ${mine.deviceId}::uuid ORDER BY first_seen DESC, id DESC
    `) as unknown as Array<{ ip_address: string }>].map((r) => r.ip_address);
    expect(expected).toHaveLength(23);

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const body: Page = await read(`?limit=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...body.data.map((r) => r.ipAddress));
      expect(body.data.every((r) => r.deviceId === mine.deviceId)).toBe(true);
      cursor = body.nextCursor;
      if (!cursor) break;
      await getTestDb().insert(deviceIpHistory).values(row(mine, `198.51.100.${page}`, { firstSeen: new Date('2026-12-01T00:00:00Z') }));
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual(expected);
  });

  it('another organization gets nothing of this device', async () => {
    await getTestDb().insert(deviceIpHistory).values([row(mine, '192.0.2.1')]);
    const res = await call(theirs, `/devices/${mine.deviceId}/ip-history`);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('192.0.2.1');
  });
});
