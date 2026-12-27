import './setup';

import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  pushes: [] as Array<{ agentId: string; commandId: string; committed: boolean }>,
  /** Whether another connection sees the pushed command: only then has its transaction committed. */
  committed: async (_id: string): Promise<boolean> => false,
  recording: false,
  statements: [] as string[],
  uninstallTargets: [] as string[],
}));

vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (...args: unknown[]) => {
    const options = (typeof args[0] === 'string' ? args[1] : args[0]) as { connection?: { application_name?: string } } | undefined;
    if (options?.connection?.application_name !== 'breeze-api') return original(...args);
    const instrumented = { ...options, debug: (_connection: number, query: string) => { if (h.recording) h.statements.push(query); } };
    return typeof args[0] === 'string' ? original(args[0], instrumented) : original(instrumented);
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});
vi.mock('../../db', async (importOriginal) =>
  (await import('./softwareRemovalPushes.fixtures')).trackPushes(await importOriginal()));
vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentCommandRelay')>()),
  dispatchCommandToAgent: async (agentId: string, frame: { id: string }) => {
    h.pushes.push({ agentId, commandId: frame.id, committed: await h.committed(frame.id) });
    return { status: 'sent' };
  },
}));
// Two BullMQ hand-offs: the pass and the job are run directly instead.
vi.mock('../../jobs/softwareRemediationWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareRemediationWorker')>()),
  scheduleSoftwareRemediation: vi.fn(async (_policyId: string, deviceIds: string[]) => {
    h.uninstallTargets.push(...deviceIds);
    return deviceIds.length;
  }),
}));
vi.mock('../../jobs/softwareComplianceWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareComplianceWorker')>()),
  scheduleSoftwareComplianceCheck: vi.fn(async () => 'job-1'),
}));

import type { KeepRemovingResult, SoftwareRemovalRunResult } from '@breeze/shared';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configurationPolicies, deviceCommands, deviceGroupMemberships, deviceGroups, devices, softwareComplianceStatus, softwareInventory, softwarePolicies,
  softwareRemovalRuns, softwareRemovalRunTargets,
} from '../../db/schema';
import { processCheckPolicy } from '../../jobs/softwareComplianceWorker';
import { processRemediateDevice } from '../../jobs/softwareRemediationWorker';
import { queueCommandForExecution } from '../../services/commandQueue';
import { checkDeviceMaintenanceWindow } from '../../services/featureConfigResolver';
import { checkDeviceMaintenanceWindows } from '../../services/maintenanceWindowBatch';
import { buildRemovalPreview } from '../../services/softwareRemoval/preview';
import { createRemovalRuns, type QueueFn } from '../../services/softwareRemoval/run';
import { createOrganization, createSite } from './db-utils';
import { getTestDb } from './setup';
import { call, commandsOf, compliance, names, ok, openWindow, seed, sources, type Seed } from './softwareRemovalHeld.fixtures';
import { forgetPushes, pushesSettled } from './softwareRemovalPushes.fixtures';

/** What a removal does to other transactions, to the agent and to later passes (#14841, second review). */

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  h.pushes.length = 0;
  h.uninstallTargets.length = 0;
  h.committed = async (id) => (await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands).where(eq(deviceCommands.id, id))).length === 1;
});

// A removal answers before its push. Wait for it, so it does not arrive in the
// next test, whose reset has already deleted the rows it is about.
afterEach(pushesSettled);

/** The pushes to these devices: one that another test caused is not this test's to judge. */
const pushesTo = (...targets: Array<{ agentId: string }>) => h.pushes.filter((p) => targets.some((d) => d.agentId === p.agentId));

/** The service call behind the route, for `title`, in the caller's context. */
const createRuns = (f: Seed, deviceIds: string[], over: { title?: string; queue?: QueueFn } = {}) => createRemovalRuns({
  scope: { orgCondition: eq(devices.orgId, f.orgId), allowedSiteIds: null, orgWideGovernance: true },
  title: { name: over.title ?? f.title, vendor: 'Example' }, deviceIds, userId: f.env.user.id,
  ...(over.queue ? { queue: over.queue } : {}),
});

/** Ids that sort by `n`, so a test decides in which order rows are met. */
const ordered = (n: number) => `${String(n).padStart(8, '0')}${randomUUID().slice(8)}`;

