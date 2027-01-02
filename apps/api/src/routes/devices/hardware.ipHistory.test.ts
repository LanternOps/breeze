import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// GET /devices/:id/ip-history: the filters, the order and "load more". What
// Postgres makes of them: deviceHistoryReads.integration.test.ts.

const m = vi.hoisted(() => ({ select: vi.fn(), selectDistinct: vi.fn(), deviceCheck: vi.fn(), builders: [] as any[] }));

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: m.select, selectDistinct: m.selectDistinct },
}));
vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', { scope: 'organization', orgId: 'org-1' });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
}));
vi.mock('./helpers', () => ({
  SITE_ACCESS_DENIED: Symbol.for('test-site-denied'),
  getDeviceWithOrgAndSiteCheck: m.deviceCheck,
}));

import { hardwareRoutes } from './hardware';
import { SITE_ACCESS_DENIED } from './helpers';

const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const entry = (n: number) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  ipAddress: `192.0.2.${n}`,
  position: `2026-12-01T00:00:00.${String(n).padStart(6, '0')}Z`,
});

function query(rows: unknown[]) {
  const promise = Promise.resolve(rows);
  const builder: any = { then: promise.then.bind(promise) };
  for (const step of ['from', 'where', 'orderBy', 'limit', 'offset']) builder[step] = vi.fn(() => builder);
  m.builders.push(builder);
  return builder;
}
const get = (search = '') => new Hono().route('/devices', hardwareRoutes).request(`/devices/${DEVICE_ID}/ip-history${search}`);
const sent = (condition: SQL) => new PgDialect().sqlToQuery(condition);

beforeEach(() => {
  vi.clearAllMocks();
  m.builders.length = 0;
  m.deviceCheck.mockResolvedValue({ id: DEVICE_ID, orgId: 'org-1' });
  m.select.mockImplementation(() => query([]));
  m.selectDistinct.mockImplementation(() => query([{ name: 'eth0' }, { name: 'wlan0' }]));
});

describe('GET /devices/:id/ip-history', () => {
  it('puts every filter into the query, so that it also finds what is not loaded yet', async () => {
    const res = await get('?interface=eth0&search=10.0_5&assignment=static&ip_type=ipv4&active_only=true'
      + '&from=2026-11-01T00:00:00.000Z&to=2026-11-30T23:59:59.999Z');
    expect(res.status).toBe(200);
    const { sql, params } = sent(m.builders[0].where.mock.calls[0][0]);
    expect(sql).toContain('"device_ip_history"."interface_name" = ');
    expect(sql).toContain('"device_ip_history"."assignment_type" = ');
    expect(sql).toContain('"device_ip_history"."ip_type" = ');
    expect(sql).toContain('"device_ip_history"."is_active" = ');
    expect(sql).toContain('"device_ip_history"."last_seen" >= ');
    expect(sql).toContain('"device_ip_history"."first_seen" <= ');
    for (const column of ['ip_address"', 'interface_name"', 'ip_type"', 'assignment_type"::text', 'mac_address"', 'gateway"', 'subnet_mask"', `dns_servers", ' ')`]) {
      expect(sql.toLowerCase()).toContain(`"device_ip_history"."${column} ilike $`);
    }
    expect(params).toEqual(expect.arrayContaining([DEVICE_ID, 'eth0', 'static', 'ipv4', true, '%10.0\\_5%']));
  });

  it('looks for each word of a search on its own, with its wildcards taken literally', async () => {
    await get(`?search=${encodeURIComponent('  ipv4   50%_a ipv4 ')}`);
    const { sql, params } = sent(m.builders[0].where.mock.calls[0][0]);
    expect(params.filter((param) => param === '%ipv4%')).toHaveLength(8);
    expect(params.filter((param) => param === '%50\\%\\_a%')).toHaveLength(8);
    expect(sql).toMatch(/ilike \$\d+\) and \(/i);
  });

  it('says when a device has more interfaces than the filter gets', async () => {
    const names = (count: number) => Array.from({ length: count }, (_, n) => ({ name: `veth${n}` }));
    m.selectDistinct.mockImplementation(() => query(names(201)));
    const cut = await (await get()).json() as any;
    expect(cut.interfaces).toHaveLength(200);
    expect(cut.interfacesTruncated).toBe(true);
    m.selectDistinct.mockImplementation(() => query(names(200)));
    const whole = await (await get()).json() as any;
    expect(whole.interfaces).toHaveLength(200);
    expect(whole.interfacesTruncated).toBe(false);
  });

  it('reads one row more than the page, newest first, and gives the place where the next page starts', async () => {
    m.select.mockImplementation(() => query([entry(3), entry(2), entry(1)]));
    const body = await (await get('?limit=2')).json() as any;
    expect(m.builders[0].limit).toHaveBeenCalledWith(3);
    expect(m.builders[0].orderBy.mock.calls[0].map((part: SQL) => sent(part).sql)).toEqual([
      '"device_ip_history"."first_seen" desc', '"device_ip_history"."id" desc',
    ]);
    expect(body).toMatchObject({ deviceId: DEVICE_ID, count: 2, interfaces: ['eth0', 'wlan0'] });
    expect(body.data.map((row: any) => row.ipAddress)).toEqual(['192.0.2.3', '192.0.2.2']);
    expect(body.data[0]).not.toHaveProperty('position');
    expect(body.nextCursor).toBe(`${entry(2).position}|${entry(2).id}`);
  });

  it('goes on behind that place, without reading the names of the interfaces again', async () => {
    const res = await get(`?cursor=${encodeURIComponent(`${entry(2).position}|${entry(2).id}`)}`);
    const body = await res.json() as any;
    expect(body.nextCursor).toBeNull();
    expect(body).not.toHaveProperty('interfaces');
    expect(m.selectDistinct).not.toHaveBeenCalled();
    const { sql, params } = sent(m.builders[0].where.mock.calls[0][0]);
    expect(sql).toMatch(/\("device_ip_history"\."first_seen", "device_ip_history"\."id"\) < \(\$\d+::timestamp, \$\d+::uuid\)/);
    expect(params).toEqual(expect.arrayContaining([entry(2).position, entry(2).id]));
  });

  it('still takes an offset and a limit out of range', async () => {
    await get('?limit=9999&offset=40');
    expect(m.builders[0].limit).toHaveBeenCalledWith(501);
    expect(m.builders[0].offset).toHaveBeenCalledWith(40);
    await get('?limit=nope&offset=-1');
    const second = m.builders.filter((b) => b.offset.mock.calls.length > 0)[1];
    expect(second.limit).toHaveBeenCalledWith(101);
    expect(second.offset).toHaveBeenCalledWith(0);
  });

  it.each(['cursor=nope', 'from=yesterday', 'to=', 'assignment=magic', 'ip_type=ipx', `search=${'x'.repeat(201)}`])(
    'answers 400 to %s and reads nothing', async (bad) => {
      expect((await get(`?${bad}`)).status).toBe(400);
      expect(m.select).not.toHaveBeenCalled();
    });

  it.each([[SITE_ACCESS_DENIED, 403], [null, 404]])('reads nothing of a device that is not the caller\'s (%#)', async (device, status) => {
    m.deviceCheck.mockResolvedValue(device);
    expect((await get()).status).toBe(status);
    expect(m.select).not.toHaveBeenCalled();
    expect(m.selectDistinct).not.toHaveBeenCalled();
  });
});
