import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { useEventStream } from "../../hooks/useEventStream";
import { showToast } from "../shared/Toast";
import { RecordPage, RecordState, type RecordStatus } from "../shared/record";
import { StateRegion, loadErrorFromStatus, loadErrorFromThrown } from "../shared/states";
import DeviceDetails from "./DeviceDetails";
import ActiveSessionsBanner from "../remote/ActiveSessionsBanner";
import ChangeSiteModal from "./ChangeSiteModal";
import RemoveDeviceDialog from "./RemoveDeviceDialog";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import ForcePermanentDeleteDialog, {
  permanentDeleteRequest,
  uninstallNotConfirmedState,
  type UninstallState,
} from "./ForcePermanentDeleteDialog";
import ScriptPickerModal, {
  type Script,
  type ScriptRunAsSelection,
} from "./ScriptPickerModal";
import { toastUnknownScriptOutcome } from "./scriptOutcomeToast";
import MaintenanceModeDialog from "./MaintenanceModeDialog";
import MoveDeviceOrgDialog from "./MoveDeviceOrgDialog";
import { isInMaintenance } from "../../lib/maintenanceResource";
import type { Device, DeviceStatus, OSType } from "./deviceTypes";
import { parseWakeAvailability } from "./deviceRowTransform";
import { hasNoDefaultTool } from "../remote/connectMenuModel";
import type { DeviceActionOptions } from "./DeviceActions";
import { restartBitLockerOptions } from "./restartBitLockerChoice";
import { fetchWithAuth } from "../../stores/auth";
import { hardwareIdentityOrNull } from "./hardwareIdentity";
import { pickLanIp } from "./pickLanIp";
import { useRecentsStore } from "../../stores/recentsStore";
import {
  sendDeviceCommand,
  executeScript,
  exitMaintenanceMode,
  decommissionDevice,
  clearDeviceSessions,
  sendWakeCommand,
  watchWakeOutcome,
  WakeCommandError,
  wakeFriendlyErrorMessage,
} from "../../services/deviceActions";
import { useAiStore } from "@/stores/aiStore";
import { navigateTo } from "@/lib/navigation";
import { useOrgStore } from "@/stores/orgStore";
import { deviceListCrumbHref } from "./deviceListCrumbHref";
import { applyOrgSwitch } from "@/lib/orgSwitch";
import { deviceScriptsHash } from "@/lib/deviceScriptsLink";
import { runAction, ActionError } from "@/lib/runAction";
import { formatDateTime } from "@/lib/dateTimeFormat";
import Breadcrumbs from "../layout/Breadcrumbs";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import IslandErrorBoundary from "../shared/IslandErrorBoundary";
import { revealDeviceTab } from "./revealDeviceTab";
import { admissionReasonMessage } from "../scripts/admissionReason";

type DeviceDetailPageProps = {
  deviceId: string;
};

// #8982: the island used to go fully blank ~1 s after first paint — React 18
// unmounting the root on an uncaught render error from one of the overview
// cards, with nothing on screen and nothing reported. The boundary must sit
// INSIDE the island's React tree (wrapping in the .astro page would make the
// child a separate island passed as static slot HTML, outside the boundary).
export default function DeviceDetailPage(props: DeviceDetailPageProps) {
  return (
    <IslandErrorBoundary island="device-detail">
      <DeviceDetailPageInner {...props} />
    </IslandErrorBoundary>
  );
}

