import { AsyncLocalStorage } from 'node:async_hooks';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db';
import { devices, discoveredAssets } from '../../db/schema';
import { resolveMonitorsForDevice, type MonitorResolution } from './monitorResolver';

/**
 * How many of an org's devices (most recently seen first) the monitor-aware
 * fallback below will test against the policy resolver before giving up. Only
 * paid when the legacy pick is outside the monitor's attachment scope.
 */
export const NETWORK_CHECK_ALERT_DEVICE_FALLBACK_SCAN = 100;

/**
 * THE device a network check's alert attaches to, for one running org (#6353).
 *
 * Lifted from `jobs/monitorWorker.ts` so the legacy network worker and the
 * `network_check` monitor path agree on the same device: a check is one probe
 * per org, so it raises ONE alert per org — on the asset's linked device when
 * it has one, else the most recently seen non-ephemeral device in the asset's
 * site, else in the org. Offline devices are eligible on purpose: the probe
 * runs from some other agent, so the alert device's own status says nothing
 * about the check.
 *
 * `orgId` is the RUNNING org (the device's), never the definition owner, which
 * is NULL for a partner-wide check.
 */
export async function resolveNetworkCheckAlertDevice(check: {
  orgId: string;
  assetId: string | null;
}): Promise<string | null> {
  let preferredSiteId: string | null = null;

  if (check.assetId) {
    // The link counts only when the linked device is in the running org: the
    // FK is single-column, so a link can name a device of another org (for
    // example one that has since moved), and that device must never carry this
    // org's network alert.
    const [asset] = await db
      .select({
        linkedDeviceId: devices.id,
        siteId: discoveredAssets.siteId,
      })
      .from(discoveredAssets)
      .leftJoin(devices, and(
        eq(devices.id, discoveredAssets.linkedDeviceId),
        eq(devices.orgId, check.orgId),
      ))
      .where(and(eq(discoveredAssets.id, check.assetId), eq(discoveredAssets.orgId, check.orgId)))
      .limit(1);

    if (asset?.linkedDeviceId) {
      return asset.linkedDeviceId;
    }

    preferredSiteId = asset?.siteId ?? null;
  }

  if (preferredSiteId) {
    const [siteDevice] = await db
      .select({ id: devices.id })
      .from(devices)
      .where(and(
        eq(devices.orgId, check.orgId),
        eq(devices.isEphemeral, false),
        eq(devices.siteId, preferredSiteId),
      ))
      .orderBy(desc(devices.lastSeenAt), desc(devices.enrolledAt))
      .limit(1);

    if (siteDevice?.id) {
      return siteDevice.id;
    }
  }

  const [orgDevice] = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(eq(devices.orgId, check.orgId), eq(devices.isEphemeral, false)))
    .orderBy(desc(devices.lastSeenAt), desc(devices.enrolledAt))
    .limit(1);

  return orgDevice?.id ?? null;
}

/** Reads a device's monitor resolution. The sweep passes one that resolves each device once per pass (#14572). */
export type MonitorResolutionReader = (deviceId: string) => Promise<MonitorResolution>;

/**
 * Whether `monitorId` is attached — through some configuration policy — and
 * enabled for `deviceId`. `device_missing` and a disabled winner are both "no".
 */
async function monitorResolvesForDevice(monitorId: string, deviceId: string, resolve: MonitorResolutionReader): Promise<boolean> {
  const resolution = await resolve(deviceId);
  if (resolution.kind !== 'resolved') return false;
  return resolution.monitors.some((m) => m.monitorId === monitorId && m.enabled);
}

/**
 * The alert device for a MONITOR-managed network check (#6353): the legacy
 * pick above, unless the monitor's configuration-policy attachment does not
 * reach that device — then the most recently seen non-ephemeral device in
 * the org that the monitor DOES resolve for.
 *
 * Why the extra step: the legacy rule predates policies and only knows the
 * org, the asset and recency. A `network_check` attached at site, device-group
 * or device level reaches a subset of the org, and `getApplicableRules` only
 * evaluates a monitor rule for a device the resolver says it is enabled for.
 * Without this, an org-wide recency pick outside that subset would evaluate
 * nothing — the same silent no-alert the issue was filed for. The sweep
 * (which chooses where to evaluate) calls THIS function and hands its choice to
 * the handler gate (which refuses every other device) through
 * {@link runWithNetworkCheckAlertDevices}; outside a sweep the gate calls it
 * itself. So they cannot disagree by construction.
 *
 * Cost: one policy resolution for the legacy pick (the common, org-level case
 * stops there); the fallback scan runs one resolution per candidate device,
 * most recent first, bounded by NETWORK_CHECK_ALERT_DEVICE_FALLBACK_SCAN.
 */
export async function resolveNetworkCheckAlertDeviceForMonitor(check: {
  orgId: string;
  assetId: string | null;
  monitorId: string;
}, resolve: MonitorResolutionReader = (deviceId) => resolveMonitorsForDevice(deviceId)): Promise<string | null> {
  const legacyPick = await resolveNetworkCheckAlertDevice({ orgId: check.orgId, assetId: check.assetId });
  if (!legacyPick) return null;
  if (await monitorResolvesForDevice(check.monitorId, legacyPick, resolve)) return legacyPick;

  const candidates = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(eq(devices.orgId, check.orgId), eq(devices.isEphemeral, false)))
    .orderBy(desc(devices.lastSeenAt), desc(devices.enrolledAt))
    .limit(NETWORK_CHECK_ALERT_DEVICE_FALLBACK_SCAN);

  for (const candidate of candidates) {
    if (candidate.id === legacyPick) continue;
    if (await monitorResolvesForDevice(check.monitorId, candidate.id, resolve)) return candidate.id;
  }
  return null;
}

/** The alert devices one organization's sweep chose, by monitor id. */
interface SweepAlertDevices {
  orgId: string;
  byMonitor: ReadonlyMap<string, string>;
}

const sweepAlertDevices = new AsyncLocalStorage<SweepAlertDevices>();

/** Run `fn` with the alert devices the sweep chose for `orgId`: the verdict handler uses them instead of choosing again (#14572). */
export function runWithNetworkCheckAlertDevices<T>(chosen: SweepAlertDevices, fn: () => Promise<T>): Promise<T> {
  return sweepAlertDevices.run(chosen, fn);
}

/** The alert device the surrounding sweep chose; undefined outside a sweep, for another organization, or for a monitor it did not choose for. */
export function sweepAlertDeviceFor(orgId: string, monitorId: string): string | undefined {
  const chosen = sweepAlertDevices.getStore();
  return chosen?.orgId === orgId ? chosen.byMonitor.get(monitorId) : undefined;
}
