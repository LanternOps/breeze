/**
 * The batch software policy resolver (`resolveSoftwarePolicyWinnersForDevices`,
 * which the compliance worker runs over a policy's whole device set every 15
 * minutes) ranks each device's candidates in memory. It must name the same
 * winner as `resolveSoftwarePolicyWinnerForDevice` (which PAM elevation reads),
 * and its statement count must not grow with the number of devices.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

const recorder = vi.hoisted(() => ({ recording: false, statements: 0 }));
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => (
    options?.connection?.application_name === 'breeze-api'
      ? original(url, { ...options, debug: () => { if (recorder.recording) recorder.statements += 1; } })
      : original(url, options)
  );
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

import { withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceGroupMemberships,
  deviceGroups,
  softwarePolicies,
} from '../../db/schema';
import { resolveSoftwarePolicyWinnerForDevice, resolveSoftwarePolicyWinnersForDevices } from '../../services/featureConfigResolver';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

type Level = 'partner' | 'organization' | 'site' | 'device_group' | 'device';
type Target = { level: Level; targetId: string; priority?: number; createdAt?: Date; roleFilter?: string[]; osFilter?: string[] };

const T0 = new Date('2026-03-01T10:00:00.000Z');
const T1 = new Date('2026-03-01T10:00:01.000Z');

async function tenant() {
  const partnerId = (await createPartner()).id as string;
  const orgId = (await createOrganization({ partnerId }))!.id as string;
  const siteId = (await createSite({ orgId }))!.id as string;
  return { partnerId, orgId, siteId };
}

/** One software policy linked from its own config policy, with its assignments. */
async function policy(owner: { orgId: string } | { partnerId: string }, targets: Target[], status: 'active' | 'inactive' = 'active') {
  const testDb = getTestDb();
  const [software] = await testDb.insert(softwarePolicies)
    .values({ ...owner, name: `sw-${randomUUID()}`, mode: 'blocklist', rules: { software: [{ name: 'Steam' }] } })
    .returning({ id: softwarePolicies.id });
  const [config] = await testDb.insert(configurationPolicies)
    .values({ ...owner, name: `cp-${randomUUID()}`, status })
    .returning({ id: configurationPolicies.id });
  await testDb.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: software!.id });
  const rows = await testDb.insert(configPolicyAssignments)
    .values(targets.map((target) => ({ createdAt: T0, ...target, configPolicyId: config!.id })))
    .returning({ id: configPolicyAssignments.id });
  return { softwareId: software!.id, assignmentIds: rows.map((row) => row.id) };
}

async function staticGroup(orgId: string, deviceIds: string[]) {
  const testDb = getTestDb();
  const [group] = await testDb.insert(deviceGroups)
    .values({ orgId, name: `g-${randomUUID()}`, type: 'static' }).returning({ id: deviceGroups.id });
  await testDb.insert(deviceGroupMemberships).values(deviceIds.map((deviceId) => ({ deviceId, groupId: group!.id, orgId })));
  return group!.id;
}

async function countStatements<T>(run: () => Promise<T>): Promise<{ result: T; statements: number }> {
  recorder.statements = 0;
  recorder.recording = true;
  try {
    return { result: await run(), statements: recorder.statements };
  } finally {
    recorder.recording = false;
  }
}