/** A second title under the same policy: on each device, its queued automatic uninstall names the same compliance row, queued in the order given. */
async function secondTitle(f: Seed, onDevices: Array<{ deviceId: string; complianceId: string }>): Promise<string> {
  const title = `Second ${randomUUID().slice(0, 8)}`;
  for (const [i, { deviceId, complianceId }] of onDevices.entries()) {
    await getTestDb().insert(softwareInventory).values({ orgId: f.orgId, deviceId, name: title, vendor: 'Example', version: '1.0' });
    await getTestDb().insert(deviceCommands).values({
      id: ordered(500 + i), deviceId, type: 'software_uninstall', status: 'pending', submittedOrgId: f.orgId,
      payload: { name: title, version: '1.0', policyId: f.policyId, complianceStatusId: complianceId, source: 'software_policy' },
    });
  }
  return title;
}

describe('a removal pushes only what it committed', () => {
  it('every uninstall is pushed after the commit, on a device with a held one and on one without', async () => {
    const f = await seed();
    const [held, plain] = [await f.device(f.siteA, 'held'), await f.device(f.siteA, 'plain')];
    await f.automatic(held.id);
    await openWindow(f.orgId, 'organization', f.orgId);
    const result = await ok<SoftwareRemovalRunResult>(await call(f.env, '/remove', { ...names(f), deviceIds: [held.id, plain.id] }));
    expect(result.runs[0]).toMatchObject({ queued: 2, replaced: 1 });
    await expect.poll(() => pushesTo(held, plain).length, { timeout: 5000 }).toBe(2);
    expect(pushesTo(held, plain).map((p) => p.agentId).sort()).toEqual([held.agentId, plain.agentId].sort());
    expect(pushesTo(held, plain).map((p) => p.committed)).toEqual([true, true]);
  });

  it('a rollback leaves nothing pushed, nothing queued and the held uninstall in place', async () => {
    const f = await seed();
    const [held, plain] = [await f.device(f.siteA, 'held'), await f.device(f.siteA, 'plain')];
    const automatic = await f.automatic(held.id);
    await openWindow(f.orgId, 'organization', f.orgId);
    await expect(asSystem(async () => {
      expect(await createRuns(f, [held.id, plain.id])).toMatchObject({ ok: true, runs: [{ queued: 2, replaced: 1 }] });
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    forgetPushes();
    await wait(500);
    expect(pushesTo(held, plain)).toEqual([]);
    expect(await commandsOf(plain.id)).toEqual([]);
    expect((await commandsOf(held.id)).map((c) => [c.id, c.status])).toEqual([[automatic.commandId, 'pending']]);
  });
});

describe('two removals under one policy do not deadlock on its compliance rows', () => {
  it('a removal waits for the first row holding none of the others', async () => {
    const f = await seed();
    // The first row belongs to a command in the middle: a cancel that settles
    // row by row, in whichever direction it scans, takes another one before it.
    const order = [4, 6, 2, 1, 3, 5];
    const list: Array<Awaited<ReturnType<Seed['device']>>> = [];
    const rowIds = order.map((n) => ordered(n));
    for (const [i, id] of rowIds.entries()) {
      const d = await f.device(f.siteA, `d${i}`);
      list.push(d);
      await f.automatic(d.id, 'pending', { complianceId: id, commandId: ordered(i) });
    }
    const [first, ...others] = [...rowIds].sort();
    await openWindow(f.orgId, 'organization', f.orgId);
    let removal: Promise<unknown> | undefined;
    await asSystem(async () => {
      const lock = (ids: string[]) => db.select({ id: softwareComplianceStatus.id }).from(softwareComplianceStatus)
        .where(inArray(softwareComplianceStatus.id, ids)).orderBy(softwareComplianceStatus.id).for('update');
      await lock([first!]);
      removal = asSystem(() => createRuns(f, list.map((d) => d.id)));
      removal.catch(() => {});
      await expect.poll(async () => ((await getTestDb().execute(sql`
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query ILIKE '%software_compliance_status%'`)) as unknown as unknown[]).length, { timeout: 8000 }).toBe(1);
      const free = await getTestDb().select({ id: softwareComplianceStatus.id }).from(softwareComplianceStatus)
        .where(inArray(softwareComplianceStatus.id, others)).for('update', { skipLocked: true });
      expect(free).toHaveLength(others.length);
      // So this transaction gets the others, and the removal goes on after it.
      await lock(others);
    });
    expect(await removal!).toMatchObject({ ok: true, runs: [{ queued: 6, replaced: 6 }] });
  });

  it('two people removing two titles from the same devices at once both succeed', async () => {
    const f = await seed();
    const list = [];
    for (let i = 0; i < 12; i += 1) list.push(await f.device(f.siteA, `d${i}`));
    const rows = [];
    for (const [i, d] of list.entries()) {
      rows.push({ deviceId: d.id, complianceId: (await f.automatic(d.id, 'pending', { complianceId: ordered(i), commandId: ordered(i) })).complianceId });
    }
    // The second title's commands were queued in the opposite device order.
    const second = await secondTitle(f, [...rows].reverse());
    await openWindow(f.orgId, 'organization', f.orgId);

    // Both have queued every uninstall before either cancels.
    let ready = 0;
    let bothReady = () => {};
    const together = new Promise<void>((resolve) => { bothReady = resolve; });
    const meet = (): QueueFn => {
      let mine = 0;
      return async (...args) => {
        const out = await queueCommandForExecution(...args);
        mine += 1;
        if (mine === 12) {
          ready += 1;
          if (ready === 2) bothReady();
          await together;
        }
        return out;
      };
    };
    const ids = list.map((d) => d.id);
    const results = await Promise.all([asSystem(() => createRuns(f, ids, { queue: meet() })), asSystem(() => createRuns(f, ids, { title: second, queue: meet() }))]);
    for (const r of results) expect(r).toMatchObject({ ok: true, runs: [{ queued: 12, replaced: 12, failed: 0 }] });
    for (const row of rows) expect(await compliance(row.complianceId)).toMatchObject({ remediationStatus: 'none' });
  });
});

describe('a removal waits only for compliance rows it writes', () => {
  it('another transaction holds an untouched row that names the title: the removal does not wait for it', async () => {
    const f = await seed();
    const d = await f.device(f.siteA, 'held');
    const own = await f.automatic(d.id);
    await openWindow(f.orgId, 'organization', f.orgId);
    // The same title under another policy, never attempted: what a compliance pass upserts.
    const [other] = await getTestDb().insert(softwarePolicies).values({
      orgId: f.orgId, name: `Other ${randomUUID().slice(0, 8)}`, mode: 'blocklist', isActive: true, rules: { software: [{ name: f.title }] },
    }).returning({ id: softwarePolicies.id });
    const [untouched] = await getTestDb().insert(softwareComplianceStatus).values({
      deviceId: d.id, policyId: other!.id, status: 'violation', lastChecked: new Date(), remediationStatus: 'none', uninstallRemediationAttempts: 0,
      violations: [{ type: 'unauthorized', software: { name: f.title, version: '1.0' } }] as never,
    }).returning({ id: softwareComplianceStatus.id });

    let removal: Promise<unknown> | undefined;
    const first = await asSystem(async () => {
      await db.select({ id: softwareComplianceStatus.id }).from(softwareComplianceStatus).where(eq(softwareComplianceStatus.id, untouched!.id)).for('update');
      removal = asSystem(() => createRuns(f, [d.id]));
      removal.catch(() => {});
      return Promise.race([removal, wait(5000).then(() => 'still waiting')]);
    });
    await removal;
    expect(first).toMatchObject({ ok: true, runs: [{ queued: 1, replaced: 1 }] });
    expect(await compliance(own.complianceId)).toMatchObject({ remediationStatus: 'none', uninstallRemediationAttempts: 0 });
  });
});

describe('a push that is refused after the commit', () => {
  it('settles the command, the target and the run, and leaves the compliance row free', async () => {
    const f = await seed();
    const d = await f.device(f.siteA, 'refused');
    const held = await f.automatic(d.id);
    await openWindow(f.orgId, 'organization', f.orgId);
    const result = await asSystem(async () => {
      const created = await createRemovalRuns({
        scope: { orgCondition: eq(devices.orgId, f.orgId), allowedSiteIds: null, orgWideGovernance: true },
        title: { name: f.title, vendor: 'Example' }, deviceIds: [d.id], userId: f.env.user.id,
      });
      // Committed with the removal: the claim behind the push refuses a device that is retired.
      await db.update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, d.id));
      return created;
    });
    // The first answer is given before the push.
    expect(result).toMatchObject({ ok: true, runs: [{ queued: 1, replaced: 1, failed: 0 }] });
    const runId = (result as { runs: Array<{ runId: string }> }).runs[0]!.runId;
    const target = async () => (await getTestDb().select().from(softwareRemovalRunTargets).where(eq(softwareRemovalRunTargets.runId, runId)))[0]!;
    await expect.poll(async () => (await target()).status, { timeout: 5000 }).toBe('cancelled');
    expect((await getTestDb().select().from(softwareRemovalRuns).where(eq(softwareRemovalRuns.id, runId)))[0]).toMatchObject({ status: 'completed', devicesCancelled: 1 });
    await pushesSettled();
    expect(pushesTo(d)).toEqual([]);
    expect((await commandsOf(d.id)).map((c) => c.status)).toEqual(['cancelled', 'cancelled']);
    expect(await compliance(held.complianceId)).toMatchObject({ remediationStatus: 'none', uninstallRemediationAttempts: 0 });
  });
});

describe('the windows of many held devices are read in batches', () => {
  /** `count` devices of a static group with a held uninstall each; the window is the group's. */
  async function heldDevices(count: number): Promise<{ f: Seed; ids: string[] }> {
    const f = await seed();
    const pg = getTestDb();
    const rows = await pg.insert(devices).values(Array.from({ length: count }, (_, i) => ({
      orgId: f.orgId, siteId: f.siteA, agentId: `many-${randomUUID()}`, hostname: `many-${i}`,
      osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0', status: 'online' as const,
    }))).returning({ id: devices.id });
    const ids = rows.map((r) => r.id);
    await pg.insert(softwareInventory).values(ids.map((deviceId) => ({ orgId: f.orgId, deviceId, name: f.title, vendor: 'Example', version: '1.0' })));
    await pg.insert(deviceCommands).values(ids.map((deviceId) => ({
      deviceId, type: 'software_uninstall', status: 'pending' as const, submittedOrgId: f.orgId,
      payload: { name: f.title, version: '1.0', policyId: f.policyId, source: 'software_policy' },
    })));
    const [group] = await pg.insert(deviceGroups).values({ orgId: f.orgId, name: `Group ${randomUUID().slice(0, 8)}`, type: 'static' }).returning({ id: deviceGroups.id });
    await pg.insert(deviceGroupMemberships).values(ids.map((deviceId) => ({ deviceId, groupId: group!.id, orgId: f.orgId, addedBy: 'manual' as const })));
    await openWindow(f.orgId, 'device_group', group!.id);
    return { f, ids };
  }

  it('the preview runs the same statements for 10 and for 500 held devices', async () => {
    const count = async (n: number) => {
      const { f } = await heldDevices(n);
      const preview = await asSystem(async () => {
        h.statements.length = 0;
        h.recording = true;
        try {
          return await buildRemovalPreview({
            scope: { orgCondition: eq(devices.orgId, f.orgId), allowedSiteIds: null, orgWideGovernance: true }, title: { name: f.title, vendor: 'Example' },
          });
        } finally {
          h.recording = false;
        }
      });
      expect(preview.orgs[0]).toMatchObject({ totalDevices: n, replacesWaiting: n });
      return h.statements.length;
    };
    const ten = await count(10);
    expect(ten).toBeGreaterThan(0);
    expect(await count(500)).toBe(ten);
    expect(ten).toBeLessThan(25);
  });

  it('answers for each device what the claim path reads for that device alone', async () => {
    const f = await seed();
    const pg = getTestDb();
    const siteC = (await createSite({ orgId: f.orgId, name: `Site C ${randomUUID().slice(0, 8)}` })).id;
    const device = {
      site: await f.device(f.siteB, 'site'), closer: await f.device(f.siteB, 'closer'), member: await f.device(siteC, 'member'),
      unexplained: await f.device(siteC, 'unexplained'), role: await f.device(siteC, 'role'), none: await f.device(f.siteA, 'none'),
    };
    await openWindow(f.orgId, 'site', f.siteB);
    // The closer assignment wins, and it does not suppress automations.
    await openWindow(f.orgId, 'device', device.closer.id, false);
    const [group] = await pg.insert(deviceGroups).values({ orgId: f.orgId, name: `Group ${randomUUID().slice(0, 8)}`, type: 'static' }).returning({ id: deviceGroups.id });
    // One member was not added by hand: the group is refused for that device only.
    await pg.insert(deviceGroupMemberships).values([
      { deviceId: device.member.id, groupId: group!.id, orgId: f.orgId, addedBy: 'manual' },
      { deviceId: device.unexplained.id, groupId: group!.id, orgId: f.orgId, addedBy: 'dynamic_rule' },
    ]);
    await openWindow(f.orgId, 'device_group', group!.id);

    const now = new Date();
    const ids = Object.values(device).map((d) => d.id);
    const { batch, single } = await asSystem(async () => ({
      batch: await checkDeviceMaintenanceWindows(ids, now),
      single: new Map(await ids.reduce(async (all, id) => [...(await all), [id, await checkDeviceMaintenanceWindow(id, now)] as const], Promise.resolve([] as Array<readonly [string, Awaited<ReturnType<typeof checkDeviceMaintenanceWindow>>]>))),
    }));
    for (const [name, d] of Object.entries(device)) expect(batch.get(d.id), name).toEqual(single.get(d.id));
    const suppressed = Object.entries(device).filter(([, d]) => batch.get(d.id)?.active && batch.get(d.id)?.suppressAutomations).map(([name]) => name);
    expect(suppressed).toEqual(['site', 'member']);
  });

  it('gives the claim path\'s answer at every level, for two organizations, in an organization\'s, a partner\'s and the system\'s context', async () => {
    const f = await seed();
    const pg = getTestDb();
    const partnerId = f.env.partner.id;
    const tag = randomUUID().slice(0, 8);
    const orgB = (await createOrganization({ partnerId })).id;
    const orgC = (await createOrganization({ partnerId })).id;
    const addDevice = async (orgId: string, siteId: string, label: string) => (await pg.insert(devices).values({
      orgId, siteId, agentId: `lv-${randomUUID()}`, hostname: `${label}-${tag}`,
      osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0', status: 'online',
    }).returning({ id: devices.id }))[0]!.id;
    const siteOf = async (orgId: string) => (await createSite({ orgId, name: `Site ${randomUUID().slice(0, 8)}` })).id;
    const groupSite = await siteOf(f.orgId);
    const [siteB, siteC] = [await siteOf(orgB), await siteOf(orgC)];
    const ids = {
      organization: await addDevice(f.orgId, f.siteA, 'organization'),
      staticGroup: await addDevice(f.orgId, groupSite, 'static'),
      siteRuleGroup: await addDevice(f.orgId, groupSite, 'siterule'),
      hostnameRuleGroup: await addDevice(f.orgId, groupSite, 'hostrule'),
      otherOrganization: await addDevice(orgB, siteB, 'other'),
      partnerOnly: await addDevice(orgC, siteC, 'partner'),
    };
    // Each window has its own length, so a wrong winner gives another end.
    // Two policies of the organization with one priority: the tie rule decides.
    await openWindow(f.orgId, 'organization', f.orgId, true, { durationHours: 3 });
    await openWindow(f.orgId, 'organization', f.orgId, false, { durationHours: 5 });
    await openWindow(orgB, 'organization', orgB, true, { durationHours: 6 });
    await openWindow('', 'partner', partnerId, true, { partnerId, durationHours: 7 });
    const group = async (type: 'static' | 'dynamic', deviceId: string, durationHours: number, field?: string, value?: string) => {
      const [row] = await pg.insert(deviceGroups).values({
        orgId: f.orgId, name: `Group ${randomUUID().slice(0, 8)}`, type,
        ...(field ? { filterConditions: { operator: 'AND', conditions: [{ field, operator: 'equals', value }] } as never, filterFieldsUsed: [field] } : {}),
      }).returning({ id: deviceGroups.id });
      await pg.insert(deviceGroupMemberships).values({ deviceId, groupId: row!.id, orgId: f.orgId, addedBy: type === 'static' ? 'manual' : 'dynamic_rule' });
      await openWindow(f.orgId, 'device_group', row!.id, true, { durationHours });
    };
    await group('static', ids.staticGroup, 8);
    await group('dynamic', ids.siteRuleGroup, 9, 'siteId', groupSite);
    // A name the device reports itself: such a group may not choose a window.
    await group('dynamic', ids.hostnameRuleGroup, 10, 'hostname', `hostrule-${tag}`);

    const now = new Date();
    const inactive = { active: false, windowEndsAt: null };
    const all = Object.entries(ids);
    const contexts: Record<string, <T>(fn: () => Promise<T>) => Promise<T>> = {
      system: asSystem,
      organization: (fn) => runOutsideDbContext(() => withDbAccessContext({
        scope: 'organization', orgId: f.orgId, accessibleOrgIds: [f.orgId], accessiblePartnerIds: [], currentPartnerId: partnerId, userId: f.env.user.id,
      } as DbAccessContext, fn)),
      partner: (fn) => runOutsideDbContext(() => withDbAccessContext({
        scope: 'partner', orgId: null, accessibleOrgIds: [f.orgId, orgB, orgC], accessiblePartnerIds: [partnerId], userId: f.env.user.id,
      } as DbAccessContext, fn)),
    };
    const hours: Record<string, Record<string, number | null>> = {};
    for (const [context, run] of Object.entries(contexts)) {
      const { batch, single } = await run(async () => {
        const one = new Map<string, Awaited<ReturnType<typeof checkDeviceMaintenanceWindow>>>();
        for (const [, id] of all) one.set(id, await checkDeviceMaintenanceWindow(id, now));
        return { batch: await checkDeviceMaintenanceWindows(all.map(([, id]) => id), now), single: one };
      });
      hours[context] = {};
      for (const [name, id] of all) {
        // A device the context cannot see is absent from the batch and in no window alone.
        if (batch.has(id)) expect(batch.get(id), `${context}: ${name}`).toEqual(single.get(id));
        else expect(single.get(id), `${context}: ${name}`).toMatchObject(inactive);
        const endsAt = batch.get(id)?.windowEndsAt;
        hours[context][name] = endsAt ? Math.round((endsAt.getTime() - now.getTime()) / 3600_000) + 1 : null;
      }
    }
    const own = { organization: 3, staticGroup: 8, siteRuleGroup: 9, hostnameRuleGroup: 3 };
    expect(hours).toEqual({
      system: { ...own, otherOrganization: 6, partnerOnly: 7 },
      organization: { ...own, otherOrganization: null, partnerOnly: null },
      partner: { ...own, otherOrganization: 6, partnerOnly: 7 },
    });
  });
});

describe('Keep removing on a title whose automatic uninstall is held', () => {
  it('goes on after the person\'s removal is stopped: the next pass after the cooldown queues again', async () => {
    const f = await seed();
    const d = await f.device(f.siteA, 'keep');
    await getTestDb().update(devices).set({ status: 'offline' }).where(eq(devices.id, d.id));
    // Only the list Keep removing arms decides on the device.
    await getTestDb().delete(configurationPolicies).where(eq(configurationPolicies.id, f.configId));
    await getTestDb().delete(softwarePolicies).where(eq(softwarePolicies.id, f.policyId));
    const { policyId } = await ok<KeepRemovingResult>(await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] }));
    const row = async () => (await getTestDb().select().from(softwareComplianceStatus).where(eq(softwareComplianceStatus.deviceId, d.id)))[0]!;
    const pass = async () => {
      h.uninstallTargets.length = 0;
      const [policy] = await getTestDb().select({ generation: softwarePolicies.approvalGeneration }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId!));
      await asSystem(() => processCheckPolicy({ type: 'check-policy', policyId: policyId!, generation: policy!.generation }));
      if (!h.uninstallTargets.includes(d.id)) return null;
      return asSystem(() => processRemediateDevice({ type: 'remediate-device', policyId: policyId!, deviceId: d.id, trigger: 'auto' }));
    };
    const cooldownPasses = () => getTestDb().update(softwareComplianceStatus).set({ lastRemediationAttempt: new Date(Date.now() - 48 * 3600_000) })
      .where(eq(softwareComplianceStatus.deviceId, d.id));
    const open = async () => (await commandsOf(d.id)).filter((c) => ['pending', 'sent'].includes(c.status));

    expect(await pass()).toMatchObject({ commandsQueued: 1 });
    await openWindow(f.orgId, 'organization', f.orgId);
    const removal = await ok<SoftwareRemovalRunResult>(await call(f.env, '/remove', { ...names(f), deviceIds: [d.id], keepRemoving: true }));
    expect(removal.runs[0]).toMatchObject({ queued: 1, replaced: 1 });
    expect(sources(await open())).toEqual(['software_inventory']);
    expect(await row()).toMatchObject({ remediationStatus: 'none', uninstallRemediationAttempts: 0 });

    // A pass while the person's uninstall waits for the device: nothing is queued beside it, and the row does not wait on it.
    await cooldownPasses();
    expect(await pass()).toMatchObject({ commandsQueued: 0 });
    expect(await row()).toMatchObject({ remediationStatus: 'none' });

    await ok(await call(f.env, '/removals/stop', { runIds: [removal.runs[0]!.runId] }));
    expect(await open()).toEqual([]);
    await cooldownPasses();
    expect(await pass()).toMatchObject({ commandsQueued: 1 });
    expect(sources(await open())).toEqual(['software_policy']);
    expect(await row()).toMatchObject({ remediationStatus: 'pending', uninstallRemediationAttempts: 1 });
  });
});
