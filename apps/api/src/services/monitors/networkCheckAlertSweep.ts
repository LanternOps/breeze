import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { db, withDbTransaction, withDbTransactionIfHeld } from '../../db';
import { monitorDeviceState, networkMonitors, organizations } from '../../db/schema';
import { evaluateNetworkCheckAlertsForDevice } from '../alertService';
import { detachMonitorFromDevice } from './episodeService';
import { loadAlertEvaluationPolicies, type AlertEvaluationPolicies } from '../alertEvaluationPolicySet';
import { resolveMonitorsForDevice, type MonitorResolution } from './monitorResolver';
import { resolveNetworkCheckAlertDeviceForMonitor, runWithNetworkCheckAlertDevices } from './networkCheckAlertDevice';
import { captureException } from '../sentry';
import { alertEligibleOrgCondition, isAlertEligibleOrg } from '../alertSweepEligibility';

/**
 * #6353 — the device-independent `network_check` alert sweep.
 *
 * A `network_check` monitor compiles to ONE managed `network_monitors` row that
 * `monitorWorker` probes once per running org and writes back to
 * `network_monitor_results`. Its verdict is therefore the ORG's, not any
 * device's, and the per-device alert sweep (`jobs/alertWorker.ts`
 * `evaluate-device`) is the wrong shape for it twice over: it visits every
 * ONLINE device the policy reaches (N alerts for N devices), and it never
 * visits an offline one (no alert at all when the check's alert device is
 * down).
 *
 * This sweep runs once per org per `evaluate-all` tick instead:
 *   1. every active managed check that runs for the org — its own rows plus
 *      its partner's partner-wide rows (`org_id NULL`), fanned out by the
 *      DEVICE org's partner exactly as `monitorWorker.selectDueMonitorJobs`
 *      fans the probe itself;
 *   2. ONE alert device per check, chosen by the legacy network worker's rule
 *      constrained to the monitor's policy attachment
 *      (`resolveNetworkCheckAlertDeviceForMonitor`; offline devices eligible);
 *   3. one `evaluateNetworkCheckAlertsForDevice` pass per distinct alert
 *      device, which runs the ordinary monitor pipeline (resolution through
 *      the device's configuration policies, episode seam, cooldown, dedupe)
 *      for just those checks;
 *   4. any open episode a check still holds on a device that is no longer its
 *      alert device is closed as `monitor_detached`, so the alert device can
 *      move (a newer device enrolls) without a stranded episode.
 *
 * Each device is resolved ONCE per org per tick (#14572), whichever check asks
 * first: the choice of the alert device, the evaluation on it and the verdict
 * handler all use that one resolution. Nothing is kept for the next tick or
 * shared with another org.
 *
 * Runs in ONE system transaction per org, held by the alert worker; nothing
 * here escalates further. Everything whose failure is caught below runs in a
 * savepoint with the catch outside it (#14949), or one failed statement would
 * refuse the whole org's commit: one savepoint per check for the choice of its
 * device, one per device, and one per check inside the evaluation. An alert
 * undone by a savepoint is never announced: its event is staged on its own row
 * and published from that row after the commit.
 */

/**
 * The orgs that have at least one active managed network check running for
 * them: each org-owned check's own org, plus every org under the partner of a
 * partner-wide check. Only active, non-quick-support orgs — the same set the
 * per-device sweep visits. Pure read; the caller owns the DB context.
 */
export async function selectNetworkCheckOrgIds(): Promise<string[]> {
  const managed = await db
    .select({ orgId: networkMonitors.orgId, partnerId: networkMonitors.partnerId })
    .from(networkMonitors)
    .where(and(isNotNull(networkMonitors.managedByMonitorId), eq(networkMonitors.isActive, true)));

  if (managed.length === 0) return [];

  const ownOrgIds = [...new Set(managed.map((m) => m.orgId).filter((id): id is string => !!id))];
  const partnerIds = [...new Set(
    managed.filter((m) => m.orgId === null && m.partnerId).map((m) => m.partnerId as string),
  )];

  const membership = [];
  if (ownOrgIds.length > 0) membership.push(inArray(organizations.id, ownOrgIds));
  if (partnerIds.length > 0) membership.push(inArray(organizations.partnerId, partnerIds));
  if (membership.length === 0) return [];

  const orgs = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(
      or(...membership),
      alertEligibleOrgCondition(),
    ));

  return orgs.map((o) => o.id);
}

