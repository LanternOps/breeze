/**
 * The patch scheduler's look-back: an occurrence whose minute passed while no
 * scan ran is created late, once, and only when nothing about it changed since.
 */
import './setup';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyMaintenanceSettings,
  configPolicyPatchSettings,
  configurationPolicies,
  deviceGroupMemberships,
  deviceGroups,
  devices,
  groupMembershipLog,
  partnerExportConfigurationOrgState,
  patchJobs,
  patchPolicies,
  sites,
} from '../../db/schema';

const { failFor } = vi.hoisted(() => ({ failFor: new Set<string>() }));
vi.mock('../../services/configPolicyPatching', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configPolicyPatching')>();
  return {
    ...original,
    loadPolicyLocalPatchConfig: async (policyId: string) => {
      if (failFor.has(policyId)) throw new Error('the database was away');
      return original.loadPolicyLocalPatchConfig(policyId);
    },
  };
});

import { __testOnly } from '../../jobs/patchSchedulerWorker';
import { removeFeatureLink, unassignPolicy, updateAssignment } from '../../services/configurationPolicy';
import { closeRedis } from '../../services/redis';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const { scanAndCreateJobs } = __testOnly;

/** The daily schedule of every policy here, and scans around it. Only Date is faked. */
const SLOT = new Date('2031-06-17T04:41:00.000Z');
const minutesAfterSlot = (n: number) => new Date(SLOT.getTime() + n * 60_000 + 20_000);

let org: { id: string };
let partnerId: string;

async function seedDevice(): Promise<string> {
  const site = await createSite({ orgId: org.id });
  return withSystemDbAccessContext(async () => {
    const [row] = await db.insert(devices).values({
      orgId: org.id,
      siteId: site.id,
      agentId: `agent-${randomUUID()}`,
      hostname: `lookback-${randomUUID().slice(0, 8)}`,
      osType: 'windows',
      osVersion: '11',
      architecture: 'amd64',
      agentVersion: '1.0.0',
      status: 'online',
    }).returning({ id: devices.id });
    return row!.id;
  });
}

async function seedPatchPolicy(): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [ring] = await db.insert(patchPolicies)
      .values({ partnerId, kind: 'ring', name: `ring-${randomUUID().slice(0, 8)}` })
      .returning({ id: patchPolicies.id });
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId: org.id, name: `Patch ${randomUUID().slice(0, 6)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: ring!.id, inlineSettings: {} })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyPatchSettings)
      .values({ featureLinkId: link!.id, sources: ['os'], scheduleFrequency: 'daily', scheduleTime: '04:41' });
    await db.insert(configPolicyAssignments)
      .values({ configPolicyId: policy!.id, level: 'organization', targetId: org.id });
    return policy!.id;
  });
}

/** Holds patching back every day from 03:45 to 04:45 UTC, so also at the slot. */
async function seedHeldPatchingWindow(): Promise<void> {
  await withSystemDbAccessContext(async () => {
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId: org.id, name: `Window ${randomUUID().slice(0, 6)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'maintenance', inlineSettings: {} })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyMaintenanceSettings).values({
      featureLinkId: link!.id, recurrence: 'daily', durationHours: 1, timezone: 'UTC', windowStart: '03:45', suppressPatching: true,
    });
    await db.insert(configPolicyAssignments)
      .values({ configPolicyId: policy!.id, level: 'organization', targetId: org.id });
  });
}

const jobsOf = (policyId: string) => withSystemDbAccessContext(() => db
  .select({ id: patchJobs.id, scheduledAt: patchJobs.scheduledAt, targets: patchJobs.targets })
  .from(patchJobs)
  .where(eq(patchJobs.configPolicyId, policyId)));

async function scanAt(at: Date) {
  vi.setSystemTime(at);
  return scanAndCreateJobs();
}

