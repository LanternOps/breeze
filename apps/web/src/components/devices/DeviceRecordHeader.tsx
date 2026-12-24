import type { ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { EntityLink } from "@/components/shared/EntityLink";
import type { RecordHeaderSpec } from "@/components/shared/record";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { formatTimeAgo } from "@/lib/formatTime";
import DeviceBackupActivityBadge from "../backup/DeviceBackupActivityBadge";
import { STATUS_PILL, type StatusPillRole } from "../billing/shared/statusPillRoles";
import MacOSPermissionsBanner from "./MacOSPermissionsBanner";
import PossibleReplacementBanner from "./PossibleReplacementBanner";
import RebootScheduledBadge from "./RebootScheduledBadge";
import ReinstalledBadge from "./ReinstalledBadge";
import UninstallStateBadge from "./UninstallStateBadge";
import { connectionStatus, maintenanceEnd, showsMaintenance } from "./deviceConnection";
import type { Device, DeviceStatus } from "./deviceTypes";
import { formatOsLabel } from "./formatOsLabel";
import { DeviceIsolationBadge } from "./networkIsolation/IsolationBadge";

// Record links in the location line: foreground colour plus a quiet resting
// underline, so they are distinguishable from the plain text beside them
// (#9026). Below md they also get a 32px tap height (#9028).
const LOCATION_LINK =
  "text-foreground underline decoration-muted-foreground/50 underline-offset-4 hover:decoration-foreground max-md:inline-flex max-md:min-h-[32px] max-md:items-center";

const PILL = "inline-flex shrink-0 items-center rounded-full border px-2.5 py-1 text-xs font-medium";

const STATUS_ROLE: Record<DeviceStatus, StatusPillRole> = {
  online: "success",
  offline: "danger",
  maintenance: "warning",
  decommissioned: "neutral",
  quarantined: "warning",
  updating: "info",
  pending: "neutral",
  unknown: "neutral",
};

const statusLabels: Record<DeviceStatus, string> = {
  online: "Online",
  offline: "Offline",
  maintenance: "Maintenance",
  decommissioned: "Removed",
  quarantined: "Quarantined",
  updating: "Updating",
  pending: "Pending",
  // No detail page exists for a manual asset in v1 (#4622 W04 spec), and
  // `unknown` is only produced for unprobed network rows (#5213), so this
  // never renders today — kept for the shared DeviceStatus exhaustiveness.
  unknown: "Unknown",
};

export const deviceName = (device: Device): string => device.displayName || device.hostname;

/** Whether `lastSeen` is a date at all ("" for a device that never reported). */
export const hasLastSeen = (device: Device): boolean =>
  device.lastSeen !== "" && !Number.isNaN(new Date(device.lastSeen).getTime());

/**
 * The action row is much wider than other records' until its actions move into
 * More, so it stays under the title up to 2xl. The title column takes the full
 * width: the facts row in it measures how much fits on its one line.
 */
export const DEVICE_HEADER_CLASS =
  "[&>header]:md:flex-col [&>header]:2xl:flex-row [&>header>div:first-child]:w-full [&>header>div:first-child]:2xl:flex-1 " +
  "[&>header>div:last-child]:md:justify-start [&>header>div:last-child]:2xl:max-w-[70%] [&>header>div:last-child]:2xl:justify-end";

export interface DeviceHeaderOptions {
  /** The record is in another organization than the one the user works in (#9027). */
  scopeMismatch: boolean;
  onSwitchToDeviceOrg?: () => void;
  /** The one-line identity strip (`DeviceHeaderFacts`). */
  identityStrip: ReactNode;
  /** `DeviceActions`, which draws its own buttons and menu. */
  actions: ReactNode;
}

/** The device as the shared record header shows it. */
export function useDeviceHeader(
  device: Device,
  { scopeMismatch, onSwitchToDeviceOrg, identityStrip, actions }: DeviceHeaderOptions,
): RecordHeaderSpec<Device> {
  const { t } = useTranslation("devices");
  const name = deviceName(device);
  // "Offline · last seen 25 minutes ago": state first when the machine is gone.
  const connection = connectionStatus(device);
  const statusText =
    connection === "offline" && hasLastSeen(device)
      ? t("deviceDetails.offlineLastSeen", { ago: formatTimeAgo(device.lastSeen) })
      : statusLabels[connection];
  // Beside the connection state, never instead of it: a heartbeat says "online" all through the window.
  const inMaintenance = showsMaintenance(device);
  const maintenanceUntil = inMaintenance ? maintenanceEnd(device) : null;

  return {
    title: name,
    testIds: { identity: "device-header-subline" },
    heading: {
      clamp: true,
      // Not `status`: that pill's text starts with a hidden "Status:", and this one is read as its state alone.
      edit: (
        <>
          <span data-testid="device-status-pill" className={`${PILL} ${STATUS_PILL[STATUS_ROLE[connection]]}`}>
            {statusText}
          </span>
          {inMaintenance && (
            <span data-testid="device-maintenance-badge" className={`${PILL} ${STATUS_PILL.warning}`}>
              {t("deviceList.statuses.full.maintenance")}
            </span>
          )}
        </>
      ),
    },
    // One name in the title; the hostname appears once, here, only when it differs.
    identity: [
      ...(device.hostname && device.hostname !== name
        ? [{ label: t("deviceRecord.hostname"), value: device.hostname, mono: true, testId: "device-header-hostname" }]
        : []),
      { label: t("deviceRecord.os"), value: formatOsLabel(device.os, device.osVersion, device.osBuild) },
      ...(device.agentVersion ? [{ label: t("deviceRecord.agent"), value: device.agentVersion }] : []),
    ],
    // The location line below says whose it is, organization and site in one sentence.
    scope: { orgId: null },
    facts: [
      <p data-testid="device-header-location" className="basis-full text-sm text-muted-foreground">
        <Trans
          t={t}
          i18nKey="deviceDetails.locatedIn"
          components={{
            org: (
              <EntityLink
                kind="org"
                id={device.orgId}
                name={device.orgName}
                className={device.orgId ? LOCATION_LINK : undefined}
              />
            ),
            site: (
              <EntityLink
                kind="site"
                id={device.siteId}
                name={device.siteName}
                className={device.siteId ? LOCATION_LINK : undefined}
              />
            ),
          }}
        />
      </p>,
      maintenanceUntil && (
        <p data-testid="device-maintenance-window" className="basis-full text-sm break-words text-muted-foreground">
          {t("deviceRecord.maintenanceUntil", { date: formatDateTime(maintenanceUntil) })}
          {device.maintenanceReason && (
            <> {t("deviceRecord.maintenanceReason", { reason: device.maintenanceReason })}</>
          )}
        </p>
      ),
      // Not a live region: it describes the page, it is not an event.
      scopeMismatch && (
        <p
          data-testid="device-scope-cue"
          className="flex basis-full flex-wrap items-center gap-x-1.5 text-sm text-muted-foreground"
        >
          <span>{t("deviceDetails.scopeCue.viewing", { org: device.orgName })}</span>
          {onSwitchToDeviceOrg && (
            <>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                data-testid="device-scope-switch"
                onClick={onSwitchToDeviceOrg}
                className="font-medium text-foreground underline decoration-muted-foreground/50 underline-offset-4 hover:decoration-foreground"
              >
                {t("deviceDetails.scopeCue.switch", { org: device.orgName })}
              </button>
            </>
          )}
        </p>
      ),
      // "Removed" says the record was offboarded; this says what happened to
      // the agent on the actual machine (#3987). Nothing for any other device.
      <UninstallStateBadge uninstall={device.uninstall} status={device.status} />,
      // #8318: this record took over a reinstalled machine.
      <ReinstalledBadge lastReattachedAt={device.lastReattachedAt} />,
      <DeviceIsolationBadge deviceId={device.id} />,
      <DeviceBackupActivityBadge deviceId={device.id} orgId={device.orgId || undefined} />,
      device.pendingReboot && (
        <span
          data-testid="device-pending-reboot-badge"
          title={t("deviceDetails.theOsReportsAPendingReboot")}
          className={`${PILL} ${STATUS_PILL.warning}`}
        >
          {t("deviceDetails.rebootPending")}
        </span>
      ),
      // A restart BOOKED for a specific instant (#3207 W5): the complement of
      // the OS-level "reboot pending" flag beside it, not a replacement for it.
      <RebootScheduledBadge
        rebootScheduledAt={device.rebootScheduledAt}
        rebootDeadline={device.rebootDeadline}
        rebootSource={device.rebootSource}
        rebootDeferralsUsed={device.rebootDeferralsUsed}
        rebootMaxDeferrals={device.rebootMaxDeferrals}
      />,
      // Model, serial, LAN IP, warranty, contact, placement and linked network
      // assets (see DeviceHeaderFacts for the test a fact must pass to be here).
      <div className="min-w-0 basis-full empty:hidden">{identityStrip}</div>,
    ],
    banners: [
      ...(device.os === "macos" ? [<MacOSPermissionsBanner deviceId={device.id} osType={device.os} />] : []),
      // Collision enrollment review (#2764).
      ...(device.possibleReplacementOfDeviceId
        ? [
            <PossibleReplacementBanner
              possibleReplacementOfDeviceId={device.possibleReplacementOfDeviceId}
              sourceDeviceId={device.id}
              sourceOrgId={device.orgId || undefined}
            />,
          ]
        : []),
    ],
    actions: [],
    aside: actions,
  };
}
