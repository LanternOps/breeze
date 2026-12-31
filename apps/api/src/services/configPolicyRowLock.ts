import { asc, inArray } from 'drizzle-orm';
import type { db } from '../db';
import { configurationPolicies } from '../db/schema';

/**
 * Taken before a change to what a policy is assigned to or carries, and before
 * the locks on those rows. An edit of the policy has its row first and the
 * export lock of the organizations second (a trigger takes that after each
 * write); the other way round, the two could each wait for the other.
 */
export async function lockConfigPolicies(executor: Pick<typeof db, 'select'>, configPolicyIds: readonly string[]): Promise<void> {
  if (configPolicyIds.length === 0) return;
  await executor.select({ id: configurationPolicies.id }).from(configurationPolicies)
    .where(inArray(configurationPolicies.id, [...new Set(configPolicyIds)]))
    .orderBy(asc(configurationPolicies.id))
    .for('no key update');
}
