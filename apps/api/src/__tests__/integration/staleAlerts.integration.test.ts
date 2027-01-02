/**
 * #13532 — stale alerts: open alerts of a rule only the online-device sweep
 * evaluates, on a device that is offline. The row flag, the `stale` filter, the
 * summary count and the bulk resolve's `onlyIfStale` read one SQL condition;
 * this suite runs it against real rows as `breeze_app` under forced RLS.
 */
import './setup';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { MONITOR_KINDS, type MonitorKind } from '@breeze/shared';
import { alertRoutes } from '../../routes/alerts';
import {
  alertRules, alerts, alertTemplates, deviceMetrics, devices, monitorDefinitions, organizationUsers,
} from '../../db/schema';
import { clearCooldown, isCooldownActive } from '../../services/alertCooldown';
import { evaluateDeviceAlerts } from '../../services/alertService';
import { clearPermissionCache } from '../../services/permissions';
import { alertMonitor, alertPolicy } from './alertEvaluationFixtures';
import { createIntegrationTestClient, createOrganization, createSite } from './db-utils';
import { getAppDb, getTestDb } from './setup';

// Runs after the bulk route has read the alerts and before it writes any of
// them: the one point where a device can come back between the two.
const { beforeBulkWrite } = vi.hoisted(() => ({ beforeBulkWrite: { run: null as null | (() => Promise<void>) } }));
vi.mock('../../routes/tickets/siteScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../routes/tickets/siteScope')>();
  return {
    ...actual,
    filterAlertsBySiteScope: async (...args: Parameters<typeof actual.filterAlertsBySiteScope>) => {
      const rows = await actual.filterAlertsBySiteScope(...args);
      await beforeBulkWrite.run?.();
      return rows;
    },
  };
});

const app = new Hono().route('/alerts', alertRoutes);
const readWrite = [{ resource: 'alerts', action: 'read' }, { resource: 'alerts', action: 'write' }];
const LAST_SEEN = new Date('2026-01-02T03:04:05.000Z');

type Client = Awaited<ReturnType<typeof createIntegrationTestClient>>;
type Row = { id: string; stale: boolean; deviceOfflineSince: string | null };
type DeviceStatus = typeof devices.$inferInsert['status'];

afterEach(() => { beforeBulkWrite.run = null; });

async function insertDevice(orgId: string, siteId: string, status: DeviceStatus = 'offline') {
  const [row] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: randomUUID(), hostname: `stale-${randomUUID().slice(0, 8)}`, status,
    lastSeenAt: LAST_SEEN, osType: 'linux', osVersion: 'test', architecture: 'x86_64', agentVersion: 'test',
  }).returning({ id: devices.id });
  return row!.id;
}

const setStatus = (deviceId: string, status: DeviceStatus) =>
  getTestDb().update(devices).set({ status }).where(eq(devices.id, deviceId));

type Owner = { orgId: string; partnerId: null } | { orgId: null; partnerId: string };

async function insertRule(owner: Owner, managedByMonitorId: string | null, isBuiltIn = false) {
  const [template] = await getTestDb().insert(alertTemplates).values({
    ...owner, name: 'Stale test', conditions: {}, severity: 'high', titleTemplate: 't', messageTemplate: 'm', isBuiltIn,
    managedByMonitorId,
  }).returning({ id: alertTemplates.id });
  const [rule] = await getTestDb().insert(alertRules).values({
    ...owner, templateId: template!.id, name: `Stale test ${randomUUID().slice(0, 8)}`,
    targetType: managedByMonitorId ? 'monitor' : 'org',
    targetId: managedByMonitorId ?? owner.orgId ?? owner.partnerId!, managedByMonitorId,
  }).returning({ id: alertRules.id });
  return rule!.id;
}

/** A monitor of `kind` with its rule. Only the columns the predicate reads matter. */
async function insertMonitor(owner: Owner, kind: MonitorKind, condition: Record<string, unknown> = {}) {
  const [monitor] = await getTestDb().insert(monitorDefinitions).values({
    ...owner, name: `${kind}-${randomUUID().slice(0, 8)}`, kind, condition, severity: 'high',
  }).returning({ id: monitorDefinitions.id });
  return { monitorId: monitor!.id, ruleId: await insertRule(owner, monitor!.id) };
}

