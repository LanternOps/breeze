import './setup';

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { softwareRemovalTitleKey, type SoftwareRemovalPreview, type SoftwareRemovalRunResult, type SoftwareRemovalSummary } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configPolicyMaintenanceSettings, configurationPolicies,
  deviceCommands, devices, organizationUsers, softwareComplianceStatus, softwareInventory, softwarePolicies, softwareRemovalRunTargets,
} from '../../db/schema';
import { deviceRoutes } from '../../routes/devices';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { clearPermissionCache } from '../../services/permissions';
import '../../services/softwareUninstallClaimHold';
import { createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { listQuery } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

/**
 * #14841: a person's removal replaces an automatic uninstall of the same title
 * that is queued and held by a maintenance window. Real routes, bearer auth,
 * breeze_app under RLS, and the heartbeat's own claim for the race.
 */

const permissions = [
  { resource: 'devices', action: 'execute' },
  { resource: 'devices', action: 'read' },
];

function call(env: TestEnvironment, path: string, body: unknown) {
  return new Hono().route('/software-inventory', softwareInventoryRemovalRoutes).request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function ok<T>(res: Response): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as T;
}

/** A window that opened an hour ago and suppresses automations, assigned to `target`. */
async function openWindow(orgId: string, level: 'organization' | 'site' | 'device', targetId: string, suppressAutomations = true): Promise<string> {
  const pg = getTestDb();
  const [policy] = await pg.insert(configurationPolicies).values({
    orgId, name: `Window ${randomUUID().slice(0, 8)}`, status: 'active',
  }).returning({ id: configurationPolicies.id });
  const [link] = await pg.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'maintenance' })
    .returning({ id: configPolicyFeatureLinks.id });
  const [settings] = await pg.insert(configPolicyMaintenanceSettings).values({
    featureLinkId: link!.id, recurrence: 'once', durationHours: 4, timezone: 'UTC', suppressAutomations,
    windowStart: new Date(Date.now() - 3600_000).toISOString().slice(0, 19),
  }).returning({ id: configPolicyMaintenanceSettings.id });
  await pg.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: 0 });
  return settings!.id;
}

async function seed() {
  const sfx = randomUUID().slice(0, 8);
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: permissions, sessionWithSecondFactor: true });
  const orgId = env.organization.id;
  const siteB = (await createSite({ orgId, name: `Held site B ${sfx}` })).id;
  const title = `Held App ${sfx}`;
  const [policy] = await getTestDb().insert(softwarePolicies).values({
    orgId, name: `Blocklist ${sfx}`, mode: 'blocklist', isActive: true, enforceMode: true,
    rules: { software: [{ name: title, autoRemove: true }] },
  }).returning({ id: softwarePolicies.id });
  const device = async (siteId: string, label: string): Promise<{ id: string; agentId: string }> => {
    const agentId = `held-${randomUUID()}`;
    const [row] = await getTestDb().insert(devices).values({
      orgId, siteId, agentId, hostname: `${label}-${sfx}`,
      osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0', status: 'online',
    }).returning({ id: devices.id });
    await getTestDb().insert(softwareInventory).values({ orgId, deviceId: row!.id, name: title, vendor: 'Example', version: '1.0' });
    return { id: row!.id, agentId };
  };
  /** What the remediation worker leaves: the command and its compliance row, with one attempt counted. */
  const automatic = async (deviceId: string, status: 'pending' | 'sent' = 'pending') => {
    const [row] = await getTestDb().insert(softwareComplianceStatus).values({
      deviceId, policyId: policy!.id, status: 'violation', lastChecked: new Date(),
      remediationStatus: 'pending', uninstallRemediationAttempts: 1,
      violations: [{ type: 'unauthorized', software: { name: title, version: '1.0' } }] as never,
    }).returning({ id: softwareComplianceStatus.id });
    const [command] = await getTestDb().insert(deviceCommands).values({
      deviceId, type: 'software_uninstall', status, submittedOrgId: orgId,
      payload: { name: title, version: '1.0', policyId: policy!.id, complianceStatusId: row!.id, source: 'software_policy' },
    }).returning({ id: deviceCommands.id });
    return { commandId: command!.id, complianceId: row!.id };
  };
  return { env, orgId, siteA: env.site.id, siteB, title, device, automatic, policyId: policy!.id };
}

