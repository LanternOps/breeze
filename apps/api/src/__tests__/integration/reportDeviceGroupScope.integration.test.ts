/**
 * Scope a report to a device group (#13138, plan W1), against real Postgres as
 * `breeze_app`: requests go through the real auth middleware and request RLS
 * context; scheduled runs go through the real worker in system scope.
 *
 *  - an organization's group: the report covers only its stored members, and
 *    the result names the group;
 *  - a partner-wide group read from one organization: only that
 *    organization's members;
 *  - a site-restricted caller: a group at an allowed site works and its
 *    members are clamped to the allowed sites; an org-wide group is refused;
 *  - a group deleted after the report was scheduled: the next run is a failed
 *    run with `scope_group_unavailable`, no rows and no email;
 *  - a series over two organizations with one partner-wide group: each child
 *    reports only its own organization's members; an organization's group is
 *    refused in the series.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { getTestDb } from './setup';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { insertDevices, seedTwoPartners } from './deviceListQuery.fixtures';
import { deviceGroupMemberships, deviceGroups, devices, organizationUsers, reportRuns, reportSeries, reports } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { withSystemDbAccessContext } from '../../db';
import { reportRoutes } from '../../routes/reports';

// The worker's email hop must be observable: a denied run reaches zero
// delivery attempts. Only `getEmailService` is replaced.
const emailProbe = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../services/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/email')>();
  return {
    ...actual,
    getEmailService: () => {
      emailProbe.calls += 1;
      return null;
    },
  };
});

import { processRunScheduledReport } from '../../jobs/reportScheduleWorker';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/reports', reportRoutes);
const UNAVAILABLE_MESSAGE = 'A device group this report uses is no longer available to you. Choose another group or remove it.';

interface Caller {
  userId: string;
  request(method: string, path: string, body?: unknown): Promise<Response>;
}

function callerFor(userId: string, token: string): Caller {
  return {
    userId,
    request: async (method, path, body) => app.request(`/reports${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  };
}

async function token(userId: string, email: string, roleId: string, scope: 'partner' | 'organization', partnerId: string, orgId: string | null) {
  return createAccessToken({
    sub: userId, email, roleId, orgId, partnerId, scope, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

async function orgCaller(partnerId: string, orgId: string, siteIds?: string[]): Promise<Caller> {
  const user = await createUser({ partnerId, orgId, email: `rg-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return callerFor(user.id, await token(user.id, user.email, role.id, 'organization', partnerId, orgId));
}

async function partnerCaller(partnerId: string): Promise<Caller> {
  const user = await createUser({ partnerId, email: `rg-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return callerFor(user.id, await token(user.id, user.email, role.id, 'partner', partnerId, null));
}

async function group(values: { orgId: string | null; partnerId?: string | null; siteId?: string | null; name: string }): Promise<string> {
  const [row] = await getTestDb().insert(deviceGroups).values(values).returning({ id: deviceGroups.id });
  return row!.id;
}

async function members(groupId: string, rows: Array<{ deviceId: string; orgId: string }>): Promise<void> {
  await getTestDb().insert(deviceGroupMemberships).values(rows.map((row) => ({ ...row, groupId })));
}

type AdHocBody = { data: { rows: Array<{ deviceId?: string | null; hostname?: string }>; deviceGroups?: Array<{ id: string; name: string; owner: string }> } };

async function adHocDeviceIds(caller: Caller, groupIds: string[], extraFilters: Record<string, unknown> = {}, orgId?: string) {
  const res = await caller.request('POST', '/generate', {
    type: 'device_inventory',
    ...(orgId ? { orgId } : {}),
    config: { filters: { groupIds, ...extraFilters } },
  });
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const body = await res.json() as AdHocBody;
  return { ids: body.data.rows.map((row) => row.deviceId).sort(), deviceGroups: body.data.deviceGroups };
}

async function runScheduled(reportId: string): Promise<void> {
  await withSystemDbAccessContext(() => processRunScheduledReport({ type: 'run-scheduled-report', reportId, occurrenceKey: 1 }));
}

async function runsOf(reportId: string) {
  return getTestDb()
    .select({ status: reportRuns.status, errorMessage: reportRuns.errorMessage, result: reportRuns.result })
    .from(reportRuns)
    .where(eq(reportRuns.reportId, reportId));
}

describe('report device group scope (#13138)', () => {
  runDb("an organization's group: only its members, the result names the group, and AND with a site filter", async () => {
    const f = await seedTwoPartners();
    const [inA1, inA2, outside] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    const g = await group({ orgId: f.p1.orgA, name: 'Kiosks' });
    await members(g, [{ deviceId: inA1!, orgId: f.p1.orgA }, { deviceId: inA2!, orgId: f.p1.orgA }]);
    const user = await orgCaller(f.p1.id, f.p1.orgA);

    const scoped = await adHocDeviceIds(user, [g]);
    expect(scoped.ids).toEqual([inA1, inA2].sort());
    expect(scoped.ids).not.toContain(outside);
    expect(scoped.deviceGroups).toEqual([expect.objectContaining({ id: g, name: 'Kiosks', owner: 'organization' })]);

    // Intersection, not union, with each other filter.
    expect((await adHocDeviceIds(user, [g], { siteIds: [f.p1.siteA1] })).ids).toEqual([inA1]);
    expect((await adHocDeviceIds(user, [g], { deviceIds: [inA2, outside] })).ids).toEqual([inA2]);
    await getTestDb().update(devices).set({ osType: 'windows' }).where(eq(devices.id, inA1!));
    expect((await adHocDeviceIds(user, [g], { osTypes: ['windows'] })).ids).toEqual([inA1]);
  });

  runDb('a partner-wide group read from one organization covers only that organization', async () => {
    const f = await seedTwoPartners();
    const [memberA] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [memberB] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const wide = await group({ orgId: null, partnerId: f.p1.id, name: 'All laptops' });
    await members(wide, [{ deviceId: memberA!, orgId: f.p1.orgA }, { deviceId: memberB!, orgId: f.p1.orgB }]);

    const orgUser = await orgCaller(f.p1.id, f.p1.orgA);
    const fromOrg = await adHocDeviceIds(orgUser, [wide]);
    expect(fromOrg.ids).toEqual([memberA]);
    expect(fromOrg.deviceGroups).toEqual([expect.objectContaining({ id: wide, owner: 'partner' })]);

    const partner = await partnerCaller(f.p1.id);
    expect((await adHocDeviceIds(partner, [wide], {}, f.p1.orgB)).ids).toEqual([memberB]);
  });

  runDb("another organization's or another partner's group is refused, on save and on generate", async () => {
    const f = await seedTwoPartners();
    const groupOfB = await group({ orgId: f.p1.orgB, name: 'Org B group' });
    const foreignWide = await group({ orgId: null, partnerId: f.p2.id, name: 'Other partner' });
    const partner = await partnerCaller(f.p1.id);

    for (const id of [groupOfB, foreignWide]) {
      const created = await partner.request('POST', '', {
        name: 'Scoped', type: 'device_inventory', orgId: f.p1.orgA, config: { filters: { groupIds: [id] } },
      });
      expect(created.status).toBe(400);
      expect(await created.json()).toEqual({ error: 'report_group_unavailable', message: UNAVAILABLE_MESSAGE });

      const generated = await partner.request('POST', '/generate', {
        type: 'device_inventory', orgId: f.p1.orgA, config: { filters: { groupIds: [id] } },
      });
      expect(generated.status).toBe(409);
    }
    const stored = await getTestDb().select({ id: reports.id }).from(reports).where(eq(reports.orgId, f.p1.orgA));
    expect(stored).toHaveLength(0);
  });

  runDb("a stored report naming another organization's group is refused at the scheduled run (system scope)", async () => {
    const f = await seedTwoPartners();
    const [memberB] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const groupOfB = await group({ orgId: f.p1.orgB, name: 'Org B group' });
    await members(groupOfB, [{ deviceId: memberB!, orgId: f.p1.orgB }]);
    const user = await orgCaller(f.p1.id, f.p1.orgA);
    const created = await user.request('POST', '', {
      name: 'Nightly', type: 'device_inventory', schedule: 'daily', format: 'csv',
      config: { emailRecipients: ['ops@example.com'] },
    });
    expect(created.status).toBe(201);
    const reportId = (await created.json() as { id: string }).id;
    // Written by other means: the save path would have refused it.
    await getTestDb().update(reports)
      .set({ config: { filters: { groupIds: [groupOfB] }, emailRecipients: ['ops@example.com'] } })
      .where(eq(reports.id, reportId));

    emailProbe.calls = 0;
    await runScheduled(reportId);
    expect(await runsOf(reportId)).toEqual([expect.objectContaining({ status: 'failed', errorMessage: 'scope_group_unavailable', result: null })]);
    expect(emailProbe.calls).toBe(0);
  });

  runDb('a site-restricted caller: a group at an allowed site is clamped to the allowed sites; an org-wide group is refused', async () => {
    const f = await seedTwoPartners();
    const [atA1, atA2] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2 },
    ]);
    const siteGroup = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'Front desk' });
    // A member at another site (a group's members are not bound to its site).
    await members(siteGroup, [{ deviceId: atA1!, orgId: f.p1.orgA }, { deviceId: atA2!, orgId: f.p1.orgA }]);
    const orgWide = await group({ orgId: f.p1.orgA, name: 'Whole org' });
    await members(orgWide, [{ deviceId: atA1!, orgId: f.p1.orgA }, { deviceId: atA2!, orgId: f.p1.orgA }]);
    const restricted = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);

    expect((await adHocDeviceIds(restricted, [siteGroup])).ids).toEqual([atA1]);

    const created = await restricted.request('POST', '', {
      name: 'Whole org', type: 'device_inventory', config: { filters: { groupIds: [orgWide] } },
    });
    expect(created.status).toBe(400);
    expect(await created.json()).toMatchObject({ error: 'report_group_unavailable' });
    const generated = await restricted.request('POST', '/generate', {
      type: 'device_inventory', config: { filters: { groupIds: [orgWide] } },
    });
    expect(generated.status).toBe(409);
  });

  runDb('a group deleted after the report was scheduled: the next run fails with the reason, no rows, no email', async () => {
    const f = await seedTwoPartners();
    const [member] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const g = await group({ orgId: f.p1.orgA, name: 'Kiosks' });
    await members(g, [{ deviceId: member!, orgId: f.p1.orgA }]);
    const user = await orgCaller(f.p1.id, f.p1.orgA);
    const created = await user.request('POST', '', {
      name: 'Nightly kiosks', type: 'device_inventory', schedule: 'daily', format: 'csv',
      config: { filters: { groupIds: [g] }, emailRecipients: ['ops@example.com'] },
    });
    if (created.status !== 201) throw new Error(`create: ${created.status} ${await created.text()}`);
    const reportId = (await created.json() as { id: string }).id;

    // Positive control: the same run completes while the group exists.
    emailProbe.calls = 0;
    await runScheduled(reportId);
    const [completed] = await runsOf(reportId);
    expect(completed).toMatchObject({ status: 'completed' });
    expect((completed!.result as { rows: Array<{ deviceId: string }>; deviceGroups: Array<{ id: string }> }).rows.map((r) => r.deviceId)).toEqual([member]);
    expect((completed!.result as { deviceGroups: Array<{ id: string }> }).deviceGroups).toEqual([expect.objectContaining({ id: g })]);
    expect(emailProbe.calls).toBe(1);

    // Memberships first, as the group delete route removes them with the group.
    await getTestDb().delete(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, g));
    await getTestDb().delete(deviceGroups).where(eq(deviceGroups.id, g));
    emailProbe.calls = 0;
    await runScheduled(reportId);
    const runs = await runsOf(reportId);
    const failed = runs.find((run) => run.status === 'failed');
    expect(failed).toMatchObject({ errorMessage: 'scope_group_unavailable', result: null });
    expect(runs).toHaveLength(2);
    expect(emailProbe.calls).toBe(0);
  });

  runDb("a series over two organizations with a partner-wide group: each child reports its own organization's members", async () => {
    const f = await seedTwoPartners();
    const [memberA] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [memberB] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const wide = await group({ orgId: null, partnerId: f.p1.id, name: 'All laptops' });
    await members(wide, [{ deviceId: memberA!, orgId: f.p1.orgA }, { deviceId: memberB!, orgId: f.p1.orgB }]);
    const orgGroup = await group({ orgId: f.p1.orgA, name: 'Org A only' });
    const partner = await partnerCaller(f.p1.id);
    const seriesBody = (groupId: string) => ({
      name: `Laptops ${randomUUID().slice(0, 6)}`, type: 'device_inventory', schedule: 'monthly', format: 'csv',
      targetMode: 'selected', orgIds: [f.p1.orgA, f.p1.orgB], config: { filters: { groupIds: [groupId] } },
    });

    const refused = await partner.request('POST', '/series', seriesBody(orgGroup));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'series_config_org_specific', key: 'filters.groupIds' });
    expect(await getTestDb().select({ id: reportSeries.id }).from(reportSeries)).toHaveLength(0);

    const created = await partner.request('POST', '/series', seriesBody(wide));
    if (created.status !== 201) throw new Error(`series create: ${created.status} ${await created.text()}`);
    const seriesId = (await created.json() as { series: { id: string } }).series.id;

    const children = await getTestDb()
      .select({ id: reports.id, orgId: reports.orgId })
      .from(reports)
      .where(eq(reports.seriesId, seriesId));
    expect(children.map((child) => child.orgId).sort()).toEqual([f.p1.orgA, f.p1.orgB].sort());

    for (const child of children) {
      await runScheduled(child.id);
      const [run] = await runsOf(child.id);
      expect(run).toMatchObject({ status: 'completed' });
      const ids = (run!.result as { rows: Array<{ deviceId: string }> }).rows.map((row) => row.deviceId);
      expect(ids).toEqual([child.orgId === f.p1.orgA ? memberA : memberB]);
    }
  });
});
