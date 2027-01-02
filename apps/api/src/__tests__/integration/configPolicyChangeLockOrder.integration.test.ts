/**
 * An edit of a policy writes the policy row and then, by its trigger, takes the
 * export lock of the organizations it reaches. A change to what the policy is
 * assigned to, or carries, takes the same two in the same order, so that the
 * two wait for each other instead of ending in a deadlock.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import { configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceGroups } from '../../db/schema';
import { removeFeatureLink, unassignPolicy, updateAssignment } from '../../services/configurationPolicy';
import { deleteDeviceGroup } from '../../services/deviceGroupDelete';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const codeAuthority = { scriptsExecute: true, devicesExecute: true, mfaSatisfied: true, canAccessOrg: () => true };
const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);

let policyId: string;
let partnerPolicyId: string;
let assignmentId: string;
let linkId: string;
let groupId: string;
let partnerId: string;

beforeEach(async () => {
  ({ id: partnerId } = await createPartner());
  const org = await createOrganization({ partnerId });
  await sys(async () => {
    const [group] = await db.insert(deviceGroups).values({ partnerId, name: `group ${randomUUID()}`, type: 'static' }).returning({ id: deviceGroups.id });
    const [policy, partnerPolicy] = await db.insert(configurationPolicies)
      .values([{ orgId: org.id, name: `policy ${randomUUID()}` }, { partnerId, name: `policy ${randomUUID()}` }]).returning({ id: configurationPolicies.id });
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'warranty', inlineSettings: {} }).returning({ id: configPolicyFeatureLinks.id });
    const [assignment] = await db.insert(configPolicyAssignments)
      .values({ configPolicyId: policy!.id, level: 'organization', targetId: org.id }).returning({ id: configPolicyAssignments.id });
    await db.insert(configPolicyAssignments).values({ configPolicyId: partnerPolicy!.id, level: 'device_group', targetId: group!.id });
    [policyId, partnerPolicyId, assignmentId, linkId, groupId] = [policy!.id, partnerPolicy!.id, assignment!.id, link!.id, group!.id];
  });
});

/** Until another session waits for a lock that `pid` holds. */
async function somebodyWaitsFor(pid: number): Promise<void> {
  for (let n = 0; n < 200; n += 1) {
    const [row] = await getTestDb().execute<{ waiting: number }>(sql`
      SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`);
    if (row!.waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('the change did not wait for the edit');
}

describe('a change of a policy beside an edit of the same policy', () => {
  it.each([
    ['its assignment is edited', () => updateAssignment(assignmentId, policyId, { priority: 7 }, undefined, { codeAuthority }), () => policyId],
    ['its assignment is removed', () => unassignPolicy(assignmentId, policyId, { codeAuthority }), () => policyId],
    ['its feature link is removed', () => removeFeatureLink(linkId, policyId, { codeAuthority }), () => policyId],
    ['a device group of the partner that it is assigned to is deleted', () => deleteDeviceGroup(groupId, { partnerId }, { codeAuthority }), () => partnerPolicyId],
  ] as const)('waits for it when %s; both succeed', async (_what, change, policy) => {
    const id = policy();
    let changed: Promise<unknown> | undefined;
    const edited = getTestDb().transaction(async (tx) => {
      // The edit has the policy row, as its write takes it, and the write itself follows once the change waits.
      await tx.select({ id: configurationPolicies.id }).from(configurationPolicies).where(eq(configurationPolicies.id, id)).for('no key update');
      const [me] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      changed = sys(change as () => Promise<unknown>);
      changed.catch(() => {});
      await somebodyWaitsFor(me!.pid);
      await tx.update(configurationPolicies).set({ name: 'edited' }).where(eq(configurationPolicies.id, id));
    });
    const outcomes = await Promise.allSettled([edited, edited.then(() => changed, () => changed)]);
    expect(outcomes.map((outcome) => (outcome.status === 'rejected' ? String(outcome.reason?.cause ?? outcome.reason) : 'done'))).toEqual(['done', 'done']);
    const [row] = await getTestDb().select({ name: configurationPolicies.name }).from(configurationPolicies).where(eq(configurationPolicies.id, id));
    expect(row!.name).toBe('edited');
  });
});
