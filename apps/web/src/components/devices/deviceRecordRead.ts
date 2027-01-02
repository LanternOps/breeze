import { canonicalizeTimezone } from "@breeze/shared";
import { i18n } from "@/lib/i18n";
import type { Device, DeviceStatus, OSType } from "./deviceTypes";
import { parseWakeAvailability } from "./deviceRowTransform";
import { hardwareIdentityOrNull } from "./hardwareIdentity";
import { pickLanIp } from "./pickLanIp";
import { hasNoDefaultTool } from "../remote/connectMenuModel";

/**
 * Settles when no newer read runs any more: the answer of an overtaken read is
 * dropped, so its end says nothing about the state on screen. `newest` holds
 * the read that was started last.
 */
export async function untilNewestRead(newest: { current: Promise<unknown> | null }, read: Promise<unknown>): Promise<void> {
  newest.current = read;
  let awaited: Promise<unknown> | null = null;
  while (newest.current && awaited !== newest.current) {
    awaited = newest.current;
    await awaited;
  }
}

let reads = 0;
/**
 * A number for a request that reads a device's state, taken as it is sent. Of
 * two answers about one device the one with the higher number is the newer,
 * whichever came first.
 */
export function nextDeviceRead(): number {
  reads += 1;
  return reads;
}

/**
 * The zone of every time on the record page. None for a name that no clock knows,
 * and for UTC: a site that never chose a zone has it, so it does not say where the site is.
 */
export function chosenTimezone(zone: unknown): string | undefined {
  const known = canonicalizeTimezone(zone);
  return known && known !== "UTC" ? known : undefined;
}

/**
 * The answer of `GET /devices/:id` as the `Device` that the record's actions
 * and dialogs work on. An explicit whitelist: a field left out here is silently
 * missing on the record page and in the device menu of a ticket or an incident.
 */