interface SweptDevice {
  resolution: MonitorResolution;
  /** For the evaluation; undefined when the device is gone (it then finds that itself). */
  policies: AlertEvaluationPolicies | undefined;
}

/** Reads each device's policy and monitors once. For ONE org's pass; a failed read is not kept. */
function createDeviceReader(): (deviceId: string) => Promise<SweptDevice> {
  const read = new Map<string, SweptDevice>();
  return async (deviceId) => {
    const known = read.get(deviceId);
    if (known) return known;
    const loaded = await loadAlertEvaluationPolicies(deviceId);
    const resolution = await resolveMonitorsForDevice(deviceId, db, loaded);
    const device: SweptDevice = { resolution, policies: loaded && { ...loaded, monitorResolution: resolution } };
    read.set(deviceId, device);
    return device;
  };
}

export interface NetworkCheckOrgSweepResult {
  orgId: string;
  /** Managed checks that run for this org. */
  checks: number;
  /** Distinct alert devices evaluated. */
  devicesEvaluated: number;
  /** Checks with no eligible alert device in the org (nothing to attach an alert to). */
  checksWithoutDevice: number;
  /** Checks whose alert-device resolution or evaluation failed; reported, skipped this tick. */
  checksFailed: number;
  /** Alert devices whose evaluation threw; their checks are not detach-swept this tick. */
  devicesFailed: number;
  /** Stale open episodes closed because the alert device moved. */
  staleEpisodesDetached: number;
  alertIds: string[];
}

/**
 * Evaluate every managed network check that runs for `orgId`, once each, on
 * its alert device. Must be called inside the alert worker's system DB
 * context (`jobs/alertWorker.ts` wraps the job the same way as
 * `evaluate-device`).
 */
