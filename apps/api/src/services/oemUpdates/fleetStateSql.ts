/**
 * What the Vendor updates fleet reads for one device, as SQL over its
 * `device_oem_update_status` row and its trusted `device_oem_policy_side` row
 * (both unique per device, LEFT JOINed: a device may have neither). Shared by
 * `GET /oem-updates/fleet` and the `oemUpdate` projection of
 * `POST /devices/query` (feature #13852 W6b), so the two cannot disagree.
 *
 * The state itself is `oemDisplayStateSql`, the SQL mirror of
 * `deriveOemDisplayState`; this file only names the columns it reads and the
 * join that decides whether the policy side can be trusted.
 */
import { and, eq, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { OemLane } from '@breeze/shared';
import { deviceOemPolicySide, deviceOemUpdateStatus } from '../../db/schema';
import type { OemDisplayState } from './displayState';
import { oemDisplayStateSql } from './displayStateSql';
import { oemUpdatesFlagOn } from './flags';
import { oemGatesFingerprint, oemPolicySideTrustedCondition } from './policySideGates';

/** One read's clock and gates: every statement of a request evaluates against the same ones. */
export type OemFleetEvaluation = {
  now: Date;
  /** With the flag off, the policy side is left out: no lane is offered, nothing is managed. */
  flagOn: boolean;
  fingerprint: string;
};

/** This process's gates, at `now`. */
export function oemFleetEvaluation(now: Date = new Date()): OemFleetEvaluation {
  const flagOn = oemUpdatesFlagOn();
  return { now, flagOn, fingerprint: flagOn ? oemGatesFingerprint() : '' };
}

/**
 * The join condition of the device's policy side, only when it can be trusted
 * at `now`: computed under this process's gates and not past its rollover.
 * Anything else does not join, so it reads exactly like a device with no row
 * (not managed) and counts as pending.
 */
export function oemPolicySideJoinCondition(evaluation: OemFleetEvaluation, deviceId: AnyColumn | SQL): SQL {
  return and(
    eq(deviceOemPolicySide.deviceId, deviceId),
    evaluation.flagOn ? oemPolicySideTrustedCondition(evaluation.now, evaluation.fingerprint) : sql`false`,
  )!;
}

/** The device's display state at the evaluation's time, over the two LEFT JOINed rows. */
export function oemFleetStateSql(evaluation: OemFleetEvaluation): SQL<OemDisplayState> {
  return oemDisplayStateSql({
    applicability: deviceOemUpdateStatus.applicability,
    rebootPendingSince: deviceOemUpdateStatus.rebootPendingSince,
    lastOutcome: deviceOemUpdateStatus.lastOutcome,
    occurrenceKey: deviceOemUpdateStatus.occurrenceKey,
    attempts: deviceOemUpdateStatus.attempts,
    lastSuccessAt: deviceOemUpdateStatus.lastSuccessAt,
    policy: {
      linkEnabled: deviceOemPolicySide.linkEnabled,
      rebootMode: deviceOemPolicySide.rebootMode,
      occurrenceKey: deviceOemPolicySide.occurrenceKey,
      lastNightStart: deviceOemPolicySide.lastNightStart,
      pastLastNightAt: deviceOemPolicySide.pastLastNightAt,
      managedSince: deviceOemPolicySide.managedSince,
    },
  }, evaluation.now);
}

/**
 * The lane the hardware offers, else a past run's: a device owing a reboot with the
 * flag since turned off still shows under its vendor.
 */
export const oemFleetLaneSql = (): SQL<OemLane | null> =>
  sql<OemLane | null>`COALESCE(${deviceOemPolicySide.offeredLane}, ${deviceOemUpdateStatus.lane})`;

/** No trusted policy side joined (meaningful only with the flag on). */
export const oemFleetPendingSql = (): SQL<boolean> => sql<boolean>`${deviceOemPolicySide.deviceId} IS NULL`;