export function toRecordDevice(data: Record<string, any>): Device {
  // Get latest metrics from recentMetrics array
  const latestMetrics = data.recentMetrics?.[0];

  // Transform API response to match Device type
  return {
    id: data.id,
    hostname: data.hostname ?? data.displayName ?? i18n.t("common:states.unknown"),
    os: (data.osType ?? data.os ?? "windows") as OSType,
    osVersion: data.osVersion ?? "",
    // #9026: the header's "Windows 11 Pro (build 22631)" label.
    osBuild: typeof data.osBuild === "string" ? data.osBuild : undefined,
    status: (data.status ?? "offline") as DeviceStatus,
    cpuPercent: latestMetrics?.cpuPercent ?? 0,
    ramPercent: latestMetrics?.ramPercent ?? 0,
    lastSeen: data.lastSeenAt ?? data.lastSeen ?? "",
    orgId: data.orgId ?? "",
    orgName: data.orgName ?? i18n.t("devices:devicesPage.unknownOrg"),
    siteId: data.siteId ?? "",
    siteName: data.siteName ?? i18n.t("devices:devicesPage.unknownSite"),
    siteTimezone: chosenTimezone(data.siteTimezone),
    agentVersion: data.agentVersion ?? "",
    // Watchdog state for the "Restart agent" confirm (#9234). Same
    // whitelist hazard as the fields below: omit them and the confirm
    // silently says the watchdog has never reported.
    watchdogStatus: data.watchdogStatus ?? null,
    watchdogLastSeen: typeof data.watchdogLastSeen === "string" ? data.watchdogLastSeen : null,
    tags: data.tags ?? [],
    lastUser: data.lastUser ?? undefined,
    uptimeSeconds:
      typeof data.uptimeSeconds === "number"
        ? data.uptimeSeconds
        : (latestMetrics?.uptimeSeconds ?? undefined),
    deviceRole: data.deviceRole ?? undefined,
    // Header identity strip (model / serial / LAN IP). Same whitelist
    // hazard as the fields below: drop these and the header silently
    // shows nothing. Placeholders ("System Serial Number") read as unset.
    manufacturer: hardwareIdentityOrNull(data.hardware?.manufacturer),
    model: hardwareIdentityOrNull(data.hardware?.model),
    serialNumber: hardwareIdentityOrNull(data.hardware?.serialNumber),
    lanIp: pickLanIp(data.networkInterfaces),
    displayName: data.displayName ?? undefined,
    isHeadless: data.isHeadless ?? undefined,
    pendingReboot: data.pendingReboot === true,
    // RMM-QA-176: the manual maintenance lease end. Same dropped-field
    // hazard as possibleReplacementOfDeviceId below — this transform is an
    // explicit whitelist, so omitting it would silently make every leased
    // device look "not in maintenance" to isInMaintenance.
    maintenanceUntil:
      typeof data.maintenanceUntil === "string" ? data.maintenanceUntil : null,
    maintenanceReason:
      typeof data.maintenanceReason === "string" ? data.maintenanceReason : null,
    // The reason and the time in QuarantineNotice.
    quarantinedAt: typeof data.quarantinedAt === "string" ? data.quarantinedAt : null,
    quarantinedReason: typeof data.quarantinedReason === "string" ? data.quarantinedReason : null,
    // Collision enrollment (#2764) — the ONLY input to the review banner.
    // The detail endpoint spreads the whole row (the column is not in
    // SENSITIVE_DEVICE_FIELDS), but this transform is an explicit
    // whitelist, so omitting it here silently kills the banner while every
    // other test stays green — the #800/#1273/#2138 dropped-field mode.
    possibleReplacementOfDeviceId:
      typeof data.possibleReplacementOfDeviceId === "string"
        ? data.possibleReplacementOfDeviceId
        : null,
    // #8318 "Reinstalled on <date>" badge. Same whitelist hazard.
    lastReattachedAt:
      typeof data.lastReattachedAt === "string" ? data.lastReattachedAt : null,
    // #10838: server-decided Wake availability (explicit whitelist).
    wakeAvailability: parseWakeAvailability(data.wakeAvailability),
    desktopAccess: data.desktopAccess ?? undefined,
    remoteAccessPolicy: data.remoteAccessPolicy ?? undefined,
    // #10922 — the Connect button's tool menu. Dropped here, the menu
    // silently never appears (this transform is an explicit whitelist).
    remoteAccessProviders: Array.isArray(data.remoteAccessProviders) ? data.remoteAccessProviders : [],
    remoteAccessDefaultProviderId:
      typeof data.remoteAccessDefaultProviderId === "string" ? data.remoteAccessDefaultProviderId : null,
    noDefaultRemoteTool: hasNoDefaultTool(data),
    // Link-group membership (#2138/#2308). Carried through so the detail
    // page can hide the Linked Profiles tab on an unlinked device (#2865)
    // without a second fetch — the detail endpoint already returns both
    // columns (neither is in SENSITIVE_DEVICE_FIELDS).
    linkGroupId: data.linkGroupId ?? null,
    linkGroupRole: data.linkGroupRole ?? null,
    // Workload host axis (#8193) — the ONLY input to the Workloads tab's
    // visibility. Same dropped-field hazard as the link-group fields: this
    // transform is a whitelist, so omitting it silently hides the tab.
    hostsWorkloads: data.hostsWorkloads === true,
    // What became of the agent-uninstall a Remove queued (#3987 item 7) —
    // the ONLY input to UninstallStateBadge, and the same dropped-field
    // mode as the three fields above: the badge's `undefined` guard means
    // omitting it here renders nothing at all, silently.
    //
    // `?? null` rather than a passthrough is load-bearing. On THIS payload
    // an absent field means "this Remove queued no uninstall", which the
    // badge reports as "left installed"; `undefined` means "this payload
    // does not carry the field" (a device-list row) and says nothing. The
    // detail endpoint always knows, so it must never hand the badge the
    // list row's answer. See the component doc on UninstallStateBadge.
    uninstall: data.uninstall ?? null,
    // RDS per-session helper mode (Task 12) — gates the session pickers
    // added in Tasks 13/14. Not in SENSITIVE_DEVICE_FIELDS, so the
    // detail endpoint's full-row spread already includes it.
    helperLifecycleMode: data.helperLifecycleMode ?? null,
    // Scheduled-restart booking (#3207 W5) — the ONLY input to
    // RebootScheduledBadge. Not in SENSITIVE_DEVICE_FIELDS, so the detail
    // endpoint's full-row spread already includes these; omitting them
    // here silently kills the badge the same way #800/#1273/#2138 did.
    rebootScheduledAt: data.rebootScheduledAt ?? null,
    rebootDeadline: data.rebootDeadline ?? null,
    rebootSource: data.rebootSource ?? null,
    rebootDeferralsUsed:
      typeof data.rebootDeferralsUsed === "number"
        ? data.rebootDeferralsUsed
        : null,
    rebootMaxDeferrals:
      typeof data.rebootMaxDeferrals === "number"
        ? data.rebootMaxDeferrals
        : null,
  };
}