describe('resolveSoftwarePolicyWinnersForDevices', () => {
  let a: Awaited<ReturnType<typeof tenant>>;
  let b: Awaited<ReturnType<typeof tenant>>;
  beforeEach(async () => {
    a = await tenant();
    b = await tenant();
  });
  const device = async (t: { orgId: string; siteId: string }) => (await createDevice({ orgId: t.orgId, siteId: t.siteId })).id;

  it('names the closest winner for each device, the same one as the per-device resolver', async () => {
    const otherSite = { orgId: a.orgId, siteId: (await createSite({ orgId: a.orgId }))!.id as string };
    const otherOrgId = (await createOrganization({ partnerId: a.partnerId }))!.id as string;
    const otherOrg = { orgId: otherOrgId, siteId: (await createSite({ orgId: otherOrgId }))!.id as string };
    const d = {
      partner: await device(otherOrg),
      organization: await device(otherSite),
      site: await device(a),
      group: await device(a),
      device: await device(a),
      filtered: await device(a),
      priority: await device(a),
      created: await device(a),
      fullTie: await device(a),
      inactive: await device(a),
      foreign: await device(b),
      none: await device(await tenant()),
    };
    await getTestDb().execute(sql`UPDATE devices SET os_type = 'linux' WHERE id = ${d.filtered}::uuid`);
    const groupId = await staticGroup(a.orgId, [d.group, d.device]);

    const partnerWide = await policy({ partnerId: a.partnerId }, [{ level: 'partner', targetId: a.partnerId }]);
    const org = await policy({ orgId: a.orgId }, [{ level: 'organization', targetId: a.orgId }]);
    const site = await policy({ orgId: a.orgId }, [{ level: 'site', targetId: a.siteId }]);
    const group = await policy({ orgId: a.orgId }, [{ level: 'device_group', targetId: groupId }]);
    const direct = await policy({ orgId: a.orgId }, [
      { level: 'device', targetId: d.device },
      { level: 'device', targetId: d.filtered, osFilter: ['windows'] },
      { level: 'device', targetId: d.priority, priority: 5 },
      { level: 'device', targetId: d.created, createdAt: T1 },
      { level: 'device', targetId: d.fullTie },
    ]);
    const rival = await policy({ orgId: a.orgId }, [
      { level: 'device', targetId: d.priority, priority: 1, createdAt: T1 },
      { level: 'device', targetId: d.created },
      { level: 'device', targetId: d.fullTie },
    ]);
    await policy({ orgId: a.orgId }, [{ level: 'device', targetId: d.inactive }], 'inactive');
    const foreign = await policy({ partnerId: b.partnerId }, [{ level: 'partner', targetId: b.partnerId }]);

    const missing = randomUUID();
    const ids = Object.values(d);
    await withSystemDbAccessContext(async () => {
      const winners = await resolveSoftwarePolicyWinnersForDevices([...ids, missing, ids[0]!]);
      expect(winners.size).toBe(ids.length + 1);
      expect(winners.get(missing)).toBeNull();
      const tieWinner = [direct.assignmentIds[4]!, rival.assignmentIds[2]!].sort()[0] === direct.assignmentIds[4] ? direct : rival;
      expect(Object.fromEntries(Object.entries(d).map(([name, id]) => [name, winners.get(id)?.featurePolicyId ?? null]))).toEqual({
        partner: partnerWide.softwareId,
        organization: org.softwareId,
        site: site.softwareId,
        group: group.softwareId,
        device: direct.softwareId,
        filtered: site.softwareId,
        priority: rival.softwareId,
        created: rival.softwareId,
        fullTie: tieWinner.softwareId,
        inactive: site.softwareId,
        foreign: foreign.softwareId,
        none: null,
      });
      for (const id of ids) expect(winners.get(id)).toEqual(await resolveSoftwarePolicyWinnerForDevice(id));
    });
  });

  it('sends the same number of statements for 3 devices as for 30', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 30; i += 1) ids.push(await device(a));
    const org = await policy({ orgId: a.orgId }, [{ level: 'organization', targetId: a.orgId }]);

    await withSystemDbAccessContext(async () => {
      const few = await countStatements(() => resolveSoftwarePolicyWinnersForDevices(ids.slice(0, 3)));
      const many = await countStatements(() => resolveSoftwarePolicyWinnersForDevices(ids));
      expect(few.statements).toBeGreaterThan(0);
      expect(many.statements).toBe(few.statements);
      expect([...many.result.values()].map((winner) => winner?.featurePolicyId)).toEqual(ids.map(() => org.softwareId));
    });
  });
});