export async function evaluateNetworkCheckAlertsForOrg(orgId: string): Promise<NetworkCheckOrgSweepResult> {
  const result: NetworkCheckOrgSweepResult = {
    orgId,
    checks: 0,
    devicesEvaluated: 0,
    checksWithoutDevice: 0,
    checksFailed: 0,
    devicesFailed: 0,
    staleEpisodesDetached: 0,
    alertIds: [],
  };

  const [org] = await db
    .select({ id: organizations.id, partnerId: organizations.partnerId, status: organizations.status, type: organizations.type })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  // A miss is a deny, and an org that stopped qualifying between enqueue and
  // run (deactivated, or a quick-support org) is skipped like the per-device
  // sweep skips it.
  if (!org || !isAlertEligibleOrg(org)) return result;

  // Own checks OR the partner's partner-wide checks — never `eq(orgId)` alone,
  // which silently matches nothing for an `org_id NULL` definition.
  const ownership = org.partnerId
    ? sql`(${networkMonitors.orgId} = ${orgId} OR (${networkMonitors.orgId} IS NULL AND ${networkMonitors.partnerId} = ${org.partnerId}))`
    : eq(networkMonitors.orgId, orgId);

  const checks = await db
    .select({
      id: networkMonitors.id,
      assetId: networkMonitors.assetId,
      monitorId: networkMonitors.managedByMonitorId,
    })
    .from(networkMonitors)
    .where(and(
      isNotNull(networkMonitors.managedByMonitorId),
      eq(networkMonitors.isActive, true),
      ownership,
    ));

  result.checks = checks.length;
  if (checks.length === 0) return result;

  // ONE alert device per check. Group by device so an org whose checks all
  // land on the same device (the common case: no asset binding) costs one
  // resolution pass, not one per check.
  const readDevice = createDeviceReader();
  const alertDeviceByMonitor = new Map<string, string>();
  const monitorsByDevice = new Map<string, Set<string>>();
  for (const check of checks) {
    const monitorId = check.monitorId as string;
    let deviceId: string | null;
    try {
      deviceId = await withDbTransaction(() => resolveNetworkCheckAlertDeviceForMonitor(
        { orgId, assetId: check.assetId, monitorId },
        async (id) => (await readDevice(id)).resolution,
      ));
    } catch (error) {
      // One check's resolution failure must not cost the org's other checks
      // their evaluation this tick.
      result.checksFailed++;
      console.error(`[NetworkCheckSweep] Error resolving alert device for monitor ${monitorId} (org ${orgId}):`, error);
      captureException(error, undefined, {
        area: 'monitors',
        issue: 'network_check_sweep_resolve_failed',
        orgId,
        monitorId,
      });
      continue;
    }
    if (!deviceId) {
      // No non-ephemeral device the monitor resolves for — common for a
      // partner-wide check fanned out to an org with no devices, so counted
      // (and surfaced by the worker) rather than warned about every minute.
      result.checksWithoutDevice++;
      continue;
    }
    alertDeviceByMonitor.set(monitorId, deviceId);
    const set = monitorsByDevice.get(deviceId) ?? new Set<string>();
    set.add(monitorId);
    monitorsByDevice.set(deviceId, set);
  }

  // Monitors whose alert device was actually evaluated this tick. Only these
  // take part in the stale-episode detach below: a check whose evaluation
  // failed never opened/refreshed its episode, so closing the OLD device's
  // episode for it would turn "not evaluated" into "resolved".
  const evaluatedMonitorIds = new Set<string>();
  for (const [deviceId, monitorIds] of monitorsByDevice) {
    try {
      const { alertIds, failedMonitorIds } = await withDbTransaction(async () => {
        const { policies } = await readDevice(deviceId);
        return runWithNetworkCheckAlertDevices(
          { orgId, byMonitor: alertDeviceByMonitor },
          () => evaluateNetworkCheckAlertsForDevice(deviceId, monitorIds, policies),
        );
      });
      result.devicesEvaluated++;
      result.checksFailed += failedMonitorIds.size;
      result.alertIds.push(...alertIds);
      for (const id of monitorIds) if (!failedMonitorIds.has(id)) evaluatedMonitorIds.add(id);
    } catch (error) {
      // One device's failure must not cost the org's other checks their alert.
      result.devicesFailed++;
      console.error(`[NetworkCheckSweep] Error evaluating network checks for device ${deviceId} (org ${orgId}):`, error);
      captureException(error, undefined, {
        area: 'monitors',
        issue: 'network_check_sweep_device_failed',
        orgId,
        deviceId,
      });
    }
  }

  // The alert device can move (a newer device enrolls, an asset gets linked).
  // Close the episode the check still holds on the OLD device, or it stays
  // open forever: the per-device sweep deliberately never detaches
  // network_check episodes (it does not evaluate them), and the old device is
  // never evaluated by this sweep again.
  //
  // Only the episode: for a check with no linked asset the alert device is
  // the org's most recently seen one, which can change from one sweep to the
  // next while the check is still failing. The monitor has not stopped
  // applying, so its alerts are not retired here (#13081 review).
  const monitorIds = [...evaluatedMonitorIds];
  if (monitorIds.length > 0) {
    let open: Array<{ monitorId: string; deviceId: string }> = [];
    try {
      open = await withDbTransactionIfHeld(() => db
        .select({ monitorId: monitorDeviceState.monitorId, deviceId: monitorDeviceState.deviceId })
        .from(monitorDeviceState)
        .where(and(
          eq(monitorDeviceState.orgId, orgId),
          inArray(monitorDeviceState.monitorId, monitorIds),
          isNotNull(monitorDeviceState.currentEpisodeId),
        )));
    } catch (error) {
      console.error(`[NetworkCheckSweep] Failed to detach stale network check episodes for org ${orgId}:`, error);
      captureException(error, undefined, {
        area: 'monitors',
        issue: 'network_check_sweep_detach_failed',
        orgId,
      });
    }
    for (const row of open) {
      // Belt and braces with the inArray above: never touch a monitor that
      // was not evaluated this tick.
      if (!evaluatedMonitorIds.has(row.monitorId)) continue;
      if (alertDeviceByMonitor.get(row.monitorId) === row.deviceId) continue;
      // One savepoint per pair, caught outside it: a failing pair is reported
      // and retried next tick without rolling back the others, and only a
      // committed detach is counted (#11225, #13081 review).
      try {
        await withDbTransactionIfHeld(() => detachMonitorFromDevice(row.monitorId, row.deviceId));
        result.staleEpisodesDetached++;
      } catch (error) {
        console.error(
          `[NetworkCheckSweep] Failed to detach stale network check episode of monitor ${row.monitorId} on device ${row.deviceId} (org ${orgId}):`,
          error,
        );
        captureException(error, undefined, {
          area: 'monitors',
          issue: 'network_check_sweep_detach_failed',
          orgId,
          monitorId: row.monitorId,
          deviceId: row.deviceId,
        });
      }
    }
  }

  return result;
}