type Seed = Awaited<ReturnType<typeof seed>>;
const names = (f: Seed) => ({ name: f.title, vendor: 'Example', orgId: f.orgId });
const remove = (f: Seed, deviceIds: string[]) => call(f.env, '/remove', { ...names(f), deviceIds });
const preview = async (f: Seed) => ok<SoftwareRemovalPreview>(await call(f.env, '/remove/preview', names(f)));
const commandsOf = (deviceId: string) => getTestDb().select().from(deviceCommands)
  .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'software_uninstall')));
const compliance = async (id: string) =>
  (await getTestDb().select().from(softwareComplianceStatus).where(eq(softwareComplianceStatus.id, id)))[0]!;
const sources = (rows: Array<{ payload: unknown }>) => rows.map((r) => (r.payload as { source?: string } | null)?.source);

async function setSites(env: TestEnvironment, siteIds: string[]): Promise<void> {
  await getTestDb().update(organizationUsers).set({ siteIds })
    .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  await clearPermissionCache(env.user.id);
}

/** The heartbeat's claim, as the device's current install. */
const claim = (d: { id: string; agentId: string }) => withSystemDbAccessContext(async () => {
  const [row] = await db.select({ installIncarnation: devices.installIncarnation }).from(devices).where(eq(devices.id, d.id));
  return claimPendingCommandsForDevice({ deviceId: d.id, agentId: d.agentId, installIncarnation: row!.installIncarnation } as never);
});

