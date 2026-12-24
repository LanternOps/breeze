import { and, eq, not, or } from 'drizzle-orm';

import { db } from '../../db';
import { devices } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { siteScopeCondition } from '../../services/aiToolsSiteScope';
import { notParkedDeviceCondition } from '../../services/unassignedPool/selectorPredicate';
import { passwordComplianceCounts, passwordComplianceOf } from './helpers';
import type { StatusRow } from './schemas';

/** Devices of the security reads that no device list shows: Quick Support and parked ones. */
export async function listUnlistedDeviceIds(auth: AuthContext, orgId?: string): Promise<ReadonlySet<string>> {
  const rows = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(
      auth.orgCondition(devices.orgId),
      orgId ? eq(devices.orgId, orgId) : undefined,
      siteScopeCondition(auth, devices.siteId),
      or(eq(devices.isEphemeral, true), not(notParkedDeviceCondition(devices.orgId))),
    ));
  return new Set(rows.map((row) => row.id));
}

/**
 * How many devices comply with the password policy, as the Password Policy page
 * counts them: its rule, over the devices its list shows. The percentage is of the
 * devices that were measured, and null when none was.
 */
export function passwordPolicyShare(rows: readonly StatusRow[], unlisted: ReadonlySet<string>) {
  return passwordComplianceCounts(
    rows.filter((row) => !unlisted.has(row.deviceId)).map((row) => ({ compliance: passwordComplianceOf(row) })),
  );
}
