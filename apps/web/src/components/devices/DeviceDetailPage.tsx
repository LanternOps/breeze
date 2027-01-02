import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { useEventStream } from "../../hooks/useEventStream";
import { showToast } from "../shared/Toast";
import { RecordPage, RecordState, type RecordStatus } from "../shared/record";
import { StateRegion, loadErrorFromStatus, loadErrorFromThrown } from "../shared/states";
import DeviceDetails from "./DeviceDetails";
import ActiveSessionsBanner from "../remote/ActiveSessionsBanner";
import type { Device, DeviceStatus } from "./deviceTypes";
import { connectionStatus } from "./deviceConnection";
import { toRecordDevice } from "./deviceRecordRead";
import { useDeviceRecordActions } from "./useDeviceRecordActions";
import { fetchWithAuth } from "../../stores/auth";
import { useRecentsStore } from "../../stores/recentsStore";
import { useAiStore } from "@/stores/aiStore";
import { navigateTo } from "@/lib/navigation";
import { useOrgStore } from "@/stores/orgStore";
import { RecordOrgProvider } from "@/hooks/useRecordOrg";
import { useOpensRecords } from "@/hooks/useOpensRecords";
import { deviceListCrumbHref } from "./deviceListCrumbHref";
import { applyOrgSwitch } from "@/lib/orgSwitch";
import { deviceScriptsHash } from "@/lib/deviceScriptsLink";
import Breadcrumbs from "../layout/Breadcrumbs";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import IslandErrorBoundary from "../shared/IslandErrorBoundary";
import { revealDeviceTab } from "./revealDeviceTab";
import { DeviceTimezoneProvider } from "./deviceTimezone";

type DeviceDetailPageProps = {
  deviceId: string;
};

/** How often an agent reports. */
const REPORT_INTERVAL_MS = 60_000;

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
  // Each fetch takes a number; only the newest may apply its result, so two
  // refreshes in a row cannot land out of order and put older data back.
  const fetchSeq = useRef(0);
  const currentDeviceId = useRef<string | null>(deviceId);
  currentDeviceId.current = deviceId;
  useEffect(() => {
    currentDeviceId.current = deviceId;
    return () => {
      currentDeviceId.current = null;
    };
  }, [deviceId]);

  // `silent` refetches in place: no loading state, and when it fails without an
  // answer the device stays on screen (the edit itself was saved) with a warning
  // that the page may be out of date. A 403 or 404 is an answer about this
  // device, so it is shown either way. Used after an edit in the Details tab, so
  // the header picks up the new display name without unmounting the tab.
  // `unasked`: the page reads by itself, so a failure without an answer is only logged.
  const fetchDevice = useCallback(async (opts?: { silent?: boolean; unasked?: boolean }) => {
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

      const latestMetrics = data.recentMetrics?.[0];
      if (superseded()) return;
      setMetricsSampledAt(
        typeof latestMetrics?.timestamp === "string" ? latestMetrics.timestamp : null,
      );
      setDevice(toRecordDevice(data));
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
        if (!opts?.unasked) showToast({ type: "warning", message: t("deviceDetailPage.refreshAfterEditFailed") });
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

  // The status stays `maintenance` until the device reports again, which no
  // event tells the page: without this, what needs `online` would stay refused.
  // A read that fails leaves the same device, and so ends the asking.
  useEffect(() => {
    if (device?.status !== "maintenance" || connectionStatus(device) !== "online") return;
    const timer = setTimeout(() => void fetchDevice({ silent: true, unasked: true }), REPORT_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [device, fetchDevice]);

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
  // Who cannot open an organization gets the list, and its name as text.
  const opens = useOpensRecords();
  const devicesHref = device && opens.org ? deviceListCrumbHref(currentOrgId, device.orgId) : "/devices";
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
  const recordActions = useDeviceRecordActions({
    deviceId,
    device,
    // In place: the open tab, and what was typed in it, stays (#14905).
    reload: () => fetchDevice({ silent: true }),
    onRemoved: () => void navigateTo("/devices"),
    // #4886 — land on the Scripts tab with the new execution highlighted,
    // so the operator watches the result instead of staying wherever they
    // happened to trigger the run from (often Overview). Same page, so a
    // direct hash write is enough — DeviceDetails' useHashState picks up
    // the resulting hashchange (the CLAUDE.md tab-state convention).
    onScriptQueued: (executionId) => {
      window.location.hash = deviceScriptsHash(executionId);
    },
    // The Details tab is the one place a device's record (name, role,
    // tags, purchase date, custom fields) is edited; DeviceDetails
    // follows the hash. Already on Details, no hashchange fires, so the
    // tab is also scrolled into view and focused.
    onEditDetails: () => revealDeviceTab("details"),
    timezone: device?.siteTimezone,
  });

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
        framed
        testId="device-record"
      />,
    );
  }

  return inRegion(
    <DeviceTimezoneProvider value={device.siteTimezone}>
      <Breadcrumbs
        items={[
          // #3839 (Discord ask): one-click jump to the device's Organization
          // page from the device breadcrumb, instead of using the OrgSwitcher
          // dropdown + search. Omitted when the device has no orgId (defensive
          // — the detail fetch always sets one for a real device).
          ...(device.orgId
            ? [{ label: device.orgName, href: opens.org ? `/organizations/${device.orgId}` : undefined }]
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
            label: device.displayName || device.hostname || t("deviceRecord.object"),
            title: device.hostname || undefined,
          },
        ]}
      />
      <RecordOrgProvider value={device.orgId || undefined}>
        <ActiveSessionsBanner key={device.id} deviceId={device.id} deviceStatus={device.status} />
      </RecordOrgProvider>
      <DeviceDetails
        device={device}
        timezone={device.siteTimezone}
        metricsSampledAt={metricsSampledAt}
        workingOrgId={currentOrgId}
        onSwitchToDeviceOrg={handleSwitchToDeviceOrg}
        onAction={recordActions.handleAction}
        onDeviceUpdated={refreshDevice}
        renderRecord={(layout) => (
          <RecordPage<Device> {...layout} record={device} status={status} reload={fetchDevice} home={home} />
        )}
      />
      {recordActions.dialogs}
    </DeviceTimezoneProvider>,
  );
}