describe("a person's removal and a held automatic uninstall (#14841)", () => {
  it('replaces the held one: cancelled with a reason, no failed attempt, the removal queued', async () => {
    const f = await seed();
    const d = await f.device(f.siteA, 'held');
    const held = await f.automatic(d.id);
    // Two attempts, and no violation naming the title: the removal's own reset
    // of the counter leaves this row alone, so what changes it is the cancel.
    await getTestDb().update(softwareComplianceStatus).set({ uninstallRemediationAttempts: 2, violations: [] as never })
      .where(eq(softwareComplianceStatus.id, held.complianceId));
    await openWindow(f.orgId, 'organization', f.orgId);
    // The claim path holds it.
    expect(await claim(d)).toEqual([]);

    const shown = await preview(f);
    expect(shown.orgs[0]).toMatchObject({ deviceIds: [d.id], replacesWaiting: 1, skipped: {} });

    const result = await ok<SoftwareRemovalRunResult>(await remove(f, [d.id]));
    expect(result.runs).toEqual([expect.objectContaining({ queued: 1, skipped: 0, failed: 0, replaced: 1 })]);

    const rows = await commandsOf(d.id);
    const old = rows.find((r) => r.id === held.commandId)!;
    expect(old.status).toBe('cancelled');
    expect(old.result).toMatchObject({ status: 'cancelled', error: 'Replaced by a removal a person started' });
    const open = rows.filter((r) => ['pending', 'sent'].includes(r.status));
    expect(sources(open)).toEqual(['software_inventory']);
    expect(open[0]!.createdBy).toBe(f.env.user.id);
    const [target] = await getTestDb().select().from(softwareRemovalRunTargets).where(eq(softwareRemovalRunTargets.runId, result.runs[0]!.runId));
    expect(target).toMatchObject({ status: 'queued', deviceCommandId: open[0]!.id });

    const row = await compliance(held.complianceId);
    expect(row).toMatchObject({ remediationStatus: 'none', uninstallRemediationAttempts: 1 });
    expect(row.remediationErrors ?? []).toEqual([]);
  });

  it('an automatic uninstall that no window holds, or that was sent, still counts as already being removed', async () => {
    const f = await seed();
    const [sent, free, patching] = [await f.device(f.siteA, 'sent'), await f.device(f.siteB, 'free'), await f.device(f.siteB, 'patching')];
    const seeded = [await f.automatic(sent.id, 'sent'), await f.automatic(free.id), await f.automatic(patching.id)];
    await openWindow(f.orgId, 'device', sent.id);
    await openWindow(f.orgId, 'device', patching.id, false);

    const shown = await preview(f);
    expect(shown.orgs[0]).toMatchObject({ deviceIds: [], replacesWaiting: 0, skipped: { already_queued: 3 } });
    const result = await ok<SoftwareRemovalRunResult>(await remove(f, [sent.id, free.id, patching.id]));
    expect(result.runs[0]).toMatchObject({ queued: 0, skipped: 3, replaced: 0 });
    for (const [i, d] of [sent, free, patching].entries()) {
      expect((await commandsOf(d.id)).map((r) => [r.id, r.status])).toEqual([[seeded[i]!.commandId, i === 0 ? 'sent' : 'pending']]);
    }
  });

  it("a person's own queued uninstall is never replaced, also beside a held automatic one", async () => {
    const f = await seed();
    const d = await f.device(f.siteA, 'both');
    const held = await f.automatic(d.id);
    await openWindow(f.orgId, 'organization', f.orgId);
    await getTestDb().insert(deviceCommands).values({
      deviceId: d.id, type: 'software_uninstall', status: 'pending', submittedOrgId: f.orgId, createdBy: f.env.user.id,
      payload: { name: f.title, version: '1.0', source: 'device_software_tab' },
    });
    const result = await ok<SoftwareRemovalRunResult>(await remove(f, [d.id]));
    expect(result.runs[0]).toMatchObject({ queued: 0, skipped: 1, replaced: 0 });
    expect((await commandsOf(d.id)).map((r) => r.status)).toEqual(['pending', 'pending']);
    expect(await compliance(held.complianceId)).toMatchObject({ remediationStatus: 'pending', uninstallRemediationAttempts: 1 });
  });

  it('a removal that cannot queue on the device leaves the held uninstall in place', async () => {
    const f = await seed();
    const d = await f.device(f.siteA, 'refused');
    const held = await f.automatic(d.id);
    await openWindow(f.orgId, 'organization', f.orgId);
    const { createRemovalRuns } = await import('../../services/softwareRemoval/run');
    const result = await withSystemDbAccessContext(() => createRemovalRuns({
      scope: { orgCondition: eq(devices.orgId, f.orgId), allowedSiteIds: null, orgWideGovernance: true },
      title: { name: f.title, vendor: 'Example' }, deviceIds: [d.id], userId: f.env.user.id,
      queue: (async () => ({ error: 'Refused' })) as never,
    }));
    expect(result).toMatchObject({ ok: true, runs: [{ queued: 0, failed: 1, replaced: 0 }] });
    expect((await commandsOf(d.id)).map((r) => [r.id, r.status])).toEqual([[held.commandId, 'pending']]);
    expect(await compliance(held.complianceId)).toMatchObject({ remediationStatus: 'pending' });
  });

  it("a caller limited to a site sees and replaces only that site's held uninstalls", async () => {
    const f = await seed();
    const [a, b] = [await f.device(f.siteA, 'site-a'), await f.device(f.siteB, 'site-b')];
    await f.automatic(a.id);
    const heldB = await f.automatic(b.id);
    await openWindow(f.orgId, 'organization', f.orgId);
    await setSites(f.env, [f.siteA]);

    expect((await preview(f)).orgs[0]).toMatchObject({ deviceIds: [a.id], replacesWaiting: 1 });
    expect((await remove(f, [a.id, b.id])).status).toBe(403);
    const result = await ok<SoftwareRemovalRunResult>(await remove(f, [a.id]));
    expect(result.runs[0]).toMatchObject({ queued: 1, replaced: 1 });
    expect((await commandsOf(b.id)).map((r) => [r.id, r.status])).toEqual([[heldB.commandId, 'pending']]);
  });

  it('the row, the drawer and its filter say it waits for the window, and until when', async () => {
    const f = await seed();
    const [waiting, queued] = [await f.device(f.siteA, 'waiting'), await f.device(f.siteB, 'queued')];
    await f.automatic(waiting.id);
    await f.automatic(queued.id);
    const settingsId = await openWindow(f.orgId, 'site', f.siteA);

    const read = async () => (await ok<{ data: SoftwareRemovalSummary }>(await call(f.env, '/removals/summary', {
      orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }],
    }))).data[softwareRemovalTitleKey(f.title, 'Example')]!;
    const summary = await read();
    expect(summary.automatic).toEqual({ waiting: 1, queued: 1 });
    const until = Date.parse(summary.automaticWaitingUntil!);
    expect(Math.abs(until - (Date.now() + 3 * 3600_000))).toBeLessThan(120_000);

    const list = async (filter?: unknown) => {
      const res = await new Hono().route('/devices', deviceRoutes).request('/devices/query', {
        method: 'POST',
        headers: { Authorization: `Bearer ${f.env.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(listQuery({
          include: [{ name: 'softwareRemoval', args: { name: f.title, vendor: 'Example' } }],
          ...(filter ? { filter } : {}),
        })),
      });
      const { data } = await ok<{ data: Array<{ id: string; projections: { softwareRemoval: { automatic: string | null; automaticUntil: string | null } } }> }>(res);
      return new Map(data.map((r) => [r.id, r.projections.softwareRemoval]));
    };
    const rows = await list();
    expect(rows.get(waiting.id)!.automatic).toBe('waiting');
    expect(Math.abs(Date.parse(rows.get(waiting.id)!.automaticUntil!) - until)).toBeLessThan(120_000);
    expect(rows.get(queued.id)).toMatchObject({ automatic: 'queued', automaticUntil: null });
    const only = async (state: string) =>
      [...(await list({ operator: 'AND', conditions: [{ field: 'softwareRemoval.automatic', operator: 'in', value: [state] }] })).keys()];
    expect(await only('waiting')).toEqual([waiting.id]);
    expect(await only('queued')).toEqual([queued.id]);

    // The window no longer suppresses automations: both are plain queued.
    await getTestDb().update(configPolicyMaintenanceSettings).set({ suppressAutomations: false }).where(eq(configPolicyMaintenanceSettings.id, settingsId));
    expect((await read()).automatic).toEqual({ queued: 2 });
    expect((await list()).get(waiting.id)).toMatchObject({ automatic: 'queued', automaticUntil: null });
  });
});

describe('the replacement and a claim race on two connections (#14841)', () => {
  /** Resolves once another backend waits for a lock while it reads or writes `table`. */
  const someoneWaits = async (table = 'device_commands') => {
    for (let i = 0; i < 200; i += 1) {
      const rows = (await getTestDb().execute(sql`
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query ILIKE ${`%${table}%`}`)) as unknown as unknown[];
      if (rows.length > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('nobody waited for a row lock');
  };

  it('the claim first: the removal waits for it, then counts the device as already being removed', async () => {
    const f = await seed();
    const d = await f.device(f.siteA, 'claim-first');
    const held = await f.automatic(d.id);
    const settingsId = await openWindow(f.orgId, 'organization', f.orgId);

    let removal: Promise<Response> | undefined;
    // The claiming transaction sees the window closed, the removal still sees it open.
    const claimed = await withSystemDbAccessContext(async () => {
      await db.update(configPolicyMaintenanceSettings).set({ suppressAutomations: false }).where(eq(configPolicyMaintenanceSettings.id, settingsId));
      const rows = await claim(d);
      // Outside this context, so the request opens its own connection.
      removal = runOutsideDbContext(async () => remove(f, [d.id]));
      await someoneWaits();
      return rows;
    });
    expect(claimed.map((r) => r.id)).toEqual([held.commandId]);
    const result = await ok<SoftwareRemovalRunResult>(await removal!);
    expect(result.runs[0]).toMatchObject({ queued: 0, skipped: 1, replaced: 0 });
    expect((await commandsOf(d.id)).map((r) => [r.id, r.status])).toEqual([[held.commandId, 'sent']]);
  });

  it('the removal first: no claim takes the held one, and afterwards only the person\'s is claimed', async () => {
    const f = await seed();
    const d = await f.device(f.siteA, 'removal-first');
    const held = await f.automatic(d.id);
    const settingsId = await openWindow(f.orgId, 'organization', f.orgId);
    const { createRemovalRuns } = await import('../../services/softwareRemoval/run');
    const { queueCommandForExecution } = await import('../../services/commandQueue');

    let during: unknown[] | undefined;
    await withSystemDbAccessContext(() => createRemovalRuns({
      scope: { orgCondition: eq(devices.orgId, f.orgId), allowedSiteIds: null, orgWideGovernance: true },
      title: { name: f.title, vendor: 'Example' }, deviceIds: [d.id], userId: f.env.user.id,
      queue: async (...args) => {
        // The window ends while the removal is still open, and a heartbeat claims on its own connection.
        await getTestDb().update(configPolicyMaintenanceSettings).set({ suppressAutomations: false }).where(eq(configPolicyMaintenanceSettings.id, settingsId));
        during = await runOutsideDbContext(() => claim(d));
        return queueCommandForExecution(...args);
      },
    }));
    expect(during).toEqual([]);
    // The push after the commit may hold the row for a moment; a heartbeat simply asks again.
    let after: Awaited<ReturnType<typeof claim>> = [];
    await expect.poll(async () => (after = await claim(d)).length, { timeout: 5000 }).toBe(1);
    expect(sources(after)).toEqual(['software_inventory']);
    expect((await commandsOf(d.id)).find((r) => r.id === held.commandId)!.status).toBe('cancelled');
  });

  it('a transaction that locked the device first and then its commands, as an organization move does, does not deadlock with a removal', async () => {
    const f = await seed();
    const d = await f.device(f.siteA, 'device-lock');
    const held = await f.automatic(d.id);
    await openWindow(f.orgId, 'organization', f.orgId);
    let removal: Promise<Response> | undefined;
    await withSystemDbAccessContext(async () => {
      await db.select({ id: devices.id }).from(devices).where(eq(devices.id, d.id)).for('update');
      removal = runOutsideDbContext(async () => remove(f, [d.id]));
      // At the device row, wherever the removal first asks for it.
      await someoneWaits('device');
      await db.update(deviceCommands).set({ status: 'cancelled', completedAt: new Date() }).where(eq(deviceCommands.id, held.commandId));
    });
    const result = await ok<SoftwareRemovalRunResult>(await removal!);
    // The other transaction cancelled it first, so there was nothing left to replace.
    expect(result.runs[0]).toMatchObject({ queued: 1, replaced: 0 });
  });

  it('two removals at once: one replaces the held uninstall, the other finds the first', async () => {
    const f = await seed();
    const d = await f.device(f.siteA, 'twice');
    await f.automatic(d.id);
    await openWindow(f.orgId, 'organization', f.orgId);
    const results = await Promise.all([remove(f, [d.id]), remove(f, [d.id])].map(async (r) => ok<SoftwareRemovalRunResult>(await r)));
    expect(results.map((r) => r.runs[0]!.replaced).sort()).toEqual([0, 1]);
    const open = (await commandsOf(d.id)).filter((r) => ['pending', 'sent'].includes(r.status));
    expect(sources(open)).toEqual(['software_inventory']);
  });
});
