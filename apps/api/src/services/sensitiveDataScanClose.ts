import { and, eq, sql } from 'drizzle-orm';
import type { db } from '../db';
import { sensitiveDataScans } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';

/**
 * Fail the sensitive-data scan a `sensitive_data_scan` command was for, when no
 * result will come: the command was cancelled, expired undelivered or timed
 * out. The scan is `running` from dispatch on, and a running scan holds one of
 * the org's and the device's scan slots (jobs/sensitiveDataJobs.ts).
 *
 * Compare-and-set on `running`, so a result that landed first keeps its
 * outcome. A real result that arrives later still overwrites this one
 * (handleSensitiveDataCommandResult). Shared by commandCancelPropagation.ts and
 * the stale-command reaper.
 */
export async function failSensitiveDataScanWithoutResult(
  executor: Pick<typeof db, 'update'>,
  params: { payload: Record<string, unknown> | null; error: string; completedAt: Date },
): Promise<void> {
  const scanId = params.payload?.scanId;
  if (typeof scanId !== 'string' || !PG_UUID_REGEX.test(scanId)) return;
  const dispatch = sql`COALESCE(${sensitiveDataScans.summary}->'dispatch', '{}'::jsonb) || ${JSON.stringify({
    failedAt: params.completedAt.toISOString(),
    error: params.error,
  })}::jsonb`;
  await executor
    .update(sensitiveDataScans)
    .set({
      status: 'failed',
      completedAt: params.completedAt,
      summary: sql`COALESCE(${sensitiveDataScans.summary}, '{}'::jsonb) || jsonb_build_object('dispatch', ${dispatch})`,
    })
    .where(and(eq(sensitiveDataScans.id, scanId), eq(sensitiveDataScans.status, 'running')));
}