function DeviceDetailPageInner({ deviceId }: DeviceDetailPageProps) {
  const { t } = useTranslation("devices");
  const [device, setDevice] = useState<Device | null>(null);
  // When the newest CPU/RAM sample was taken (null = none in the last 24h), so
  // the header shows "—" instead of a stale or defaulted 0.0% (#9026).
  const [metricsSampledAt, setMetricsSampledAt] = useState<string | null>(null);
  const [status, setStatus] = useState<RecordStatus>("loading");
  // A ref, not state: it holds from the first press, before anything is redrawn.
  const actionInProgress = useRef(false);
  // The same, drawn: the page's own questions wait with it.
  const [sending, setSending] = useState(false);
  const markSending = (on: boolean) => {
    actionInProgress.current = on;
    setSending(on);
  };
  // Devices whose removal waits for Undo or is being sent. A second one would
  // have an Undo of its own, and undoing one would not stop the other.
  const removing = useRef(new Map<string, "undo" | "sending">());
  const refuse = (message: string): false => {
    showToast({ type: "warning", message });
    return false;
  };
  const refuseBusy = () => refuse(t("deviceRecord.actionBusy"));
  // #3987: Remove has to ask what happens to the agent before it runs.
  // DeviceActions asks in its own dialog and passes the answer down; any
  // caller that fires Remove without an answer gets the page's dialog.
  // Set = "asked, not yet answered".
  const [pendingRemove, setPendingRemove] = useState<Device | null>(null);
  // #5023: same gate for Delete permanently. Nothing is restorable afterwards
  // and the bulk version makes the operator type the device count, so a single
  // delete is asked about before the undo toast.
  const [pendingPermanentDelete, setPendingPermanentDelete] =
    useState<Device | null>(null);
  // #11153: the API refused a permanent delete because the agent never
  // confirmed its uninstall; confirming this dialog re-sends with force.
  const [forceDelete, setForceDelete] = useState<{
    device: Device;
    state: UninstallState;
  } | null>(null);
  const [changeSiteOpen, setChangeSiteOpen] = useState(false);
  const [scriptPickerOpen, setScriptPickerOpen] = useState(false);
  const [maintenanceDialogOpen, setMaintenanceDialogOpen] = useState(false);
  const [moveOrgDialogOpen, setMoveOrgDialogOpen] = useState(false);
  // A question still open when the page shows another device was about the one
  // before: it closes unanswered, before anything is drawn (#14902).
  const [askingFor, setAskingFor] = useState(deviceId);
  if (askingFor !== deviceId) {
    setAskingFor(deviceId);
    setPendingRemove(null);
    setPendingPermanentDelete(null);
    setForceDelete(null);
    setChangeSiteOpen(false);
    setScriptPickerOpen(false);
    setMaintenanceDialogOpen(false);
    setMoveOrgDialogOpen(false);
  }

  // Track every in-flight wake watcher so that navigating away aborts the
  // long-running poll loop. Without this, watchWakeOutcome keeps polling
  // /devices/:id for up to 4 minutes after unmount and tries to render a
  // toast / setDevice on a dead component. (Todd's #789 review.) A Set is
  // used because a single device-detail page can only have one wake at a
  // time, but the abstraction matches the multi-target DevicesPage path
  // and is cheap.
  const wakeWatchersRef = useRef<Set<AbortController>>(new Set());
  useEffect(() => {
    const watchers = wakeWatchersRef.current;
    return () => {
      for (const ctrl of watchers) ctrl.abort();
      watchers.clear();
    };
  }, []);

  // Each fetch takes a number; only the newest may apply its result, so two
  // refreshes in a row cannot land out of order and put older data back.
  const fetchSeq = useRef(0);
  const currentDeviceId = useRef<string | null>(deviceId);
  currentDeviceId.current = deviceId;
  // No device once the person has gone to another page: an answer that comes
  // late must not take them away from there or write into its address.
  useEffect(() => {
    currentDeviceId.current = deviceId;
    return () => {
      currentDeviceId.current = null;
    };
  }, [deviceId]);
  // The id in the address may be written in capitals.
  const isShown = (shown: Device) => currentDeviceId.current?.toLowerCase() === shown.id.toLowerCase();

  // `silent` refetches in place: no loading state, and when it fails without an
  // answer the device stays on screen (the edit itself was saved) with a warning
  // that the page may be out of date. A 403 or 404 is an answer about this
  // device, so it is shown either way. Used after an edit in the Details tab, so
  // the header picks up the new display name without unmounting the tab.
  const fetchDevice = useCallback(async (opts?: { silent?: boolean }) => {
    // A late callback of the device shown before this one.
    if (currentDeviceId.current !== deviceId) return;
    const silent = opts?.silent === true;
    const seq = ++fetchSeq.current;
    const superseded = () => seq !== fetchSeq.current;
    try {
      if (!silent) setStatus("loading");

      const response = await fetchWithAuth(`/devices/${deviceId}`);
      if (!response.ok) {
        throw loadErrorFromStatus(response.status, await response.json().catch(() => undefined));
      }

      const data = await response.json();

      // #6501: a 200 response is not on its own proof this was a device row.
      // `/devices/:id` shares its path prefix with several STATIC list
      // routes (e.g. `GET /devices/network`, the network-asset list), and
      // Hono resolves those ahead of the `/:id` matcher — so a page URL like
      // `/devices/network` (no further segment; `pages/devices/[id].astro`
      // captures "network" as id) fetches a `{ data: [...], pagination }`
      // list envelope instead of a device. Every field the transform below
      // reads off that envelope is `undefined`, so it silently renders a
      // "device" made entirely of placeholder defaults ("Unknown" / offline)
      // — complete with live Wake / Run Script / Connect buttons — for a
      // device that was never actually fetched. A real device row always
      // carries its own `id`; treat anything else as not-found.
      if (typeof data?.id !== "string" || data.id.length === 0) {
        // Log which shape we actually got: a list envelope (the #6501 route
        // collision) looks different from a genuinely malformed device row,
        // and both would otherwise render an identical not-found state
        // with nothing in the console to tell a future regression apart
        // from an expected reserved-path collision.
        console.error(
          `[DeviceDetailPage] GET /devices/${deviceId} returned 200 with no device id`,
          { looksLikeListEnvelope: Array.isArray(data?.data), keys: data && typeof data === "object" ? Object.keys(data) : typeof data },
        );
        throw { kind: "notFound", retryable: false };
      }

      // Get latest metrics from recentMetrics array
      const latestMetrics = data.recentMetrics?.[0];

      // Transform API response to match Device type
      const transformedDevice: Device = {
        id: data.id,
        hostname: data.hostname ?? data.displayName ?? "Unknown",
        os: (data.osType ?? data.os ?? "windows") as OSType,
        osVersion: data.osVersion ?? "",
        // #9026: the header's "Windows 11 Pro (build 22631)" label.
        osBuild: typeof data.osBuild === "string" ? data.osBuild : undefined,
        status: (data.status ?? "offline") as DeviceStatus,
        cpuPercent: latestMetrics?.cpuPercent ?? 0,
        ramPercent: latestMetrics?.ramPercent ?? 0,
        lastSeen: data.lastSeenAt ?? data.lastSeen ?? "",
        orgId: data.orgId ?? "",
        orgName: data.orgName ?? "Unknown Org",
        siteId: data.siteId ?? "",
        siteName: data.siteName ?? "Unknown Site",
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

      if (superseded()) return;
      setMetricsSampledAt(
        typeof latestMetrics?.timestamp === "string" ? latestMetrics.timestamp : null,
      );
      setDevice(transformedDevice);
      setStatus("ready");
    } catch (err) {
      if (superseded()) return;
      const failure = loadErrorFromThrown(err);
      // An ended session: the auth redirect is on its way.
      if (!failure) return;
      if (failure.kind === "notFound") {
        // Gone for good — drop it from the sidebar's recent devices.
        useRecentsStore.getState().forgetDevice(deviceId);
      }
      const answered = failure.kind === "notFound" || failure.kind === "forbidden";
      if (silent && !answered) {
        console.error("[DeviceDetailPage] refresh after edit failed", err);
        showToast({ type: "warning", message: t("deviceDetailPage.refreshAfterEditFailed") });
        // Unless this refresh took the place of a load that was still under way.
        setStatus((prev) => (prev === "loading" ? failure : prev));
        return;
      }
      setDevice(null);
      setStatus(failure);
    }
  }, [deviceId]);

  const refreshDevice = useCallback(() => {
    void fetchDevice({ silent: true });
  }, [fetchDevice]);

  useEffect(() => {
    fetchDevice();
  }, [fetchDevice]);

  // Real-time device updates
  const handleDeviceEvent = useCallback(
    (event: { type: string; payload: Record<string, unknown> }) => {
      const { type, payload } = event;
      const eventDeviceId = payload.deviceId as string;
      if (eventDeviceId !== deviceId) return;

      if (type === "device.online" || type === "device.offline") {
        setDevice((prev) =>
          prev
            ? {
                ...prev,
                status: ((payload.status as string) ??
                  (type === "device.online"
                    ? "online"
                    : "offline")) as DeviceStatus,
                lastSeen: new Date().toISOString(),
                agentVersion:
                  (payload.agentVersion as string) ?? prev.agentVersion,
              }
            : prev,
        );
      } else if (type === "device.updated") {
        const fields = payload.fields as string[] | undefined;
        if (fields?.includes("agentVersion")) {
          setDevice((prev) =>
            prev
              ? {
                  ...prev,
                  agentVersion:
                    (payload.agentVersion as string) ?? prev.agentVersion,
                }
              : prev,
          );
        }
        // #5250 — the heartbeat now also publishes this event when
        // desktopAccess changes (was previously only agentVersion), so
        // Overview picks up a helper recovering/dropping live instead of
        // only on the next full remount/refetch.
        if (fields?.includes("desktopAccess")) {
          setDevice((prev) => {
            if (!prev) return prev;
            // `?? prev.desktopAccess` would treat an explicit `null` the
            // same as "not present", silently discarding a legitimate
            // cleared state — mirror RemoteToolsPage's `!== undefined`
            // check instead so only a genuinely missing field falls back.
            const next = payload.desktopAccess as Device["desktopAccess"] | undefined;
            return next !== undefined ? { ...prev, desktopAccess: next } : prev;
          });
        }
      }
    },
    [deviceId],
  );

  const { subscribe } = useEventStream({ onEvent: handleDeviceEvent });

  useEffect(() => {
    subscribe([
      "device.online",
      "device.offline",
      "device.updated",
    ]);
  }, [subscribe]);

  // Inject AI context when device data is available
  const setPageContext = useAiStore((s) => s.setPageContext);
  useEffect(() => {
    if (device) {
      setPageContext({
        type: "device",
        id: device.id,
        hostname: device.hostname,
        // The badge's label (#11673). Web-only: the API schema strips it.
        displayName: device.displayName || undefined,
        // Lets the AI store notice that an open chat belongs to another tenant
        // and start a session anchored to THIS device's org instead (#5684).
        orgId: device.orgId || undefined,
        os: device.os,
        status: device.status,
        ip: undefined,
      });
    }
    return () => setPageContext(null);
  }, [device, setPageContext]);

  // Remember this device for the sidebar's recent-devices rows and Cmd+K.
  // `recentsUserId` is a dependency on purpose: on a direct page load the
  // device fetch can resolve before GlobalShortcuts has hydrated the store for
  // the signed-in user (recordDevice no-ops until then), so re-run once it has.
  const recordRecentDevice = useRecentsStore((s) => s.recordDevice);
  const recentsUserId = useRecentsStore((s) => s.userId);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const recentName = device ? device.displayName || device.hostname : null;
  useEffect(() => {
    if (!device || !recentName || !recentsUserId) return;
    recordRecentDevice({ id: device.id, name: recentName, orgId: device.orgId });
  }, [device?.id, device?.orgId, recentName, recentsUserId, recordRecentDevice]);

  // Working org decides where the "Devices" crumb lands (A4).
  const devicesHref = device ? deviceListCrumbHref(currentOrgId, device.orgId) : "/devices";
  const home = { href: devicesHref, label: t("deviceDetailPage.backToDevices") };
  // One region around the states and the record: it keeps keyboard focus over Retry.
  const inRegion = (children: ReactNode) => (
    <StateRegion label={recentName ?? t("deviceRecord.object")} className="space-y-6">
      {children}
    </StateRegion>
  );
  // #9027: when the crumb leaves the working org (it opens the device org's
  // Devices tab), say so — the working org itself does not change.
  const workingOrgName = useOrgStore(
    (s) => s.organizations.find((o) => o.id === s.currentOrgId)?.name ?? null,
  );
  const crossOrgCrumb = devicesHref !== "/devices" && device != null;
  const devicesCrumbHint = crossOrgCrumb
    ? workingOrgName
      ? t("deviceDetailPage.devicesCrumbOtherOrg", { deviceOrg: device.orgName, workingOrg: workingOrgName })
      : t("deviceDetailPage.devicesCrumbOtherOrgUnnamed", { deviceOrg: device.orgName })
    : undefined;
  // Switch the working org to the device's org and stay on this record. No
  // hash: a same-path navigation carrying one is a scroll-to-anchor for the
  // router, so the switch (and its toast) would never settle.
  const switchingOrgRef = useRef(false);
  const handleSwitchToDeviceOrg = () => {
    if (!device?.orgId || switchingOrgRef.current) return;
    switchingOrgRef.current = true;
    applyOrgSwitch(
      device.orgId,
      t("common:layout.org.toast.switched", { name: device.orgName }),
      `/devices/${device.id}`,
    )
      .catch((err) => {
        console.error("[DeviceDetailPage] switching to the device org failed", err);
        showToast({ type: "error", message: t("deviceDetailPage.switchOrgFailed") });
      })
      .finally(() => {
        switchingOrgRef.current = false;
      });
  };
  // `force` is only ever true when the operator chose "Delete anyway" in the
  // force dialog after the API refused with UNINSTALL_NOT_CONFIRMED.
  const runPermanentDelete = async (device: Device, force: boolean) => {
    try {
      await permanentDeleteRequest(device.id, {
        force,
        errorFallback: `Failed to delete ${device.hostname}`,
      });
      // No warning branch: the API returns `{ success: true }` and nothing
      // else since #2787.
      showToast({
        type: "success",
        message: `${device.hostname} has been permanently deleted`,
      });
      if (isShown(device)) void navigateTo("/devices");
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      // "Delete anyway?" is asked only on the page of the device it is about;
      // elsewhere the refusal, which nothing has shown yet, is a message.
      const state = uninstallNotConfirmedState(err);
      if (state && isShown(device)) {
        setForceDelete({ device, state });
        return;
      }
      if (state || !(err instanceof ActionError)) {
        showToast({
          type: "error",
          message: `Failed to delete ${device.hostname}`,
        });
      }
    }
  };

  const handleAction = async (
    action: string,
    device: Device,
    // #3987: RemoveDeviceDialog's agent answer, present only for Remove;
    // #13204: the restart confirm's BitLocker answer, only for a restart.
    opts?: DeviceActionOptions,
  ): Promise<void | false> => {
    // Gate/execute split, mirroring DevicesPage. A `decommission` that carries
    // no agent answer has not been through a dialog yet — open one and come
    // back through here with `opts` set. Keying on the ABSENCE of `opts` (not on
    // the caller) means any present or future Remove trigger on this page is
    // gated by default; a caller that already asked is not asked twice.
    if (action === "decommission" && !opts) {
      setPendingRemove(device);
      return;
    }
    // #5023, same shape: `confirmed` is set only by this page's own dialog, so
    // any present or future Delete permanently trigger is gated by default.
    if (action === "permanent-delete" && !opts?.confirmed) {
      setPendingPermanentDelete(device);
      return;
    }
    if (actionInProgress.current) return refuseBusy();
    const removes = action === "decommission" || action === "permanent-delete";
    const removal = removes && removing.current.get(device.id);
    if (removal) return removal === "undo" ? refuse(t("deviceRecord.removalPending")) : refuseBusy();

    try {
      markSending(true);

      switch (action) {
        case "reboot":
        case "reboot_safe_mode":
        case "shutdown":
        case "lock": {
          // #13204: DeviceActions' restart confirm may answer "Don't suspend
          // BitLocker this time"; it reaches the request for a restart only.
          const restartOptions = restartBitLockerOptions(action, opts);
          const result = await (restartOptions
            ? sendDeviceCommand(device.id, action, undefined, restartOptions)
            : sendDeviceCommand(device.id, action));
          const label =
            action === "reboot_safe_mode"
              ? t("deviceDetailPage.rebootToSafeMode")
              : action.charAt(0).toUpperCase() + action.slice(1);
          // #5128 W2 — a 201 means "a row was inserted", not "the machine
          // acted"; `result.delivery` is the dispatch core's own outcome, so
          // an offline device gets the honest "runs when it reconnects" copy
          // instead of a false "command sent".
          //
          // 'queued_live' means the device IS online — only the immediate
          // socket push missed, and the next heartbeat (seconds away) claims
          // it. Only 'queued_offline' means "wait for it to reconnect".
          // 'cancelled' — the server refused it before delivery (e.g. the
          // requester's access changed); it will never run, so never "sent".
          if (result.delivery === "cancelled") {
            showToast({
              type: "error",
              message: t("devicesPage.toasts.commandCancelled", {
                action: label,
                hostname: device.hostname,
                reason: result.cancelReason ?? "unknown",
              }),
            });
            break;
          }
          showToast({
            type: "success",
            message: result.delivery !== "queued_offline"
              ? `${label} command sent to ${device.hostname}`
              : result.deliverBy
                ? t("devicesPage.toasts.runsWhenOnline", { date: formatDateTime(result.deliverBy) })
                : t("devicesPage.toasts.runsWhenOnlineNoExpiry"),
          });
          break;
        }

        case "wake": {
          try {
            const wake = await sendWakeCommand(device.id);
            const hostname = device.hostname;
            showToast({
              type: "success",
              message: `Wake packet sent to ${hostname} via ${wake.relay.hostname} (${wake.broadcast}). Watching for it to come online…`,
            });
            const wakeController = new AbortController();
            wakeWatchersRef.current.add(wakeController);
            void watchWakeOutcome(device.id, { signal: wakeController.signal })
              .then(async (outcome) => {
                if (outcome === "online") {
                  showToast({
                    type: "success",
                    message: `${hostname} is now online.`,
                  });
                  await fetchDevice();
                } else if (outcome === "timeout") {
                  showToast({
                    type: "error",
                    message: `${hostname} did not come online within 4 minutes. Check ethernet + BIOS WoL.`,
                  });
                }
                // 'aborted' is silent — user navigated away or page reloaded.
              })
              .finally(() => {
                wakeWatchersRef.current.delete(wakeController);
              });
          } catch (err) {
            if (err instanceof WakeCommandError) {
              const friendly =
                wakeFriendlyErrorMessage(err.code) ?? err.message;
              showToast({
                type: "error",
                message: `${device.hostname}: ${friendly}`,
              });
            } else {
              throw err;
            }
          }
          break;
        }

        case "refresh": {
          await sendDeviceCommand(device.id, "refresh_inventory");
          showToast({
            type: "success",
            message: `Inventory refresh requested for ${device.hostname}. Fresh data in 1–2 minutes.`,
          });
          break;
        }

        case "maintenance": {
          // RMM-QA-176 D10: exit is a one-click, un-gated operation; ENTRY
          // needs a reason, a duration and possibly a step-up factor, so it
          // opens MaintenanceModeDialog instead of firing a request here.
          if (!isInMaintenance(device)) {
            setMaintenanceDialogOpen(true);
            break;
          }
          await exitMaintenanceMode(device.id);
          showToast({
            type: "success",
            message: `${device.hostname} ${t("deviceDetailPage.takenOutOf")} maintenance mode`,
          });
          // Refetch rather than assume: exit returns the device to its REAL
          // liveness state (online/offline by last-seen), never a blind
          // 'online'.
          await fetchDevice();
          break;
        }

        case "files":
          void navigateTo(`/remote/files/${device.id}`);
          return;

        case "remote-tools":
          void navigateTo(
            `/remote/tools?deviceId=${device.id}&deviceName=${encodeURIComponent(device.hostname)}&os=${device.os}`,
          );
          return;

        case "deploy-software":
          // Carry the device into the deploy wizard via the hash (#2866).
          void navigateTo(`/software#deploy=${device.id}`);
          return;

        case "run-script":
          setScriptPickerOpen(true);
          break;

        case "edit-details":
          // The Details tab is the one place a device's record (name, role,
          // tags, purchase date, custom fields) is edited; DeviceDetails
          // follows the hash. Already on Details, no hashchange fires, so the
          // tab is also scrolled into view and focused.
          revealDeviceTab("details");
          return;

        case "change-site":
          setChangeSiteOpen(true);
          return;

        case "move-org":
          // Spec 2026-09-18 device-move-org D5: the move needs a target org,
          // a target site and possibly a step-up factor, so it opens a dialog
          // instead of firing a request here.
          setMoveOrgDialogOpen(true);
          return;

        case "install-homebrew": {
          // Opt-in, per-device package-manager bootstrap. The pinned installer
          // URL + sha256 live server-side (services/homebrewBootstrap.ts) — the
          // browser never chooses what gets executed on the endpoint.
          try {
            await runAction({
              request: () =>
                fetchWithAuth(`/devices/${device.id}/homebrew-bootstrap`, {
                  method: "POST",
                }),
              errorFallback: `Failed to queue Homebrew install for ${device.hostname}`,
              successMessage: `Homebrew install queued for ${device.hostname}. It runs as the signed-in console user.`,
            });
          } catch (err) {
            // 401 → the auth redirect is the feedback; any other ActionError was
            // already toasted by runAction.
            if (!(err instanceof ActionError)) throw err;
          }
          break;
        }

        case "restart-agent": {
          // #9234 step 1: the watchdog restarts the agent. 202 means queued —
          // the watchdog claims it on its next failover poll — so the copy
          // says "requested", never "restarted". Refusals (one already
          // waiting, watchdog not reporting, partner trust) come back as the
          // API's own message via runAction.
          try {
            await runAction({
              request: () =>
                fetchWithAuth(`/devices/${device.id}/agent-recovery`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ action: "restart_agent" }),
                }),
              errorFallback: t("deviceDetailPage.restartAgent.failed", { hostname: device.hostname }),
              friendly: (code) =>
                code === "ALREADY_PENDING"
                  ? t("deviceDetailPage.restartAgent.alreadyPending", { hostname: device.hostname })
                  : undefined,
              successMessage: t("deviceDetailPage.restartAgent.queued", { hostname: device.hostname }),
            });
          } catch (err) {
            // 401 → the auth redirect is the feedback; any other ActionError was
            // already toasted by runAction.
            if (!(err instanceof ActionError)) throw err;
          }
          break;
        }

        case "clear-sessions": {
          const result = await clearDeviceSessions(device.id);
          showToast({
            type: "success",
            message: `Cleared ${result.cleaned} session${result.cleaned !== 1 ? t("deviceDetailPage.s") : ""} for ${device.hostname}`,
          });
          break;
        }

        case "decommission": {
          // Deferred execution with undo — gives the user 5 seconds to cancel
          let cancelled = false;
          removing.current.set(device.id, "undo");
          showToast({
            type: "undo",
            message: `Removing "${device.hostname}"...`,
            duration: 5000,
            onUndo: () => {
              cancelled = true;
              removing.current.delete(device.id);
              showToast({
                type: "success",
                message: t("deviceDetailPage.decommissionCancelled"),
                duration: 2000,
              });
            },
          });
          setTimeout(async () => {
            if (cancelled) return;
            removing.current.set(device.id, "sending");
            try {
              await decommissionDevice(device.id, { uninstallAgent: opts?.uninstallAgent ?? true });
              showToast({
                type: "success",
                message: `${device.hostname} has been removed`,
              });
              if (isShown(device)) void navigateTo("/devices");
            } catch (err) {
              showToast({
                type: "error",
                message:
                  err instanceof Error
                    ? err.message
                    : `Failed to remove ${device.hostname}`,
              });
            } finally {
              removing.current.delete(device.id);
            }
          }, 5000);
          return;
        }

        case "restore": {
          // runAction surfaces the API's own refusal — e.g. "Device limit
          // reached" when the partner is at its device limit.
          try {
            await runAction({
              request: () =>
                fetchWithAuth(`/devices/${device.id}/restore`, {
                  method: "POST",
                }),
              errorFallback: `Failed to restore ${device.hostname}`,
              successMessage: `${device.hostname} has been restored`,
            });
            await fetchDevice();
          } catch (err) {
            // 401 → the auth redirect is the feedback; any other ActionError was
            // already toasted by runAction.
            if (!(err instanceof ActionError)) throw err;
          }
          break;
        }

        case "permanent-delete": {
          // Deferred execution with undo — gives the user 5 seconds to cancel
          let pdCancelled = false;
          removing.current.set(device.id, "undo");
          showToast({
            type: "undo",
            message: `Permanently deleting "${device.hostname}"...`,
            duration: 5000,
            onUndo: () => {
              pdCancelled = true;
              removing.current.delete(device.id);
              showToast({
                type: "success",
                message: t("deviceDetailPage.permanentDeleteCancelled"),
                duration: 2000,
              });
            },
          });
          setTimeout(async () => {
            if (pdCancelled) return;
            removing.current.set(device.id, "sending");
            await runPermanentDelete(device, false);
            removing.current.delete(device.id);
          }, 5000);
          return;
        }

        default:
          showToast({ type: "error", message: `Unknown action: ${action}` });
      }
    } catch (err) {
      showToast({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : `Failed to ${action} ${device.hostname}`,
      });
    } finally {
      markSending(false);
    }
  };

  const handleScriptSelect = async (
    script: Script,
    runAs: ScriptRunAsSelection,
    parameters?: Record<string, unknown>,
    targetSessionId?: number,
  ) => {
    if (!device) return;

    try {
      markSending(true);
      const result = await executeScript(script.id, [device.id], parameters, runAs, targetSessionId);
      const target = result.targets.find(candidate => candidate.requestedDeviceId === device.id);
      if (target?.admission === "admitted") {
        showToast({
          type: "success",
          message: `Script "${script.name}" queued for ${device.hostname}`,
        });
        // #4886 — land on the Scripts tab with the new execution highlighted,
        // so the operator watches the result instead of staying wherever they
        // happened to trigger the run from (often Overview). Same page, so a
        // direct hash write is enough — DeviceDetails' useHashState picks up
        // the resulting hashchange (the CLAUDE.md tab-state convention).
        if (isShown(device)) window.location.hash = deviceScriptsHash(target.executionId);
      } else {
        showToast({
          type: "error",
          message: `${t("deviceDetailPage.failedToQueueScript")}: ${admissionReasonMessage(t, target?.reasonCode ?? target?.admission ?? "not_admitted")}`,
        });
      }
    } catch (err) {
      if (toastUnknownScriptOutcome(err, script.id, t)) return;
      showToast({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : t("deviceDetailPage.failedToQueueScript"),
      });
    } finally {
      markSending(false);
    }
  };

  if (!device || status !== "ready") {
    return inRegion(
      <RecordState
        id={deviceId}
        object={t("deviceRecord.object")}
        home={home}
        copy={{ forbidden: t("deviceRecord.forbidden"), errorTitle: t("deviceRecord.errorTitle") }}
        notFoundDetail={async () => <p>{t("deviceRecord.notFoundDetail")}</p>}
        status={status}
        onRetry={() => void fetchDevice()}
        testId="device-record"
      />,
    );
  }

  return inRegion(
    <>
      <Breadcrumbs
        items={[
          // #3839 (Discord ask): one-click jump to the device's Organization
          // page from the device breadcrumb, instead of using the OrgSwitcher
          // dropdown + search. Omitted when the device has no orgId (defensive
          // — the detail fetch always sets one for a real device).
          ...(device.orgId
            ? [{ label: device.orgName, href: `/organizations/${device.orgId}` }]
            : []),
          // #10959: a plain click goes to the (org-aware) Devices list, like
          // the link it shows. It must not pop history: "back" landed on the
          // Dashboard or on another #hash tab entry of this same device.
          {
            label: t("deviceDetailPage.devices"),
            href: devicesHref,
            title: devicesCrumbHint,
            description: devicesCrumbHint,
            onClick: () => void navigateTo(devicesHref),
          },
          // #9026: one name — the leaf matches the h1; hostname on hover.
          {
            label: device.displayName || device.hostname || "Device",
            title: device.hostname || undefined,
          },
        ]}
      />
      <ActiveSessionsBanner key={device.id} deviceId={device.id} deviceStatus={device.status} />
      <DeviceDetails
        device={device}
        metricsSampledAt={metricsSampledAt}
        workingOrgId={currentOrgId}
        onSwitchToDeviceOrg={handleSwitchToDeviceOrg}
        onAction={handleAction}
        onDeviceUpdated={refreshDevice}
        renderRecord={(layout) => (
          <RecordPage<Device> {...layout} record={device} status={status} reload={fetchDevice} home={home} />
        )}
      />
      {pendingRemove && (
        <RemoveDeviceDialog
          open
          targets={[{ hostname: pendingRemove.hostname, status: pendingRemove.status }]}
          onClose={() => setPendingRemove(null)}
          onConfirm={(choice) => {
            const target = pendingRemove;
            setPendingRemove(null);
            void handleAction("decommission", target, choice);
          }}
          confirmDisabled={sending}
          confirmTestId="detail-remove-confirm"
        />
      )}
      {forceDelete && (
        <ForcePermanentDeleteDialog
          hostname={forceDelete.device.hostname}
          state={forceDelete.state}
          onClose={() => setForceDelete(null)}
          onConfirm={() => {
            const target = forceDelete.device;
            setForceDelete(null);
            void runPermanentDelete(target, true);
          }}
          confirmTestId="detail-permanent-delete-force-confirm"
        />
      )}
      {/* #5023 — the purge-framed confirm, reusing the SAME
          deviceActions.confirm.permanentDelete.* copy DevicesPage renders so
          the two screens read identically. The undo toast still follows on
          confirm; the dialog is what stops a single stray click from starting
          the countdown at all. */}
      {pendingPermanentDelete && (
        <ConfirmDialog
          open
          onClose={() => setPendingPermanentDelete(null)}
          onConfirm={() => {
            const target = pendingPermanentDelete;
            setPendingPermanentDelete(null);
            void handleAction("permanent-delete", target, { confirmed: true });
          }}
          title={t("deviceActions.confirm.permanentDelete.title", {
            hostname: pendingPermanentDelete.hostname,
          })}
          message={t("deviceActions.confirm.permanentDelete.message", {
            hostname: pendingPermanentDelete.hostname,
          })}
          confirmLabel={t("deviceActions.confirm.permanentDelete.confirm")}
          variant="destructive"
          confirmDisabled={sending}
          confirmTestId="detail-permanent-delete-confirm"
        />
      )}
      <ChangeSiteModal
        device={device}
        isOpen={changeSiteOpen}
        onClose={() => setChangeSiteOpen(false)}
        onSaved={() => {
          showToast({
            type: "success",
            message: `${device.hostname} moved to new site`,
          });
          void fetchDevice();
        }}
      />
      <MaintenanceModeDialog
        open={maintenanceDialogOpen}
        devices={[{ id: device.id, hostname: device.hostname }]}
        onClose={() => setMaintenanceDialogOpen(false)}
        onCompleted={() => {
          showToast({
            type: "success",
            message: `${device.hostname} ${t("deviceDetailPage.putInto")} maintenance mode`,
          });
          void fetchDevice();
        }}
      />
      <MoveDeviceOrgDialog
        open={moveOrgDialogOpen}
        device={{ id: device.id, hostname: device.hostname, orgId: device.orgId, orgName: device.orgName }}
        onClose={() => setMoveOrgDialogOpen(false)}
        onCompleted={({ targetOrgName }) => {
          showToast({
            type: "success",
            message: t("deviceDetailPage.movedToOrg", { hostname: device.hostname, orgName: targetOrgName }),
          });
          // Refetch rather than trust the echoed row: the route disconnects
          // the agent after commit, so status and org fields settle server-side.
          void fetchDevice();
        }}
      />
      <ScriptPickerModal
        isOpen={scriptPickerOpen}
        onClose={() => setScriptPickerOpen(false)}
        onSelect={(...choice) => (actionInProgress.current ? refuseBusy() : handleScriptSelect(...choice))}
        deviceHostname={device.hostname}
        deviceOs={device.os}
        deviceId={device.id}
        helperLifecycleMode={device.helperLifecycleMode ?? null}
      />
    </>,
  );
}
