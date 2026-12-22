/**
 * #13827 (feature #13824, A1a): the run list of one configuration-policy
 * automation item (`listConfigPolicyAutomationRuns`), read as `breeze_app`
 * under forced RLS the way GET /configuration-policies/:id/automation-runs
 * reads it.
 *
 * - An item's runs are keyed by its stable item key, newest first, paged by
 *   keyset on (started_at, id).
 * - Without an item key the list is every run of the policy, including older
 *   runs that carry only the item name.
 * - Runs record the item key and the item name at run time.
 * - A site-restricted reader keeps the run's counts but sees only the devices
 *   in its sites.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import './setup';
import { getTestDb } from './setup';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configurationPolicies,
  configPolicyFeatureLinks,
  configPolicyAutomations,
} from '../../db/schema/configurationPolicies';
import { automationRuns } from '../../db/schema/automations';
import {
  createConfigPolicyAutomationRun,
  recordConfigPolicyAutomationRunNotStarted,
} from '../../services/automationRuntime';
import {
  listConfigPolicyAutomationRuns,
  readableConfigPolicy,
  type ConfigPolicyRunReader,
} from '../../services/configPolicyAutomationRuns';

let partnerId: string;
let orgId: string;
let otherOrgId: string;
let otherOrgDevice: string;
let siteA: string;
let siteB: string;
let deviceA: string;
let deviceB: string;
let policyId: string;
let otherPolicyId: string;
let item: typeof configPolicyAutomations.$inferSelect;

function orgContext(id: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId: id,
    accessibleOrgIds: [id],
    accessiblePartnerIds: null,
    userId: null,
  };
}

function partnerContext(partner: string, orgIds: string[]): DbAccessContext {
  return {
    scope: 'partner',
    orgId: null,
    accessibleOrgIds: orgIds,
    accessiblePartnerIds: [partner],
    userId: null,
    currentPartnerId: partner,
  };
}

function partnerReader(partner: string, orgIds: string[], access: 'all' | 'selected'): ConfigPolicyRunReader {
  return {
    scope: 'partner',
    partnerId: partner,
    partnerOrgAccess: access,
    accessibleOrgIds: orgIds,
    orgCondition: (col: PgColumn): SQL | undefined => inArray(col, orgIds),
  };
}

function orgReader(id: string, allowedSiteIds?: string[]): ConfigPolicyRunReader {
  return {
    scope: 'organization',
    partnerId: null,
    partnerOrgAccess: null,
    accessibleOrgIds: [id],
    orgCondition: (col: PgColumn): SQL | undefined => eq(col, id),
    ...(allowedSiteIds ? { allowedSiteIds } : {}),
  };
}

async function insertRun(values: Partial<typeof automationRuns.$inferInsert> & { startedAt: Date }) {
  const [run] = await getTestDb()
    .insert(automationRuns)
    .values({
      automationId: null,
      configPolicyId: policyId,
      configItemName: item.name,
      configItemKey: item.itemKey,
      triggeredBy: 'schedule:slot',
      status: 'completed',
      completedAt: values.startedAt,
      ...values,
    })
    .returning();
  return run!;
}

function list(reader: ConfigPolicyRunReader, input: Parameters<typeof listConfigPolicyAutomationRuns>[1]) {
  return withDbAccessContext(orgContext(orgId), () => listConfigPolicyAutomationRuns(reader, input));
}

beforeEach(async () => {
  const tdb = getTestDb();
  // automation_runs has no FK to configuration_policies or organizations, so
  // the organizations TRUNCATE CASCADE in setup.ts does not clear it.
  await tdb.delete(automationRuns);

  const partner = await createPartner();
  partnerId = partner.id;
  const org = await createOrganization({ partnerId: partner.id });
  const otherOrg = await createOrganization({ partnerId: partner.id });
  orgId = org.id;
  otherOrgId = otherOrg.id;
  siteA = (await createSite({ orgId })).id;
  siteB = (await createSite({ orgId })).id;
  deviceA = (await createDevice({ orgId, siteId: siteA })).id;
  deviceB = (await createDevice({ orgId, siteId: siteB })).id;
  const otherSite = (await createSite({ orgId: otherOrgId })).id;
  otherOrgDevice = (await createDevice({ orgId: otherOrgId, siteId: otherSite })).id;

  const [policy] = await tdb.insert(configurationPolicies).values({ orgId, name: 'Run list policy' }).returning();
  policyId = policy!.id;
  const [otherPolicy] = await tdb
    .insert(configurationPolicies)
    .values({ orgId: otherOrgId, name: 'Other org policy' })
    .returning();
  otherPolicyId = otherPolicy!.id;

  const [link] = await tdb
    .insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policyId, featureType: 'automation' })
    .returning();
  const [row] = await tdb
    .insert(configPolicyAutomations)
    .values({
      featureLinkId: link!.id,
      name: 'Nightly cleanup',
      triggerType: 'schedule',
      cronExpression: '15 6 * * *',
      timezone: 'UTC',
      actions: [{ type: 'execute_command', command: 'echo hello' }],
    })
    .returning();
  item = row!;
});

describe('listConfigPolicyAutomationRuns', () => {
  it('lists runs of one item key newest first with keyset paging', async () => {
    const base = Date.parse('2027-02-17T06:15:00Z');
    const runs = [];
    for (let i = 0; i < 5; i += 1) {
      runs.push(await insertRun({ startedAt: new Date(base + i * 60_000) }));
    }
    // Two runs in the same instant: the id breaks the tie, so paging neither
    // repeats nor skips one.
    const tieA = await insertRun({ startedAt: new Date(base + 10 * 60_000) });
    const tieB = await insertRun({ startedAt: new Date(base + 10 * 60_000) });
    // Another item's run and a run with no key are not part of this item's list.
    await insertRun({ startedAt: new Date(base + 20 * 60_000), configItemKey: crypto.randomUUID() });
    await insertRun({ startedAt: new Date(base + 21 * 60_000), configItemKey: null });

    const expected = [
      ...[tieA, tieB].sort((a, b) => (a.id < b.id ? 1 : -1)),
      ...runs.slice().reverse(),
    ].map((run) => run.id);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await list(orgReader(orgId), { policyId, itemKey: item.itemKey, limit: 3, cursor });
      if (result === 'invalid_cursor') throw new Error('cursor refused');
      seen.push(...result.data.map((run) => run.id));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    expect(seen).toEqual(expected);
  });

  it('refuses a cursor that is not a run of the list', async () => {
    const result = await list(orgReader(orgId), { policyId, itemKey: item.itemKey, limit: 3, cursor: crypto.randomUUID() });
    expect(result).toBe('invalid_cursor');
  });

  it('without itemKey lists every run of the policy, older name-only runs included', async () => {
    const base = Date.parse('2027-02-17T06:15:00Z');
    const legacy = await insertRun({ startedAt: new Date(base), configItemKey: null });
    const keyed = await insertRun({ startedAt: new Date(base + 60_000) });
    const otherItem = await insertRun({ startedAt: new Date(base + 120_000), configItemKey: crypto.randomUUID() });
    // A run of another policy is never part of this policy's list.
    await insertRun({ startedAt: new Date(base + 180_000), configPolicyId: otherPolicyId });

    const result = await list(orgReader(orgId), { policyId, limit: 50 });
    if (result === 'invalid_cursor') throw new Error('cursor refused');
    expect(result.data.map((run) => run.id)).toEqual([otherItem.id, keyed.id, legacy.id]);
    expect(result.data.find((run) => run.id === legacy.id)).toMatchObject({
      itemKey: null,
      itemName: 'Nightly cleanup',
    });
    expect(result.nextCursor).toBeNull();
  });

  it('item runs under a policy the caller cannot read are not listed', async () => {
    const base = Date.parse('2027-02-17T06:15:00Z');
    const own = await insertRun({ startedAt: new Date(base) });
    await insertRun({ startedAt: new Date(base + 60_000), configPolicyId: otherPolicyId });

    const result = await list(orgReader(orgId), { policyId, itemKey: item.itemKey, limit: 50 });
    if (result === 'invalid_cursor') throw new Error('cursor refused');
    expect(result.data.map((run) => run.id)).toEqual([own.id]);
  });

  it('a site-restricted reader sees counts but only devices in their sites', async () => {
    const run = await insertRun({
      startedAt: new Date('2027-02-17T06:15:00Z'),
      targetDeviceIds: [deviceA, deviceB],
      devicesTargeted: 2,
      devicesSucceeded: 1,
      devicesFailed: 1,
      status: 'partial',
      logs: [
        { timestamp: '2027-02-17T06:15:00Z', level: 'info', message: 'Run started' },
        { timestamp: '2027-02-17T06:16:00Z', level: 'info', message: 'Ran on A', deviceId: deviceA },
        { timestamp: '2027-02-17T06:16:00Z', level: 'error', message: 'Failed on B', deviceId: deviceB },
      ],
    });

    const result = await list(orgReader(orgId, [siteA]), { policyId, itemKey: item.itemKey, limit: 50 });
    if (result === 'invalid_cursor') throw new Error('cursor refused');
    expect(result.data).toHaveLength(1);
    const [visible] = result.data;
    expect(visible).toMatchObject({
      id: run.id,
      status: 'partial',
      devicesTargeted: 2,
      devicesSucceeded: 1,
      devicesFailed: 1,
      targetDeviceIds: [deviceA],
    });
    // Run-level lines can carry text about any device, so a restricted reader
    // gets only the lines of devices it can read.
    expect(visible!.logs).toEqual(['[info] Ran on A']);

    const unrestricted = await list(orgReader(orgId), { policyId, itemKey: item.itemKey, limit: 50 });
    if (unrestricted === 'invalid_cursor') throw new Error('cursor refused');
    expect(unrestricted.data[0]!.targetDeviceIds).toEqual([deviceA, deviceB]);
  });

  it('an empty site grant shows the counts and no device', async () => {
    await insertRun({
      startedAt: new Date('2027-02-17T06:15:00Z'),
      targetDeviceIds: [deviceA, deviceB],
      devicesTargeted: 2,
      devicesSucceeded: 2,
      logs: [{ timestamp: '2027-02-17T06:16:00Z', level: 'info', message: 'Ran on A', deviceId: deviceA }],
    });
    const result = await list(orgReader(orgId, []), { policyId, itemKey: item.itemKey, limit: 50 });
    if (result === 'invalid_cursor') throw new Error('cursor refused');
    expect(result.data[0]).toMatchObject({ devicesTargeted: 2, devicesSucceeded: 2, targetDeviceIds: [], logs: [] });
  });

  it('a partner operator limited to some organizations sees only their devices in a partner-owned policy run', async () => {
    const [partnerPolicy] = await getTestDb()
      .insert(configurationPolicies)
      .values({ orgId: null, partnerId, name: 'Partner-wide policy' })
      .returning();
    const run = await insertRun({
      startedAt: new Date('2027-02-17T06:15:00Z'),
      configPolicyId: partnerPolicy!.id,
      targetDeviceIds: [deviceA, otherOrgDevice],
      devicesTargeted: 2,
      devicesSucceeded: 2,
      logs: [
        { timestamp: '2027-02-17T06:16:00Z', level: 'info', message: 'Ran on A', deviceId: deviceA },
        { timestamp: '2027-02-17T06:16:00Z', level: 'info', message: 'Ran on the other org', deviceId: otherOrgDevice },
      ],
    });

    const limited = await withDbAccessContext(partnerContext(partnerId, [orgId]), () =>
      listConfigPolicyAutomationRuns(partnerReader(partnerId, [orgId], 'selected'), { policyId: partnerPolicy!.id, limit: 50 }));
    if (limited === 'invalid_cursor') throw new Error('cursor refused');
    expect(limited.data).toEqual([expect.objectContaining({
      id: run.id,
      devicesTargeted: 2,
      targetDeviceIds: [deviceA],
      logs: ['[info] Ran on A'],
    })]);

    const full = await withDbAccessContext(partnerContext(partnerId, [orgId, otherOrgId]), () =>
      listConfigPolicyAutomationRuns(partnerReader(partnerId, [orgId, otherOrgId], 'all'), { policyId: partnerPolicy!.id, limit: 50 }));
    if (full === 'invalid_cursor') throw new Error('cursor refused');
    expect(full.data[0]!.targetDeviceIds).toEqual([deviceA, otherOrgDevice]);
  });

  it('readableConfigPolicy answers a policy only to its readers', async () => {
    const [partnerPolicy] = await getTestDb()
      .insert(configurationPolicies)
      .values({ orgId: null, partnerId, name: 'Partner-wide policy' })
      .returning();
    const otherPartner = (await createPartner()).id;

    const asOrg = (id: string, policy: string) =>
      withDbAccessContext(orgContext(id), () => readableConfigPolicy(policy, orgReader(id)));
    expect(await asOrg(orgId, policyId)).toMatchObject({ id: policyId, orgId });
    expect(await asOrg(otherOrgId, policyId)).toBeNull();

    const asPartner = (partner: string, orgIds: string[]) =>
      withDbAccessContext(partnerContext(partner, orgIds), () =>
        readableConfigPolicy(partnerPolicy!.id, partnerReader(partner, orgIds, 'all')));
    expect(await asPartner(partnerId, [orgId, otherOrgId])).toMatchObject({ id: partnerPolicy!.id, orgId: null, partnerId });
    expect(await asPartner(otherPartner, [])).toBeNull();
  });

  it('a skipped run is listed with its reason to a site-restricted reader', async () => {
    const run = await insertRun({
      startedAt: new Date('2027-02-17T06:15:00Z'),
      status: 'skipped',
      skipReason: 'no_target_devices',
      devicesTargeted: 0,
    });
    const result = await list(orgReader(orgId, [siteA]), { policyId, itemKey: item.itemKey, limit: 50 });
    if (result === 'invalid_cursor') throw new Error('cursor refused');
    expect(result.data).toEqual([
      expect.objectContaining({ id: run.id, status: 'skipped', skipReason: 'no_target_devices', devicesTargeted: 0 }),
    ]);
  });

  it('runs record config_item_key and the name at run time', async () => {
    const started = await withSystemDbAccessContext(() =>
      createConfigPolicyAutomationRun({
        configPolicyId: policyId,
        automation: item,
        targetDeviceIds: [deviceA],
        triggeredBy: 'manual',
      }),
    );
    const notRun = await recordConfigPolicyAutomationRunNotStarted({
      automation: item,
      configPolicyId: policyId,
      triggeredBy: 'schedule:slot-1',
      status: 'skipped',
      skipReason: 'no_target_devices',
      reason: 'Skipped: the policy\'s assignments resolve to no devices',
      occurrenceKey: `${item.id}:schedule:slot-1`,
    });

    // The item is renamed afterwards; earlier runs keep the name they ran under.
    await getTestDb()
      .update(configPolicyAutomations)
      .set({ name: 'Renamed cleanup' })
      .where(eq(configPolicyAutomations.id, item.id));

    const stored = await getTestDb()
      .select({ id: automationRuns.id, key: automationRuns.configItemKey, name: automationRuns.configItemName })
      .from(automationRuns)
      .where(sql`${automationRuns.id} IN (${started.id}, ${notRun!.id})`);
    expect(stored).toHaveLength(2);
    for (const row of stored) {
      expect(row).toMatchObject({ key: item.itemKey, name: 'Nightly cleanup' });
    }
  });
});
