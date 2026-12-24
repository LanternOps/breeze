/**
 * A device in maintenance on the Devices list, against real Postgres as
 * `breeze_app`: a technician's lease (`devices.maintenance_until`) makes the
 * list show, filter, sort, count, export and target the device as in
 * maintenance although each heartbeat writes `online`; when the lease ends the
 * next read shows the real state. The Critical filter finds the rows whose
 * Attention column shows a critical alert. Stored rules keep the shared
 * engine's reading, so no dynamic group changes its members.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { alerts, devices } from '../../db/schema';
import { compileDeviceListFilter } from '../../services/deviceListQuery/filter';
import { listFilterFields } from '../../services/deviceListQuery/listFields';
import { queryDeviceStats, queryFleetDeviceStats } from '../../services/deviceStats';
import { evaluateFilter, withFilterStatementTimeout } from '../../services/filterEngine';
import { resolveOrgSummary } from '../../services/orgSummary';
import { getTestDb } from './setup';
import { idsOf, insertDevices, listQuery, orgCaller, partnerCaller, seedTwoPartners, type Caller } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const HOUR = 3_600_000;

async function seed() {
  const f = await seedTwoPartners();
  const at = { orgId: f.p1.orgA, siteId: f.p1.siteA1 };
  const lease = (until: number) => ({ maintenanceStartedAt: new Date(until - 2 * HOUR), maintenanceUntil: new Date(until), maintenanceReason: 'fixture' });
  const running = lease(Date.now() + HOUR);
  const ended = lease(Date.now() - HOUR);
  const [leased, leasedOffline, expired, plain, off, set, quarantined, removed] = await insertDevices([
    { ...at, hostname: 'leased', status: 'online', ...running },
    { ...at, hostname: 'leased-offline', status: 'offline', ...running },
    { ...at, hostname: 'expired', status: 'online', ...ended },
    { ...at, hostname: 'plain', status: 'online' },
    { ...at, hostname: 'off', status: 'offline' },
    { ...at, hostname: 'set', status: 'maintenance' },
    { ...at, hostname: 'quarantined', status: 'quarantined', ...running },
    { ...at, hostname: 'removed', status: 'decommissioned', ...running },
  ]) as [string, string, string, string, string, string, string, string];
  return { f, ids: { leased, leasedOffline, expired, plain, off, set, quarantined, removed }, caller: await partnerCaller(f.p1.id) };
}

const status = (operator: string, value: unknown) => ({ operator: 'AND', conditions: [{ field: 'status', operator, value }] });

async function matching(caller: Caller, filter: unknown, extra: Record<string, unknown> = {}): Promise<Set<string>> {
  return new Set((await idsOf(await caller.post(listQuery({ filter, ...extra })))).ids);
}

describe('a device in maintenance on the Devices list', () => {
  runDb('carries the lease on its row, for one class and for all classes', async () => {
    const { ids, caller } = await seed();
    for (const cls of ['agent', 'all']) {
      const res = await caller.post(listQuery({ class: cls }));
      expect(res.status).toBe(200);
      const { data } = await res.json() as { data: Array<{ id: string; status: string; maintenanceUntil: string | null }> };
      const row = (id: string) => data.find((entry) => entry.id === id)!;
      expect(row(ids.leased).status, cls).toBe('online');
      expect(Date.parse(row(ids.leased).maintenanceUntil!), cls).toBeGreaterThan(Date.now());
      expect(row(ids.plain).maintenanceUntil, cls).toBeNull();
    }
  });

  runDb('is found by the status its badge shows, and by no other', async () => {
    const { ids, caller } = await seed();
    const inMaintenance = [ids.leased, ids.leasedOffline, ids.set];
    expect(await matching(caller, status('equals', 'maintenance'))).toEqual(new Set(inMaintenance));
    expect(await matching(caller, status('equals', 'online'))).toEqual(new Set([ids.expired, ids.plain]));
    expect(await matching(caller, status('equals', 'offline'))).toEqual(new Set([ids.off]));
    expect(await matching(caller, status('notEquals', 'maintenance'))).toEqual(new Set([ids.expired, ids.plain, ids.off, ids.quarantined]));
    expect(await matching(caller, status('in', ['maintenance', 'offline']))).toEqual(new Set([...inMaintenance, ids.off]));
    expect(await matching(caller, status('notIn', ['online', 'maintenance']))).toEqual(new Set([ids.off, ids.quarantined]));
    // A quarantined or removed device keeps the state that matters more.
    expect(await matching(caller, status('equals', 'quarantined'))).toEqual(new Set([ids.quarantined]));
    expect(await matching(caller, status('equals', 'decommissioned'), { includeDecommissioned: true })).toEqual(new Set([ids.removed]));
  });

  runDb('sorts, counts and exports as Maintenance', async () => {
    const { f, ids, caller } = await seed();
    const sorted = (await idsOf(await caller.post(listQuery({ sort: { key: 'status', dir: 'asc' } })))).ids;
    expect(new Set(sorted.slice(0, 2))).toEqual(new Set([ids.expired, ids.plain]));
    expect(new Set(sorted.slice(2, 5))).toEqual(new Set([ids.leased, ids.leasedOffline, ids.set]));
    expect(sorted.slice(5)).toEqual([ids.quarantined, ids.off]);

    const counted = await caller.post({
      query: listQuery(),
      counts: [{ key: 'online', filter: status('equals', 'online') }, { key: 'maintenance', filter: status('equals', 'maintenance') }],
    }, '/query/counts');
    expect(counted.status).toBe(200);
    expect(await counted.json()).toMatchObject({ counts: { online: 2, maintenance: 3 } });

    const org = eq(devices.orgId, f.p1.orgA);
    const expected = { total: 7, online: 2, byStatus: { online: 2, maintenance: 3, offline: 1, quarantined: 1 } };
    expect(await withSystemDbAccessContext(() => queryDeviceStats(org))).toMatchObject(expected);
    const fleet = await withSystemDbAccessContext(() => withFilterStatementTimeout((tx) => queryFleetDeviceStats(tx, { scope: org, groupBy: 'status' })));
    expect(fleet).toMatchObject(expected);
    expect(fleet.groups!.rows).toContainEqual({ key: 'maintenance', count: 3 });

    // The organization page's device strip, which opens this list.
    const summary = await withSystemDbAccessContext(() => resolveOrgSummary({ scope: 'system', canAccessOrg: () => true }, f.p1.orgA, () => true));
    expect(summary!.devices).toMatchObject({ total: 7, online: 2, maintenance: 3, offline: 1, quarantined: 1 });

    const csv = await (await caller.post({ query: listQuery({ filter: status('equals', 'maintenance'), sort: { key: 'hostname', dir: 'asc' } }), columns: ['status'] }, '/query/export')).text();
    expect(csv.split('\n')).toEqual([
      '"Device","Hostname","Status"',
      '"leased","leased","Maintenance"', '"leased-offline","leased-offline","Maintenance"', '"set","set","Maintenance"',
    ]);
  });

  runDb('End maintenance for all matching takes it; Start maintenance takes every device that is not removed', async () => {
    const { ids, caller } = await seed();
    const query = listQuery({ includeDecommissioned: true });
    const off = await (await caller.post({ query, action: 'maintenance-off' }, '/query/targets')).json() as { eligibleIds: string[]; skipped: Record<string, number> };
    expect(new Set(off.eligibleIds)).toEqual(new Set([ids.leased, ids.leasedOffline, ids.set, ids.quarantined]));
    expect(off.skipped).toEqual({ status: 3, decommissioned: 1 });
    const pre = await (await caller.post({ query, actions: ['maintenance-off', 'maintenance-on'], countOnly: true }, '/query/targets')).json() as { counts: Record<string, { eligible: number }> };
    expect(pre.counts['maintenance-off']!.eligible).toBe(4);
    expect(pre.counts['maintenance-on']!.eligible).toBe(7);
  });

  runDb('does not change what a stored rule matches', async () => {
    const { f, ids } = await seed();
    const stored = async (value: string) => new Set((await withSystemDbAccessContext(() =>
      evaluateFilter(status('equals', value) as never, { orgId: f.p1.orgA }))).deviceIds);
    expect(await stored('online')).toEqual(new Set([ids.leased, ids.expired, ids.plain]));
    expect(await stored('maintenance')).toEqual(new Set([ids.set]));
  });
});

describe('"all matching" while removed devices are shown', () => {
  const targets = async (caller: Caller, action: string, query: Record<string, unknown>, excluded: string[] = []) => {
    const res = await caller.post({ query: listQuery(query), action, excluded }, '/query/targets');
    expect(res.status).toBe(200);
    const body = await res.json() as { eligibleIds: string[]; eligibleCount: number };
    expect(body.eligibleCount).toBe(body.eligibleIds.length);
    return new Set(body.eligibleIds);
  };

  runDb('Wake, Start maintenance and Deploy software leave removed devices out, which the API refuses', async () => {
    const { ids, caller } = await seed();
    const shown = { includeDecommissioned: true };
    const live = new Set(Object.values(ids).filter((id) => id !== ids.removed));
    expect(await targets(caller, 'maintenance-on', shown)).toEqual(live);
    expect(await targets(caller, 'deploy-software', shown)).toEqual(live);
    // Wake also skips the connected ones, by the state their heartbeat wrote.
    expect(await targets(caller, 'wake', shown)).toEqual(new Set([ids.leasedOffline, ids.off, ids.set, ids.quarantined]));
    for (const action of ['maintenance-on', 'deploy-software', 'wake']) {
      expect(await targets(caller, action, { ...shown, filter: status('equals', 'decommissioned') }), action).toEqual(new Set());
    }
  });

  runDb('Restore and Delete permanently take removed devices only, only when shown, inside the filter, the unticked rows and the caller\'s sites', async () => {
    const { f, ids, caller } = await seed();
    const [other, elsewhere] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'removed-too', status: 'decommissioned' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'removed-elsewhere', status: 'decommissioned' },
    ]) as [string, string];
    await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'removed-foreign', status: 'decommissioned' }]);
    const limited = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    const shown = { includeDecommissioned: true };
    for (const action of ['restore', 'permanent-delete']) {
      expect(await targets(caller, action, {}), action).toEqual(new Set());
      expect(await targets(caller, action, shown), action).toEqual(new Set([ids.removed, other, elsewhere]));
      expect(await targets(caller, action, shown, [`agent:${other}`]), action).toEqual(new Set([ids.removed, elsewhere]));
      expect(await targets(caller, action, { ...shown, filter: status('equals', 'maintenance') }), action).toEqual(new Set());
      expect(await targets(caller, action, { ...shown, filter: status('in', ['online', 'decommissioned']) }), action).toEqual(new Set([ids.removed, other, elsewhere]));
      expect(await targets(caller, action, { ...shown, search: 'removed-too' }), action).toEqual(new Set([other]));
      expect(await targets(limited, action, shown), action).toEqual(new Set([ids.removed, other]));
    }
  });
});

describe('the Critical filter on the Devices list', () => {
  runDb('finds exactly the devices with an open critical alert, acknowledged ones included', async () => {
    const f = await seedTwoPartners();
    const at = { orgId: f.p1.orgA, siteId: f.p1.siteA1 };
    const [active, acknowledged, resolved, high] = await insertDevices([at, at, at, at]) as [string, string, string, string];
    await getTestDb().insert(alerts).values(([
      [active, 'active', 'critical'], [acknowledged, 'acknowledged', 'critical'], [resolved, 'resolved', 'critical'], [high, 'active', 'high'],
    ] as const).map(([deviceId, alertStatus, severity]) => ({ orgId: f.p1.orgA, deviceId, status: alertStatus, severity, title: 'fixture alert' })));
    const caller = await partnerCaller(f.p1.id);
    const critical = (value: string) => ({ operator: 'AND', conditions: [{ field: 'alerts.critical', operator: 'equals', value }] });
    expect(await matching(caller, critical('yes'))).toEqual(new Set([active, acknowledged]));
    expect(await matching(caller, critical('no'))).toEqual(new Set([resolved, high]));
    const stored = await withSystemDbAccessContext(() => evaluateFilter(critical('yes') as never, { orgId: f.p1.orgA }));
    expect(stored.deviceIds).toEqual([active]);
  });

  runDb('a caller limited to a site reads and counts no alert that belongs to another site', async () => {
    const f = await seedTwoPartners();
    const at = { orgId: f.p1.orgA, siteId: f.p1.siteA1 };
    const [own, otherSites, none] = await insertDevices([at, at, at]) as [string, string, string];
    const alert = { orgId: f.p1.orgA, status: 'active' as const, severity: 'critical' as const, title: 'fixture alert' };
    await getTestDb().insert(alerts).values([
      { ...alert, deviceId: own },
      { ...alert, deviceId: otherSites, ownerKind: 'topology_site' as const, topologySiteId: f.p1.siteA2, topologySourceKey: `topology:${'a'.repeat(64)}` },
    ]);
    const critical = (value: string) => ({ operator: 'AND', conditions: [{ field: 'alerts.critical', operator: 'equals', value }] });
    for (const [caller, yes] of [
      [await partnerCaller(f.p1.id), [own, otherSites]],
      [await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]), [own]],
    ] as const) {
      const no = [own, otherSites, none].filter((id) => !yes.includes(id));
      expect(await matching(caller, critical('yes'))).toEqual(new Set(yes));
      expect(await matching(caller, critical('no'))).toEqual(new Set(no));
      const counted = await caller.post({ query: listQuery(), counts: [{ key: 'yes', filter: critical('yes') }, { key: 'no', filter: critical('no') }] }, '/query/counts');
      expect(await counted.json()).toMatchObject({ counts: { yes: yes.length, no: no.length } });
    }
  });

  // Closed alerts are kept for a year or more. Read through a device's whole
  // history, 10,000 devices with 15 closed alerts each ran into the list's
  // statement budget (503).
  runDb('reads the open critical alerts only, whatever history the devices have', async () => {
    const f = await seedTwoPartners();
    const at = { orgId: f.p1.orgA, siteId: f.p1.siteA1 };
    const ids = await insertDevices(Array.from({ length: 40 }, () => at));
    // As a real fleet's: the devices' alerts interleaved, of every severity, most of them closed.
    const severities = ['critical', 'high', 'medium', 'low'] as const;
    await getTestDb().insert(alerts).values(Array.from({ length: 24 }, (_, i) => ids.map((deviceId) => ({
      orgId: f.p1.orgA, deviceId, status: i === 0 ? 'acknowledged' as const : i === 1 ? 'active' as const : 'resolved' as const,
      severity: severities[i % 4]!, title: 'fixture alert',
    }))).flat());
    await getTestDb().execute(sql`ANALYZE ${alerts}`);
    for (const value of ['yes', 'no']) {
      const filter = { operator: 'AND', conditions: [{ field: 'alerts.critical', operator: 'equals', value }] } as never;
      const plan = await withSystemDbAccessContext(async () => {
        // On this few rows a whole-table or bitmap read is cheap; on a real table it is not.
        await db.execute(sql`SELECT set_config('enable_seqscan', 'off', true), set_config('enable_bitmapscan', 'off', true)`);
        const rows = await db.execute(sql`EXPLAIN SELECT ${devices.id} FROM ${devices} WHERE ${compileDeviceListFilter(filter, listFilterFields(new Map(), undefined))}`);
        return (rows as unknown as Array<Record<string, string>>).map((row) => row['QUERY PLAN']).join('\n');
      });
      expect(plan, value).toContain('idx_alerts_open_critical');
    }
  });
});