describe('patch scheduler look-back (real Postgres + real Redis)', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: minutesAfterSlot(-60) });
    const partner = await createPartner();
    partnerId = partner.id;
    org = await createOrganization({ partnerId });
  });
  afterEach(() => {
    failFor.clear();
    vi.useRealTimers();
  });
  afterAll(async () => { await closeRedis(); });

  it('creates a missed occurrence late, once, under its own time', async () => {
    const device = await seedDevice();
    const policyId = await seedPatchPolicy();

    await scanAt(minutesAfterSlot(7));
    await scanAt(minutesAfterSlot(8));

    const jobs = await jobsOf(policyId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.scheduledAt?.toISOString()).toBe(SLOT.toISOString());
    expect(jobs[0]!.targets).toMatchObject({ scheduleOccurrenceKey: '2031-06-17T04:41', deviceIds: [device] });
  });

  it('two scans at the same time create one run', async () => {
    await seedDevice();
    const policyId = await seedPatchPolicy();
    vi.setSystemTime(minutesAfterSlot(3));
    await Promise.all([scanAndCreateJobs(), scanAndCreateJobs()]);
    expect(await jobsOf(policyId)).toHaveLength(1);
  });

  it('creates nothing when the occurrence is more than 15 minutes old', async () => {
    await seedDevice();
    const policyId = await seedPatchPolicy();
    await scanAt(minutesAfterSlot(16));
    expect(await jobsOf(policyId)).toEqual([]);
  });

  it.each([
    ['the policy', (policyId: string, at: Date) => db.update(configurationPolicies).set({ updatedAt: at }).where(eq(configurationPolicies.id, policyId))],
    ['its patch settings', (policyId: string, at: Date) => db.update(configPolicyFeatureLinks).set({ updatedAt: at }).where(eq(configPolicyFeatureLinks.configPolicyId, policyId))],
    ['its assignment', (policyId: string, at: Date) => db.update(configPolicyAssignments).set({ createdAt: at }).where(eq(configPolicyAssignments.configPolicyId, policyId))],
  ])('creates nothing when %s changed after the occurrence', async (_what, change) => {
    await seedDevice();
    const policyId = await seedPatchPolicy();
    await withSystemDbAccessContext(async () => { await change(policyId, minutesAfterSlot(5)); });
    await scanAt(minutesAfterSlot(7));
    expect(await jobsOf(policyId)).toEqual([]);
  });

  it.each([
    ['a closer policy was switched off', 'org', true],
    ['a policy of the partner was switched off', 'partner', true],
    ['a policy of another organization was switched off', 'other org', false],
  ] as const)('when %s after the occurrence, it is left out: %s', async (_what, owner, leftOut) => {
    await seedDevice();
    const policyId = await seedPatchPolicy();
    const ownOrg = org;
    if (owner === 'other org') org = await createOrganization({ partnerId });
    const other = await seedPatchPolicy();
    org = ownOrg;
    await withSystemDbAccessContext(() => db.update(configurationPolicies)
      .set({ status: 'inactive', updatedAt: minutesAfterSlot(5), ...(owner === 'partner' ? { orgId: null, partnerId } : {}) })
      .where(eq(configurationPolicies.id, other)));
    await scanAt(minutesAfterSlot(7));
    expect(await jobsOf(policyId)).toHaveLength(leftOut ? 0 : 1);
  });

  describe('a change that leaves no newer row behind', () => {
    const codeAuthority = { scriptsExecute: true, devicesExecute: true, mfaSatisfied: true, canAccessOrg: () => true };
    /** The database writes the clock by its own time, which is years before SLOT: put it at SLOT, so that any change since is after it. */
    const settleClock = () => getTestDb().update(partnerExportConfigurationOrgState).set({ updatedAt: SLOT })
      .where(eq(partnerExportConfigurationOrgState.orgId, org.id));
    const assignmentOf = async (policyId: string) => (await withSystemDbAccessContext(() => db.select().from(configPolicyAssignments)
      .where(eq(configPolicyAssignments.configPolicyId, policyId))))[0]!;
    async function change(run: () => Promise<unknown>) {
      vi.setSystemTime(minutesAfterSlot(5));
      await withSystemDbAccessContext(run);
    }

    it('is made up for when nothing changed', async () => {
      await seedDevice();
      const policyId = await seedPatchPolicy();
      const other = await seedPatchPolicy();
      await settleClock();
      await scanAt(minutesAfterSlot(7));
      expect((await jobsOf(policyId)).length + (await jobsOf(other)).length).toBe(1);
    });

    it("creates nothing when the policy's own patch link was removed and its parent's schedule took over", async () => {
      await seedDevice();
      const parent = await seedPatchPolicy();
      const [child] = await withSystemDbAccessContext(() => db.insert(configurationPolicies)
        .values({ orgId: org.id, name: `Child ${randomUUID().slice(0, 6)}`, parentPolicyId: parent }).returning());
      const [link] = await withSystemDbAccessContext(() => db.insert(configPolicyFeatureLinks)
        .values({ configPolicyId: child!.id, featureType: 'patch', inlineSettings: {} }).returning());
      await withSystemDbAccessContext(() => db.insert(configPolicyPatchSettings)
        .values({ featureLinkId: link!.id, sources: ['os'], scheduleFrequency: 'daily', scheduleTime: '20:00' }));
      const site = (await withSystemDbAccessContext(() => db.select().from(sites).where(eq(sites.orgId, org.id))))[0]!;
      await withSystemDbAccessContext(() => db.insert(configPolicyAssignments).values({ configPolicyId: child!.id, level: 'site', targetId: site.id }));
      await settleClock();
      await change(() => removeFeatureLink(link!.id, child!.id, { codeAuthority }));
      await scanAt(minutesAfterSlot(7));
      expect(await jobsOf(child!.id)).toEqual([]);
    });

    it.each([
      ['a filter of the assignment was dropped', { osFilter: null }],
      ['the priority of the assignment changed', { priority: 5 }],
    ])('creates nothing when %s', async (_what, patch) => {
      await seedDevice();
      const policyId = await seedPatchPolicy();
      const { id } = await assignmentOf(policyId);
      if ('osFilter' in patch) {
        await withSystemDbAccessContext(() => db.update(configPolicyAssignments).set({ osFilter: ['linux'] }).where(eq(configPolicyAssignments.id, id)));
      }
      await settleClock();
      await change(() => updateAssignment(id, policyId, patch, undefined, { codeAuthority }));
      await scanAt(minutesAfterSlot(7));
      expect(await jobsOf(policyId)).toEqual([]);
    });

    it.each([
      ['the assignment of another policy was removed', async (policyId: string) => unassignPolicy((await assignmentOf(policyId)).id, policyId, { codeAuthority })],
      ['another policy was deleted', async (policyId: string) => db.delete(configurationPolicies).where(eq(configurationPolicies.id, policyId))],
    ])('creates nothing when %s', async (_what, remove) => {
      await seedDevice();
      const policyId = await seedPatchPolicy();
      const other = await seedPatchPolicy();
      await settleClock();
      await change(() => remove(other));
      await scanAt(minutesAfterSlot(7));
      expect(await jobsOf(policyId)).toEqual([]);
    });
  });

  describe('a device that the occurrence did not reach at its time', () => {
    it('is left out when it was enrolled since', async () => {
      const device = await seedDevice();
      const newcomer = await seedDevice();
      await withSystemDbAccessContext(() => db.update(devices).set({ enrolledAt: minutesAfterSlot(3) }).where(eq(devices.id, newcomer)));
      const policyId = await seedPatchPolicy();
      await scanAt(minutesAfterSlot(7));
      expect((await jobsOf(policyId))[0]!.targets).toMatchObject({ deviceIds: [device] });
    });

    it.each(['joined', 'left'])('is left out when it %s a device group since', async (how) => {
      const device = await seedDevice();
      const moved = await seedDevice();
      await withSystemDbAccessContext(async () => {
        const [group] = await db.insert(deviceGroups).values({ orgId: org.id, name: 'Ring', type: 'static' }).returning();
        if (how === 'joined') {
          await db.insert(deviceGroupMemberships).values({ deviceId: moved, groupId: group!.id, orgId: org.id, addedAt: minutesAfterSlot(3) });
        } else {
          await db.insert(groupMembershipLog)
            .values({ deviceId: moved, groupId: group!.id, orgId: org.id, action: 'removed', reason: 'manual', createdAt: minutesAfterSlot(3) });
        }
      });
      const policyId = await seedPatchPolicy();
      await scanAt(minutesAfterSlot(7));
      expect((await jobsOf(policyId))[0]!.targets).toMatchObject({ deviceIds: [device] });
    });

    it('is left out when it moved to another site since', async () => {
      const [moved, stayed] = [await seedDevice(), await seedDevice()];
      const policyId = await seedPatchPolicy();
      await getTestDb().transaction(async (tx) => {
        // The time that a trigger keeps for the last change of a device's place: the occurrence itself.
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.update(devices).set({ partnerExportUpdatedAt: SLOT }).where(inArray(devices.id, [moved, stayed]));
      });
      const site = await createSite({ orgId: org.id });
      await withSystemDbAccessContext(() => db.update(devices).set({ siteId: site.id }).where(eq(devices.id, moved)));
      await scanAt(minutesAfterSlot(7));
      const jobs = await jobsOf(policyId);
      expect(jobs.map((job) => (job.targets as { deviceIds: string[] }).deviceIds)).toEqual([[stayed]]);
    });

    it('creates nothing when the time zone of its site may have changed since', async () => {
      const device = await seedDevice();
      const policyId = await seedPatchPolicy();
      await withSystemDbAccessContext(async () => {
        const [row] = await db.select({ siteId: devices.siteId }).from(devices).where(eq(devices.id, device));
        await db.update(sites).set({ updatedAt: minutesAfterSlot(3) }).where(eq(sites.id, row!.siteId!));
      });
      await scanAt(minutesAfterSlot(7));
      expect(await jobsOf(policyId)).toEqual([]);
    });
  });

  it('creates nothing when patching was held at the time of the occurrence, although it is not any more', async () => {
    await seedDevice();
    const policyId = await seedPatchPolicy();
    await seedHeldPatchingWindow();
    await scanAt(minutesAfterSlot(7));
    expect(await jobsOf(policyId)).toEqual([]);
  });

  it('does not ask again for an occurrence that a complete scan already answered', async () => {
    const policyId = await seedPatchPolicy();
    await scanAt(minutesAfterSlot(0)); // no device yet: nothing to patch
    await seedDevice();
    await scanAt(minutesAfterSlot(1));
    expect(await jobsOf(policyId)).toEqual([]);
  });

  it('asks again for the policy that failed at its time, and for no other', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const device = await seedDevice();
    const policyId = await seedPatchPolicy();
    const otherOrg = org;
    org = await createOrganization({ partnerId });
    const answeredPolicyId = await seedPatchPolicy(); // no device yet
    failFor.add(policyId);
    await scanAt(minutesAfterSlot(0));
    await scanAt(minutesAfterSlot(1));
    expect(await jobsOf(policyId)).toEqual([]);

    failFor.clear();
    await seedDevice();
    await scanAt(minutesAfterSlot(2));
    expect(await jobsOf(answeredPolicyId)).toEqual([]);
    const jobs = await jobsOf(policyId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.scheduledAt?.toISOString()).toBe(SLOT.toISOString());
    expect(jobs[0]!.targets).toMatchObject({ deviceIds: [device] });
    org = otherOrg;
  });
});
