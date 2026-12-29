import { sql } from 'drizzle-orm';
import { db } from '../db';

/**
 * The scheduler's insert of one scheduled patch job per policy occurrence.
 *
 * The occurrence key (org, policy, resolved timezone, occurrence) is unique on
 * `patch_jobs` over rows marked `targets.scheduleOccurrenceUnique = true`
 * (index `patch_jobs_schedule_occurrence_unique`). This insert always writes
 * that mark, and does nothing only when that index conflicts: any other unique
 * violation still raises. Drizzle's conflict target takes columns only, so the
 * statement is written out to name the index's expressions and predicate.
 *
 * Returns the new job's id, or null when another scan already created the job
 * for this occurrence.
 */
export type ScheduledOccurrenceJobInput = {
  orgId: string;
  configPolicyId: string;
  ringId: string | null;
  name: string;
  patches: unknown;
  targets: Record<string, unknown> & { resolvedTimezone: string; scheduleOccurrenceKey: string };
  scheduledAt: Date;
  deviceCount: number;
};

export async function insertScheduledOccurrenceJob(
  input: ScheduledOccurrenceJobInput,
): Promise<{ id: string } | null> {
  const targets = { ...input.targets, scheduleOccurrenceUnique: true };
  const result = await db.execute<{ id: string }>(sql`
    INSERT INTO patch_jobs (
      org_id, config_policy_id, ring_id, name, patches, targets,
      status, scheduled_at, devices_total, devices_pending
    ) VALUES (
      ${input.orgId}, ${input.configPolicyId}, ${input.ringId}, ${input.name},
      ${JSON.stringify(input.patches ?? {})}::jsonb, ${JSON.stringify(targets)}::jsonb,
      'scheduled', ${input.scheduledAt.toISOString()}::timestamp,
      ${input.deviceCount}, ${input.deviceCount}
    )
    ON CONFLICT (
      org_id, config_policy_id,
      (targets->>'resolvedTimezone'), (targets->>'scheduleOccurrenceKey')
    ) WHERE (targets->>'scheduleOccurrenceUnique') = 'true'
    DO NOTHING
    RETURNING id
  `);
  const rows = (result as unknown as { rows?: Array<{ id: string }> }).rows
    ?? (result as unknown as Array<{ id: string }>);
  return rows[0] ?? null;
}
