/**
 * Announces which security facts a write of a device's `security_status` row
 * changed, so that only the device groups using them are worked out again. A
 * report that changes no fact queues nothing.
 */
import { isDeepStrictEqual } from 'node:util';
import { eq } from 'drizzle-orm';
import { DEVICE_FACTS } from '@breeze/shared';
import { db } from '../../db';
import { securityStatus } from '../../db/schema';
import { requestDeviceGroupReevaluationAfterCommit } from '../../jobs/deviceGroupJobs';
import { changedFactFields, readFactValues } from './changes';

/** The family's facts by their name in the projection (`firewallEnabled`). */
export const SECURITY_FACT_NAMES: readonly string[] =
  DEVICE_FACTS.security.fields.map((field) => field.key.slice(DEVICE_FACTS.security.projection.length + 1));

/**
 * Every column a report writes that a security fact is read from. A fact that
 * reads another one must add it here, or its changes are not announced
 * (securityFactReevaluation.integration.test.ts changes each column to check).
 */
export const securityFactColumns = () => ({
  provider: securityStatus.provider,
  realTimeProtection: securityStatus.realTimeProtection,
  threatCount: securityStatus.threatCount,
  firewallEnabled: securityStatus.firewallEnabled,
  encryptionStatus: securityStatus.encryptionStatus,
  encryptionDetails: securityStatus.encryptionDetails,
  localAdminSummary: securityStatus.localAdminSummary,
  passwordPolicySummary: securityStatus.passwordPolicySummary,
});
export type SecurityFactColumns = Pick<typeof securityStatus.$inferSelect, keyof ReturnType<typeof securityFactColumns>>;

/**
 * Runs `write`, which stores the device's security report with `facts` in it,
 * and requests a re-evaluation of the device's groups for the facts it
 * changed, once the caller's transaction has committed (a rolled back one
 * announces nothing). A report that brings the stored `facts` again can change
 * none, so it is only written. Any other is written between two reads of the
 * device's security facts.
 *
 * The row lock makes reports of one device follow one another, so each
 * compares with what the one before it stored: the lock statement returns the
 * row as it is once the lock is held. It is a statement of its own, so the
 * first read, a later statement, sees that row too. It is the lock the upsert
 * of an existing row takes anyway, only taken earlier. A first report has no
 * row to lock: two at once may both announce, and the job reads what is stored
 * when it runs.
 */
export async function withSecurityFactChanges<T>(
  deviceId: string, orgId: string, write: () => Promise<T>, facts: SecurityFactColumns,
): Promise<T> {
  // Loaded on first use, before the lock: the projection brings the device
  // list's modules with it, which the agent routes do not need to start.
  const { securityStatusProjection } = await import('../deviceListQuery/projections/securityStatus');
  const [stored] = await db.select(securityFactColumns()).from(securityStatus)
    .where(eq(securityStatus.deviceId, deviceId)).for('no key update');
  // Through JSON, as the jsonb columns were: undefined values are gone.
  if (stored && isDeepStrictEqual(stored, JSON.parse(JSON.stringify(facts)))) return write();
  const before = await readFactValues(securityStatusProjection, SECURITY_FACT_NAMES, deviceId);
  const result = await write();
  const changedFields = changedFactFields(before, await readFactValues(securityStatusProjection, SECURITY_FACT_NAMES, deviceId));
  if (changedFields.length > 0) {
    requestDeviceGroupReevaluationAfterCommit({
      deviceId, orgId, eventType: 'device.updated', changedFields, reason: 'security_status_change',
    });
  }
  return result;
}
