// services/delivery/missingPolicyChannels.ts
import { sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { escalationPolicies, notificationChannels } from '../../db/schema';

const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

export type MissingChannels = {
  /** The steps, counted from 1, that send to a channel which does not exist. */
  steps: number[];
  /** Those channels, as the policy names them. */
  ids: string[];
};

/**
 * Which channels of these policies do not exist. The caller must have read the policies already. Asked in
 * system scope, so that a channel out of the caller's reach is not taken for a deleted one; nothing about
 * such a channel is answered.
 */
export async function missingPolicyChannels(policyIds: readonly string[]): Promise<(policyId: string) => MissingChannels> {
  const found = new Map<string, MissingChannels>();
  if (policyIds.length > 0) {
    const p = escalationPolicies;
    const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => db.execute<{ policy_id: string; step: number; channel_id: string }>(sql`
      SELECT ${p.id} AS policy_id, step.n::int AS step, channel.value #>> '{}' AS channel_id
      FROM ${p}
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(${p.steps}) = 'array' THEN ${p.steps} ELSE '[]'::jsonb END) WITH ORDINALITY AS step(value, n)
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(step.value -> 'channelIds') = 'array' THEN step.value -> 'channelIds' ELSE '[]'::jsonb END) AS channel(value)
      WHERE ${p.id} IN (${sql.join(policyIds.map((id) => sql`${id}::uuid`), sql`, `)})
        AND jsonb_typeof(channel.value) = 'string'
        AND NOT EXISTS (
          SELECT 1 FROM ${notificationChannels}
          WHERE ${notificationChannels.id} = CASE WHEN channel.value #>> '{}' ~* ${UUID} THEN (channel.value #>> '{}')::uuid END)
      ORDER BY step.n`)));
    for (const row of rows) {
      const policy = found.get(row.policy_id) ?? { steps: [], ids: [] };
      if (!policy.steps.includes(row.step)) policy.steps.push(row.step);
      if (!policy.ids.includes(row.channel_id)) policy.ids.push(row.channel_id);
      found.set(row.policy_id, policy);
    }
  }
  return (policyId) => found.get(policyId) ?? { steps: [], ids: [] };
}
