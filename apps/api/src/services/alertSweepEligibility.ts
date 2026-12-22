import { and, eq, ne, type SQL } from 'drizzle-orm';

import { db } from '../db';
import { devices, organizations } from '../db/schema';
import { isUnassignedPoolOrgType } from './unassignedPool/orgType';
import { notHoldingOrgCondition, notParkedDeviceCondition } from './unassignedPool/selectorPredicate';

/**
 * Which devices alert evaluation runs on. One definition, read by the minute
 * sweep (`jobs/alertWorker.ts`), the network_check and disk_runway org sweeps,
 * and the evaluator's run-time re-check:
 *
 *   - the org is `active` (not suspended, trial, churned, offboarding, ...);
 *   - the org is not the Quick Support org (a borrowed machine, never paged on);
 *   - the org is not the holding org (`unassigned_pool`): parked
 *     devices raise no alerts;
 *   - the device is not ephemeral.
 *
 * Sweeps compose the SQL conditions; one-row checks use the predicates.
 * `alertSweepEligibility.contract.test.ts` proves both forms agree for every
 * org status, org type and ephemeral flag, and that the sweeps keep no copy.
 *
 * Online status and recent metrics are deliberately NOT part of it: the
 * network_check and disk_runway passes evaluate offline devices on purpose.
 */
const ELIGIBLE_ORG_STATUS = 'active';
const QUICK_SUPPORT_ORG_TYPE = 'quick_support';

/** Org-level condition, for queries that enumerate or join `organizations`. */
export function alertEligibleOrgCondition(): SQL {
  return and(
    eq(organizations.status, ELIGIBLE_ORG_STATUS),
    ne(organizations.type, QUICK_SUPPORT_ORG_TYPE),
    notHoldingOrgCondition(),
  )!;
}

/**
 * Device-level condition on `devices` (not ephemeral, not parked). Compose it
 * with an org-level filter: on its own it does not check org status.
 */
export function alertEligibleDeviceCondition(): SQL {
  return and(
    eq(devices.isEphemeral, false),
    notParkedDeviceCondition(),
  )!;
}

/** Org-level predicate over an already-read org row. */
export function isAlertEligibleOrg(org: { status: string | null; type: string | null }): boolean {
  return org.status === ELIGIBLE_ORG_STATUS
    && org.type !== QUICK_SUPPORT_ORG_TYPE
    && !isUnassignedPoolOrgType(org.type);
}

/** Device-level predicate over a device row joined to its org. */
export function isAlertEligibleDeviceRow(row: {
  isEphemeral: boolean | null;
  orgStatus: string | null;
  orgType: string | null;
}): boolean {
  return isAlertEligibleOrg({ status: row.orgStatus, type: row.orgType })
    && row.isEphemeral === false;
}

/**
 * Whether a queued device may be evaluated right now. An `evaluate-device` job
 * is queued up to a minute before it runs, and may also come from an
 * on-demand trigger, so the evaluator re-checks at run time rather than
 * trusting the moment the job was queued. Reads in the caller's context; the
 * evaluator calls it inside its own system context.
 */
export async function isDeviceEligibleForAlertEvaluation(deviceId: string): Promise<boolean> {
  const [row] = await db
    .select({
      isEphemeral: devices.isEphemeral,
      orgStatus: organizations.status,
      orgType: organizations.type,
    })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(eq(devices.id, deviceId))
    .limit(1);

  return row ? isAlertEligibleDeviceRow(row) : false;
}