async function insertAlert(values: Partial<typeof alerts.$inferInsert> & { orgId: string }) {
  const [row] = await getTestDb().insert(alerts).values({
    status: 'active', severity: 'high', title: 'Stale test', message: 'm', ...values,
  }).returning({ id: alerts.id });
  return row!.id;
}

async function list(client: Client, query = 'limit=100') {
  const response = await client.get(`/alerts?${query}`);
  expect(response.status, query).toBe(200);
  const body = await response.json() as { data: Row[]; pagination: { total: number } };
  expect(body.pagination.total, `total for ${query}`).toBe(body.data.length);
  return body.data;
}

const idsOf = (rows: Row[]) => rows.map((r) => r.id).sort();
const staleSummary = async (client: Client, query = '') =>
  ((await (await client.get(`/alerts/summary?${query}`)).json()) as { stale: number }).stale;
const statusOf = async (id: string) =>
  (await getTestDb().select({ status: alerts.status }).from(alerts).where(eq(alerts.id, id)))[0]!.status;

async function resolveStale(client: Client, alertIds: string[], extra: Record<string, unknown> = { onlyIfStale: true }) {
  const response = await client.post('/alerts/bulk', { action: 'resolve', alertIds, ...extra });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

const orgClient = () => createIntegrationTestClient(app, { scope: 'organization', rolePermissions: readWrite });

async function restrictToSites(client: Client, siteIds: string[]) {
  await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, client.env.user.id));
  await clearPermissionCache(client.env.user.id);
}

describe('which alerts are stale (#13532)', () => {
  it('runs as the unprivileged application role', async () => {
    const roles = await getAppDb().execute(sql`SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(roles[0]).toMatchObject({ role: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  // Partner-wide monitors, read by an organization user: the rule and the
  // monitor are visible to them only through the partner-wide read policies.
  it('every monitor kind, device offline and online', async () => {
    const client = await orgClient();
    const { organization: org, site, partner } = client.env;
    const offline = await insertDevice(org.id, site.id, 'offline');
    const online = await insertDevice(org.id, site.id, 'online');
    const kindOf = new Map<string, MonitorKind>();
    for (const [index, kind] of MONITOR_KINDS.entries()) {
      const owner: Owner = index % 2 === 0 ? { orgId: null, partnerId: partner.id } : { orgId: org.id, partnerId: null };
      const monitor = await insertMonitor(owner, kind);
      kindOf.set(await insertAlert({ orgId: org.id, deviceId: offline, ...monitor }), kind);
      await insertAlert({ orgId: org.id, deviceId: online, ...monitor });
    }

    const rows = await list(client);
    expect(rows).toHaveLength(MONITOR_KINDS.length * 2);
    const stale = rows.filter((row) => row.stale);
    const notStaleOffline = [...kindOf].filter(([id]) => !stale.some((row) => row.id === id)).map(([, kind]) => kind);
    expect(notStaleOffline.sort()).toEqual(['disk_runway', 'network_check', 'offline']);
    // None from the online device.
    expect(stale.every((row) => kindOf.has(row.id))).toBe(true);
    expect(stale).toHaveLength(MONITOR_KINDS.length - 3);
    for (const row of rows) expect(row.deviceOfflineSince).toBe(row.stale ? LAST_SEEN.toISOString() : null);

    expect(idsOf(await list(client, 'stale=true&limit=100'))).toEqual(idsOf(stale));
    expect(idsOf(await list(client, 'stale=false&limit=100'))).toEqual(idsOf(rows.filter((row) => !row.stale)));
    expect(await staleSummary(client)).toBe(stale.length);
  });

  // #13899: the offline sweep evaluates the age check, and servers only.
  it('a backup alert is stale unless the offline sweep evaluates it', async () => {
    const client = await orgClient();
    const { organization: org, site } = client.env;
    const owner: Owner = { orgId: org.id, partnerId: null };
    const server = await insertDevice(org.id, site.id);
    await getTestDb().update(devices).set({ deviceRole: 'server' }).where(eq(devices.id, server));
    const laptop = await insertDevice(org.id, site.id);
    const age = await insertMonitor(owner, 'backup_continuity', { check: 'no_successful_backup', maxAgeHours: 48 });
    const failures = await insertMonitor(owner, 'backup_continuity', { check: 'consecutive_failures', failureCount: 2 });
    await insertAlert({ orgId: org.id, deviceId: server, ...age });
    const stale = [
      await insertAlert({ orgId: org.id, deviceId: server, ...failures }),
      await insertAlert({ orgId: org.id, deviceId: laptop, ...age }),
    ];
    expect(idsOf(await list(client, 'stale=true'))).toEqual(stale.sort());
  });

  it('a composite with an "offline" child is not stale; one without is', async () => {
    const client = await orgClient();
    const { organization: org, site } = client.env;
    const owner: Owner = { orgId: org.id, partnerId: null };
    const deviceId = await insertDevice(org.id, site.id);
    const cpu = { kind: 'cpu', condition: { operator: 'gt', value: 90 } };
    const offlineChild = { kind: 'offline', condition: { durationMinutes: 5 } };
    const plain = await insertAlert({ orgId: org.id, deviceId, ...await insertMonitor(owner, 'composite', { match: 'all', children: [cpu, cpu] }) });
    await insertAlert({ orgId: org.id, deviceId, ...await insertMonitor(owner, 'composite', { match: 'any', children: [cpu, offlineChild] }) });
    expect(idsOf(await list(client, 'stale=true'))).toEqual([plain]);
  });

  it('only a device whose status is offline makes an alert stale', async () => {
    const client = await orgClient();
    const { organization: org, site } = client.env;
    const monitor = await insertMonitor({ orgId: org.id, partnerId: null }, 'cpu');
    const stale: string[] = [];
    for (const status of ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'] as const) {
      const id = await insertAlert({ orgId: org.id, deviceId: await insertDevice(org.id, site.id, status), ...monitor });
      if (status === 'offline') stale.push(id);
    }
    expect(idsOf(await list(client, 'stale=true'))).toEqual(stale);
  });

  it('alerts the sweep never re-evaluates, and closed or suppressed ones, are not stale', async () => {
    const client = await orgClient();
    const { organization: org, site } = client.env;
    const owner: Owner = { orgId: org.id, partnerId: null };
    const device = () => insertDevice(org.id, site.id);
    const monitor = await insertMonitor(owner, 'cpu');
    const active = await insertAlert({ orgId: org.id, deviceId: await device(), ...monitor });
    const acknowledged = await insertAlert({ orgId: org.id, deviceId: await device(), ...monitor, status: 'acknowledged' });
    for (const status of ['suppressed', 'resolved', 'dismissed'] as const) {
      await insertAlert({ orgId: org.id, deviceId: await device(), ...monitor, status });
    }
    // Raised outside the sweep: no rule, a recurrence escalation, a built-in anchor rule.
    await insertAlert({ orgId: org.id, deviceId: await device() });
    await insertAlert({ orgId: org.id, deviceId: await device(), monitorId: monitor.monitorId, requiresHuman: true });
    await insertAlert({ orgId: org.id, deviceId: await device(), ruleId: await insertRule(owner, null, true) });
    // Owned by a site (its origin device is offline) or a backup workload.
    await insertAlert({
      orgId: org.id, deviceId: await device(), ruleId: monitor.ruleId, ownerKind: 'topology_site',
      topologySiteId: site.id, topologySourceKey: `topology:${randomBytes(32).toString('hex')}`,
    });
    await insertAlert({ orgId: org.id, deviceId: null, ownerKind: 'backup_workload', ownerRef: 'workload-1' });

    const all = 'status=active,acknowledged,suppressed,resolved,dismissed&limit=100';
    expect(idsOf(await list(client, `stale=true&${all}`))).toEqual([active, acknowledged].sort());
    expect(await list(client, `stale=false&${all}`)).toHaveLength(8);
    expect(await staleSummary(client)).toBe(2);
  });

  it('the detail carries the same two fields, and they clear when the device returns', async () => {
    const client = await orgClient();
    const { organization: org, site } = client.env;
    const deviceId = await insertDevice(org.id, site.id);
    const id = await insertAlert({ orgId: org.id, deviceId, ...await insertMonitor({ orgId: org.id, partnerId: null }, 'cpu') });
    const detail = async () => await (await client.get(`/alerts/${id}`)).json() as Row;
    expect(await detail()).toMatchObject({ id, stale: true, deviceOfflineSince: LAST_SEEN.toISOString() });
    await setStatus(deviceId, 'online');
    expect(await detail()).toMatchObject({ id, stale: false, deviceOfflineSince: null });
  });
});

describe('stale filter and summary by scope (#13532)', () => {
  /** Two sites, one stale and one current alert in each, plus a second organization of the same partner. */
  async function fleet(scope: 'organization' | 'partner') {
    const client = await createIntegrationTestClient(app, { scope, rolePermissions: readWrite });
    const { organization: org, site: siteA, partner } = client.env;
    const siteB = await createSite({ orgId: org.id });
    const other = await createOrganization({ partnerId: partner.id });
    const otherSite = await createSite({ orgId: other.id });
    const monitor = await insertMonitor({ orgId: null, partnerId: partner.id }, 'cpu');
    const pair = async (orgId: string, siteId: string) => {
      await insertAlert({ orgId, deviceId: await insertDevice(orgId, siteId, 'online'), ...monitor });
      return insertAlert({ orgId, deviceId: await insertDevice(orgId, siteId), ...monitor });
    };
    // Another partner, same shape: never visible.
    const foreign = await orgClient();
    const foreignStale = await insertAlert({
      orgId: foreign.env.organization.id,
      deviceId: await insertDevice(foreign.env.organization.id, foreign.env.site.id),
      ...await insertMonitor({ orgId: foreign.env.organization.id, partnerId: null }, 'cpu'),
    });
    return {
      client, siteA, siteB, org,
      staleA: await pair(org.id, siteA.id), staleB: await pair(org.id, siteB.id),
      staleOther: await pair(other.id, otherSite.id), foreignStale,
    };
  }

  it('a partner counts every organization, or the one it picks', async () => {
    const f = await fleet('partner');
    expect(idsOf(await list(f.client, 'stale=true'))).toEqual([f.staleA, f.staleB, f.staleOther].sort());
    expect(await staleSummary(f.client)).toBe(3);
    expect(idsOf(await list(f.client, `stale=true&orgId=${f.org.id}`))).toEqual([f.staleA, f.staleB].sort());
    expect(await staleSummary(f.client, `orgId=${f.org.id}`)).toBe(2);
  });

  it('a site filter narrows both', async () => {
    const f = await fleet('organization');
    expect(idsOf(await list(f.client, `stale=true&siteId=${f.siteB.id}`))).toEqual([f.staleB]);
    expect(await staleSummary(f.client, `siteId=${f.siteB.id}`)).toBe(1);
  });

  it('a site-restricted caller sees, counts and resolves only its own site', async () => {
    const f = await fleet('organization');
    await restrictToSites(f.client, [f.siteA.id]);
    expect(idsOf(await list(f.client, 'stale=true'))).toEqual([f.staleA]);
    expect(await staleSummary(f.client)).toBe(1);

    const { status, body } = await resolveStale(f.client, [f.staleA, f.staleB, f.staleOther, f.foreignStale]);
    expect(status).toBe(200);
    expect(body).toMatchObject({ updated: 1, updatedIds: [f.staleA], skipped: 0, notStaleIds: [] });
    for (const id of [f.staleB, f.staleOther, f.foreignStale]) expect(await statusOf(id)).toBe('active');
  });

  it('a caller restricted to no site gets nothing', async () => {
    const f = await fleet('organization');
    await restrictToSites(f.client, []);
    expect(await list(f.client, 'stale=true')).toEqual([]);
    expect(await staleSummary(f.client)).toBe(0);
  });
});

describe('POST /alerts/bulk onlyIfStale (#13532)', () => {
  async function pairFixture() {
    const client = await orgClient();
    const { organization: org, site } = client.env;
    const monitor = await insertMonitor({ orgId: org.id, partnerId: null }, 'cpu');
    const [stays, returns] = [await insertDevice(org.id, site.id), await insertDevice(org.id, site.id)];
    return {
      client, returns,
      staysAlert: await insertAlert({ orgId: org.id, deviceId: stays, ...monitor }),
      returnsAlert: await insertAlert({ orgId: org.id, deviceId: returns, ...monitor }),
    };
  }

  it('a device that comes back after the alerts were read keeps its alert', async () => {
    const f = await pairFixture();
    beforeBulkWrite.run = async () => { await setStatus(f.returns, 'online'); };
    const { status, body } = await resolveStale(f.client, [f.staysAlert, f.returnsAlert]);
    expect(status).toBe(200);
    expect(body).toEqual({
      updated: 1, skipped: 1, failed: 0,
      updatedIds: [f.staysAlert], skippedIds: [f.returnsAlert], failedIds: [], notStaleIds: [f.returnsAlert],
    });
    expect(await statusOf(f.staysAlert)).toBe('resolved');
    expect(await statusOf(f.returnsAlert)).toBe('active');
  });

  it('an alert somebody else closed meanwhile is skipped, but not reported as no longer stale', async () => {
    const f = await pairFixture();
    beforeBulkWrite.run = async () => {
      await getTestDb().update(alerts).set({ status: 'dismissed' }).where(eq(alerts.id, f.returnsAlert));
    };
    const { body } = await resolveStale(f.client, [f.staysAlert, f.returnsAlert]);
    expect(body).toMatchObject({ updatedIds: [f.staysAlert], skippedIds: [f.returnsAlert], notStaleIds: [] });
    expect(await statusOf(f.returnsAlert)).toBe('dismissed');
  });

  it('without the option the resolve and its response are unchanged', async () => {
    const f = await pairFixture();
    await setStatus(f.returns, 'online');
    const { body } = await resolveStale(f.client, [f.staysAlert, f.returnsAlert], {});
    expect(body).toEqual({
      updated: 2, skipped: 0, failed: 0,
      updatedIds: expect.arrayContaining([f.staysAlert, f.returnsAlert]), skippedIds: [], failedIds: [],
    });
  });

  it('is refused for any other action, and changes nothing', async () => {
    const f = await pairFixture();
    for (const action of ['acknowledge', 'suppress', 'dismiss']) {
      expect((await resolveStale(f.client, [f.staysAlert], { action, onlyIfStale: true })).status, action).toBe(400);
    }
    expect(await statusOf(f.staysAlert)).toBe('active');
  });

  it('a condition that is still true when the device returns alerts again after the cooldown', async () => {
    const client = await orgClient();
    const { organization: org, site } = client.env;
    const owner: Owner = { orgId: org.id, partnerId: null };
    const deviceId = await insertDevice(org.id, site.id, 'online');
    const monitorId = await alertMonitor(owner);
    await alertPolicy(owner, {
      monitors: { attach: [{ monitorId }] }, assignments: [{ level: 'organization', targetId: org.id }],
    });
    const highCpu = () => getTestDb().insert(deviceMetrics).values({
      orgId: org.id, deviceId, timestamp: new Date(), cpuPercent: 99, ramPercent: 1, ramUsedMb: 1, diskPercent: 1, diskUsedGb: 1,
    });

    await highCpu();
    const [first] = await evaluateDeviceAlerts(deviceId);
    expect(first).toBeDefined();
    const [{ ruleId }] = await getTestDb().select({ ruleId: alerts.ruleId }).from(alerts).where(eq(alerts.id, first!)) as [{ ruleId: string }];
    await vi.waitFor(async () => expect(await isCooldownActive(ruleId, deviceId)).toBe(true), { timeout: 10_000 });

    await setStatus(deviceId, 'offline');
    expect(idsOf(await list(client, 'stale=true'))).toEqual([first]);
    expect((await resolveStale(client, [first!])).body).toMatchObject({ updatedIds: [first] });

    await setStatus(deviceId, 'online');
    await highCpu();
    expect(await evaluateDeviceAlerts(deviceId), 'cooldown still running').toEqual([]);
    await clearCooldown(ruleId, deviceId);
    const [second] = await evaluateDeviceAlerts(deviceId);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(await list(client, 'status=active')).toEqual([expect.objectContaining({ id: second, stale: false })]);
  });
});
