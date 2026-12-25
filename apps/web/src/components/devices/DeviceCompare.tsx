import { Fragment, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import {
  Search,
  X,
  Check,
  FileDown,
  FileText,
  Share2,
  AlertTriangle,
} from "lucide-react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from "recharts";
import {
  formatDateTime as formatUserDateTime,
  formatTime as formatUserTime,
} from "@/lib/dateTimeFormat";
import { formatNumber } from "@/lib/i18n/format";
import type { DeviceStatus, OSType } from "./deviceTypes";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useOrgScope } from '../../hooks/useOrgScope';
import { replaceUrl } from '../../lib/replaceUrl';
import { shownDeviceStatus } from '../../lib/maintenanceResource';
import FeatureGate from '../shared/FeatureGate';
import MaturityBadge from '../shared/MaturityBadge';
import { EntityLink, type EntityLinkTone } from '../shared/EntityLink';
import { DeviceCell } from '../shared/list/DeviceCell';
import Breadcrumbs from '../layout/Breadcrumbs';
import {
  TIME_RANGES,
  buildPerformance,
  comparePatches,
  countPatches,
  compareSoftware,
  readDevice,
  readPatches,
  readSoftware,
  sectionRead,
  type ComparedDevice,
  type CoverageNote,
  type MetricKey,
  type PatchState,
  type SectionRead,
  type TimeRange,
} from './deviceCompareData';
import { buildCsv, buildPdfHtml, type ReportSection } from './deviceCompareExport';
import { useDeviceReads } from './useDeviceReads';

type DeviceCompareProps = {
  timezone?: string;
};

const statusColors: Record<DeviceStatus, string> = {
  online: "bg-success/15 text-success border-success/30",
  offline: "bg-destructive/15 text-destructive border-destructive/30",
  maintenance: "bg-warning/15 text-warning border-warning/30",
  decommissioned: "bg-muted text-muted-foreground border-border",
  quarantined: "bg-warning/15 text-warning border-warning/30",
  updating: "bg-info/15 text-info border-info/30",
  pending: "bg-muted text-muted-foreground border-border",
  unknown: "bg-muted text-muted-foreground border-border",
};

const metricColors = ["#3b82f6", "#22c55e", "#f97316", "#a855f7"];

const patchStateStyles: Record<PatchState, string> = {
  installed: "text-emerald-700",
  pending: "text-amber-700",
  installFailed: "text-red-700",
  awaitingRestart: "text-emerald-700",
};

const MAX_READ_AGE_MS = 5 * 60 * 1000;

const formatPercent = (value: number) =>
  `${formatNumber(value, { maximumFractionDigits: 1 })}%`;

function formatTimestamp(
  timestamp: number,
  range: TimeRange,
  timezone?: string,
): string {
  const tzOptions = timezone ? { timeZone: timezone } : undefined;
  if (range === "24h") {
    return formatUserDateTime(new Date(timestamp), {
      weekday: "short",
      hour: "2-digit",
      ...tzOptions,
    });
  }
  return formatUserTime(new Date(timestamp), {
    hour: "2-digit",
    minute: "2-digit",
    ...tzOptions,
  });
}

function formatDateTime(value: number, timezone?: string): string {
  return formatUserDateTime(
    new Date(value),
    timezone ? { timeZone: timezone } : undefined,
  );
}

type NamedDevice = { id: string; name: string };

/** A translated sentence with each device name in it as a link. `sentence` puts the names where it is told to. */
function withDeviceLinks(
  sentence: (names: string) => string,
  devices: NamedDevice[],
  tone?: EntityLinkTone,
): ReactNode {
  const marker = "\uE000";
  const [before, ...after] = sentence(marker).split(marker);
  return (
    <>
      {before}
      {devices.map((device, index) => (
        <Fragment key={device.id}>
          {index > 0 && ", "}
          <EntityLink kind="device" id={device.id} name={device.name} tone={tone} />
        </Fragment>
      ))}
      {after.join("")}
    </>
  );
}

function ReadError({ message, onRetry }: { message: ReactNode; onRetry: () => void }) {
  const { t } = useTranslation("devices");
  const messageId = useId();
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive"
    >
      <div className="flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span id={messageId}>{message}</span>
      </div>
      <button
        type="button"
        onClick={onRetry}
        aria-describedby={messageId}
        className="shrink-0 rounded-md border border-destructive/40 px-3 py-1.5 text-xs font-medium hover:bg-destructive/10"
      >
        {t("deviceCompare.retry")}
      </button>
    </div>
  );
}

function ReadProgress({ message }: { message: string }) {
  return (
    <div
      role="status"
      className="flex items-center gap-3 rounded-lg border bg-card p-4 text-sm text-muted-foreground"
    >
      <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      {message}
    </div>
  );
}

/** Hidden feature (device_compare): the page mounts, and so fetches, only while the server previews it. */
export default function DeviceCompare(props: DeviceCompareProps = {}) {
  const { t } = useTranslation("devices");
  return (
    <FeatureGate feature="device_compare" mode="page">
      {/* Inside the gate: the not-found panel must not sit under a Devices / Compare trail. */}
      <Breadcrumbs items={[{ label: t('deviceDetailPage.devices'), href: '/devices' }, { label: t('deviceCompare.deviceComparison') }]} />
      <DeviceCompareContent {...props} />
    </FeatureGate>
  );
}

function DeviceCompareContent({ timezone }: DeviceCompareProps) {
  const { t } = useTranslation("devices");
  const statusLabels: Record<DeviceStatus, string> = {
    online: t("deviceCompare.status.online"),
    offline: t("deviceCompare.status.offline"),
    maintenance: t("deviceCompare.status.maintenance"),
    decommissioned: t("deviceCompare.status.decommissioned"),
    quarantined: t("deviceCompare.status.quarantined"),
    updating: t("deviceCompare.status.updating"),
    pending: t("deviceCompare.status.pending"),
    // No compare entry point exists for a manual asset (#4622 W04) and the
    // `unknown` status is only produced for unprobed network rows (#5213) —
    // kept for the shared DeviceStatus exhaustiveness.
    unknown: t("deviceCompare.status.unknown"),
  };
  const osLabels: Record<OSType, string> = {
    windows: t("deviceCompare.operatingSystems.windows"),
    macos: t("deviceCompare.operatingSystems.macos"),
    linux: t("deviceCompare.operatingSystems.linux"),
  };
  const timeRangeLabels: Record<TimeRange, string> = {
    "1h": t("deviceCompare.timeRanges.1h"),
    "6h": t("deviceCompare.timeRanges.6h"),
    "24h": t("deviceCompare.timeRanges.24h"),
  };
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const deviceReads = useDeviceReads(selectedIds, readDevice);
  const softwareReads = useDeviceReads(selectedIds, readSoftware);
  const patchReads = useDeviceReads(selectedIds, readPatches);
  const showOrganization = useOrgScope().scope === "all";
  const [query, setQuery] = useState("");
  const [metricKey, setMetricKey] = useState<MetricKey>("cpu");
  const [timeRange, setTimeRange] = useState<TimeRange>("6h");
  const [copied, setCopied] = useState(false);
  const deviceOptions = useDeviceOptions({
    search: query,
    includeIds: selectedIds,
  });
  // Only what the option holds: the list carries no version, and a device can lack a system or a site.
  const availableDevices = useMemo(() => deviceOptions.options.map((device) => ({
    id: device.id,
    hostname: device.displayName ?? device.hostname,
    os: !device.osType || device.osType === 'unknown' ? null : device.osType,
    status: shownDeviceStatus({ status: device.status as DeviceStatus, maintenanceUntil: device.maintenanceUntil }),
    siteName: device.siteName,
  })), [deviceOptions.options]);

  // Use provided timezone or browser default
  const effectiveTimezone =
    timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  const filteredDevices = availableDevices;

  const nameOf = (id: string) =>
    availableDevices.find((device) => device.id === id)?.hostname ??
    `${t("deviceCompare.values.device")} ${id}`;
  const osLabel = (os: string) => osLabels[os as OSType] ?? os;

  // Only devices that were read are compared; the rest are named above the comparison.
  const { devices, failedIds, loadingDetails } = useMemo(() => {
    const reads = selectedIds.map((id) => ({ id, read: deviceReads.get(id) }));
    return {
      devices: reads.flatMap(({ read }) =>
        read.state === "ready" ? [read.data] : [],
      ),
      failedIds: reads
        .filter(({ read }) => read.state === "error")
        .map(({ id }) => id),
      loadingDetails: reads.some(({ read }) => read.state === "loading"),
    };
  }, [selectedIds, deviceReads.get]);

  const canCompare = devices.length >= 2;
  const selectionLimitReached = selectedIds.length >= 4;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const idsParam = params.get("ids");
    if (idsParam) {
      const ids = Array.from(
        new Set(
          idsParam
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      ).slice(0, 4);
      if (ids.length > 0) {
        setSelectedIds(ids);
      }
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (selectedIds.length > 0) {
      params.set("ids", selectedIds.join(","));
    } else {
      params.delete("ids");
    }
    const queryString = params.toString();
    const nextUrl = `${window.location.pathname}${queryString ? `?${queryString}` : ""}`;
    replaceUrl(nextUrl);
  }, [selectedIds]);

  // The devices share one range, which ends at the newest read: older answers are read again with it.
  const refreshOldReads = () =>
    devices
      .filter((device) => Date.now() - device.readAt > MAX_READ_AGE_MS)
      .forEach((device) => deviceReads.retry(device.id));

  const handleToggleDevice = (id: string) => {
    if (!selectedIds.includes(id)) refreshOldReads();
    setSelectedIds((prev) => {
      if (prev.includes(id)) {
        return prev.filter((existing) => existing !== id);
      }
      if (prev.length >= 4) return prev;
      return [...prev, id];
    });
  };

  const handleClear = () => {
    setSelectedIds([]);
  };

  const handleShare = async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      window.prompt(t("deviceCompare.sharePrompt"), url);
    }
  };

  const softwareRead = useMemo(
    () => sectionRead(devices, softwareReads.get),
    [devices, softwareReads.get],
  );
  const software = useMemo(
    () =>
      softwareRead.state === "ready"
        ? compareSoftware(softwareRead.byDevice)
        : null,
    [softwareRead],
  );
  const patchRead = useMemo(
    () => sectionRead(devices, patchReads.get),
    [devices, patchReads.get],
  );
  const patchRows = useMemo(
    () => (patchRead.state === "ready" ? comparePatches(patchRead.byDevice) : []),
    [patchRead],
  );
  const performance = useMemo(
    () => buildPerformance(devices, metricKey, timeRange),
    [devices, metricKey, timeRange],
  );
  const chartLines = useMemo(
    () =>
      performance.lines.map(({ device, from, to }) => ({
        device,
        key: `${device.id}:${from}`,
        color:
          metricColors[
            devices.findIndex((item) => item.id === device.id) %
              metricColors.length
          ],
        isFirst:
          performance.lines.find((line) => line.device === device)?.from === from,
        isSingleSample: from === to,
        // Each line joins only the samples of its own run.
        value: (row: { timestamp: number } & Record<string, number>) =>
          row.timestamp >= from && row.timestamp <= to
            ? row[device.id]
            : undefined,
      })),
    [performance, devices],
  );

  const notReported = t("deviceCompare.notReported");
  const specRows: { label: string; value: (device: ComparedDevice) => string }[] = [
    {
      label: t("deviceCompare.os"),
      value: (device) =>
        [device.os && osLabel(device.os), device.osVersion]
          .filter(Boolean)
          .join(" ") || notReported,
    },
    {
      label: t("deviceCompare.labels.cpu"),
      value: (device) => device.cpuModel ?? notReported,
    },
    {
      label: t("deviceCompare.labels.ram"),
      value: (device) => device.totalRam ?? notReported,
    },
    {
      label: t("deviceCompare.disk"),
      value: (device) => device.diskTotal ?? notReported,
    },
    {
      label: t("deviceCompare.agentVersion"),
      value: (device) => device.agentVersion ?? notReported,
    },
  ];

  // The words of the device record's Patches tab.
  const patchStateLabels: Record<PatchState, string> = {
    installed: t("devicePatchStatusTab.table.installed"),
    pending: t("deviceCompare.pending2"),
    installFailed: t("devicePatchStatusTab.installFailure.badge"),
    awaitingRestart: t("devicePatchStatusTab.awaitingRestart.badge"),
  };
  const patchStateLabel = (state: PatchState | undefined) =>
    state === undefined ? notReported : patchStateLabels[state];
  const patchesOf = (device: ComparedDevice) =>
    patchRead.state === "ready" ? patchRead.byDevice.get(device.id) : undefined;
  const patchCounts = (device: ComparedDevice) =>
    countPatches(patchesOf(device)?.patches ?? []);
  const hasPatchData = (device: ComparedDevice) =>
    patchesOf(device)?.recorded === true;
  const anyPatchData = devices.some(hasPatchData);

  // Each sentence takes the names as text: the exports write them, the page puts links there.
  const namesOf = (failed: ComparedDevice[]) =>
    failed.map((device) => device.name).join(", ");
  const deviceNotRead = (hostname: string) =>
    t("deviceCompare.deviceNotRead", { hostname });
  const softwareError = (hostnames: string) =>
    t("deviceCompare.softwareNotLoaded", { hostnames });
  const patchError = (hostnames: string) =>
    t("deviceCompare.patchesNotLoaded", { hostnames });
  const coverageText = (note: CoverageNote, hostname: string) => {
    switch (note.kind) {
      case "none":
        return t("deviceCompare.noDataInLast24Hours", { hostname });
      case "outside":
        return t("deviceCompare.noDataRecordedInRange", { hostname });
      case "late":
        return t("deviceCompare.dataStartsLater", {
          hostname,
          time: formatDateTime(note.since, effectiveTimezone),
        });
    }
  };

  const retryDevice = (id: string) => {
    refreshOldReads();
    deviceReads.retry(id);
    if (softwareReads.get(id).state === "error") softwareReads.retry(id);
    if (patchReads.get(id).state === "error") patchReads.retry(id);
  };

  const canExport =
    canCompare &&
    !loadingDetails &&
    softwareRead.state !== "loading" &&
    patchRead.state !== "loading";

  // The comparison below as text, section by section: both exports are written from this.
  const buildReport = (): ReportSection[] => {
    const columns = devices.map((device) => device.name);
    const perDevice = (label: string, value: (device: ComparedDevice) => string) => [
      label,
      ...devices.map(value),
    ];
    const sections: ReportSection[] = [];
    if (failedIds.length > 0) {
      sections.push({
        title: t("deviceCompare.selectedDevices"),
        rows: [],
        notes: failedIds.map((id) => deviceNotRead(nameOf(id))),
      });
    }

    sections.push({
      title: t("deviceCompare.csv.specs"),
      columns,
      rows: [
        ...(showOrganization
          ? [
              perDevice(
                t("deviceCompare.labels.organization"),
                (device) => device.orgName ?? "",
              ),
            ]
          : []),
        ...specRows.map((row) => perDevice(row.label, row.value)),
      ],
    });

    const softwareTitle = t("deviceCompare.csv.software");
    if (softwareRead.state === "error") {
      sections.push({
        title: softwareTitle,
        rows: [],
        notes: [softwareError(namesOf(softwareRead.failed))],
      });
    } else if (software) {
      sections.push(
        software.empty
          ? {
              title: softwareTitle,
              rows: [],
              notes: [t("deviceCompare.noSoftwareRecorded")],
            }
          : {
              title: softwareTitle,
              rows: [
                [
                  t("deviceCompare.csv.common"),
                  software.common.join("; ") ||
                    t("deviceCompare.noSharedSoftwareDetected"),
                ],
                ...devices.map((device) => [
                  t("deviceCompare.csv.uniqueToDevice", { hostname: device.name }),
                  software.unique.get(device.id)?.join("; ") ||
                    noUniqueSoftwareText(device),
                ]),
              ],
            },
      );
    }

    const patchTitle = t("deviceCompare.csv.patches");
    if (patchRead.state === "error") {
      sections.push({
        title: patchTitle,
        rows: [],
        notes: [patchError(namesOf(patchRead.failed))],
      });
    } else if (!anyPatchData) {
      sections.push({
        title: patchTitle,
        rows: [],
        notes: [t("deviceCompare.noPatchDataAvailable")],
      });
    } else {
      const count = (state: "installed" | "pending") => (device: ComparedDevice) =>
        hasPatchData(device)
          ? String(patchCounts(device)[state])
          : t("deviceCompare.noPatchDataAvailable");
      sections.push({
        title: patchTitle,
        columns,
        rows: [
          perDevice(patchStateLabels.installed, count("installed")),
          perDevice(patchStateLabels.pending, count("pending")),
          ...patchRows.map((row) =>
            perDevice(row.name, (device) =>
              patchStateLabel(row.states[device.id]),
            ),
          ),
        ],
      });
    }

    sections.push({
      title: `${t("deviceCompare.csv.performance")}: ${t(/* i18n-dynamic */ `deviceCompare.labels.${metricKey}`)}, ${timeRangeLabels[timeRange]}`,
      columns,
      rows: performance.rows.map((row) =>
        perDevice(formatDateTime(row.timestamp, effectiveTimezone), (device) =>
          device.id in row ? formatPercent(row[device.id]) : "",
        ),
      ),
      notes: performance.notes.map((note) => coverageText(note, note.device.name)),
    });
    return sections;
  };

  const noUniqueSoftwareText = (device: ComparedDevice) =>
    softwareRead.state === "ready" &&
    softwareRead.byDevice.get(device.id)?.length === 0
      ? t("deviceCompare.noSoftwareRecordedOnDevice")
      : t("deviceCompare.noUniqueSoftware");

  const handleExportCsv = () => {
    if (!canExport) return;
    const csv = buildCsv(
      [
        t("deviceCompare.csv.category"),
        t("deviceCompare.csv.item"),
        ...devices.map((device) => device.name),
      ],
      buildReport(),
    );
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");
    link.href = url;
    link.download = t("deviceCompare.csv.filename", {
      timestamp: Date.now(),
    });
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const handleExportPdf = () => {
    if (!canExport) return;
    const html = buildPdfHtml(
      {
        title: t("deviceCompare.deviceComparison"),
        reportTitle: t("deviceCompare.report.title"),
        generated: `${t("deviceCompare.report.generated")} ${formatDateTime(Date.now(), effectiveTimezone)}`,
      },
      buildReport(),
    );
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const blobUrl = URL.createObjectURL(blob);
    const printWindow = window.open(blobUrl, "_blank", "width=900,height=700");
    if (!printWindow) {
      URL.revokeObjectURL(blobUrl);
      return;
    }
    printWindow.addEventListener("afterprint", () =>
      URL.revokeObjectURL(blobUrl),
    );
    printWindow.addEventListener("load", () => {
      printWindow.focus();
      printWindow.print();
    });
  };

  if (deviceOptions.state === 'loading' && deviceOptions.options.length === 0) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">
            {t("deviceCompare.loadingDevices")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {t("deviceCompare.deviceComparison")}{" "}
            <MaturityBadge feature="device_compare" />
          </h1>
          <p className="text-muted-foreground">
            {t(
              "deviceCompare.compareHardwareSoftwarePatchesAndPerformance",
            )}{" "}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleExportPdf}
            disabled={!canExport}
            className="inline-flex items-center gap-2 rounded-md border bg-card px-3 py-2 text-sm font-medium shadow-xs hover:bg-muted disabled:opacity-50"
          >
            <FileText className="h-4 w-4" />
            {t("deviceCompare.exportPdf")}{" "}
          </button>
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={!canExport}
            className="inline-flex items-center gap-2 rounded-md border bg-card px-3 py-2 text-sm font-medium shadow-xs hover:bg-muted disabled:opacity-50"
          >
            <FileDown className="h-4 w-4" />
            {t("deviceCompare.exportCsv")}{" "}
          </button>
          <button
            type="button"
            onClick={handleShare}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground shadow-xs hover:opacity-90"
          >
            <Share2 className="h-4 w-4" />
            {copied
              ? t("deviceCompare.linkCopied")
              : t("deviceCompare.shareLink")}
          </button>
        </div>
      </div>

      {deviceOptions.state === 'error' && (
        <div className="flex items-center justify-between rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              {t("deviceCompare.failedToLoadDevices2")} {deviceOptions.error?.message}
            </span>
          </div>
          <button
            type="button"
            onClick={deviceOptions.retry}
            className="shrink-0 rounded-md border border-destructive/40 px-3 py-1.5 text-xs font-medium hover:bg-destructive/10"
          >
            {t("deviceCompare.retry")}{" "}
          </button>
        </div>
      )}

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="space-y-4 lg:max-w-xl">
            <div>
              <h2 className="text-lg font-semibold">
                {t("deviceCompare.selectDevices24")}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t("deviceCompare.chooseTheDevicesYouWantTo")}{" "}
              </p>
            </div>
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                placeholder={t("deviceCompare.searchByHostname")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="max-h-72 space-y-2 overflow-auto pr-1">
              {filteredDevices.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t("deviceCompare.noDevicesMatchYourSearch")}
                </p>
              ) : (
                filteredDevices.map((device) => {
                  const isSelected = selectedIds.includes(device.id);
                  const disabled = !isSelected && selectionLimitReached;

                  return (
                    <button
                      key={device.id}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleToggleDevice(device.id)}
                      className={`flex w-full items-center justify-between rounded-md border p-3 text-left transition ${
                        isSelected
                          ? "border-primary/50 bg-primary/5"
                          : "border-muted hover:border-primary/30 hover:bg-muted/40"
                      } ${disabled ? "opacity-50" : ""}`}
                    >
                      <div className="flex items-start gap-3">
                        <div
                          className={`mt-1 h-2.5 w-2.5 rounded-full ${
                            device.status === "online"
                              ? "bg-green-500"
                              : device.status === "maintenance"
                                ? "bg-yellow-500"
                                : "bg-red-500"
                          }`}
                        />
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-medium">
                              {device.hostname}
                            </span>
                            <span
                              className={`rounded-full border px-2 py-0.5 text-xs ${statusColors[device.status]}`}
                            >
                              {statusLabels[device.status]}
                            </span>
                          </div>
                          <div className="mt-1 text-xs text-muted-foreground">
                            {[device.os && osLabel(device.os), device.siteName]
                              .filter(Boolean)
                              .join(" · ")}
                          </div>
                        </div>
                      </div>
                      {isSelected ? (
                        <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-primary text-primary-foreground">
                          <Check className="h-4 w-4" />
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {disabled
                            ? t("deviceCompare.limitReached")
                            : t("deviceCompare.add")}
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="w-full space-y-4 lg:max-w-sm">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">
                {t("deviceCompare.selectedDevices")}
              </h3>
              <button
                type="button"
                onClick={handleClear}
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                {t("deviceCompare.clearAll")}{" "}
              </button>
            </div>
            {selectedIds.length === 0 ? (
              <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
                {t("deviceCompare.selectAtLeastTwoDevicesTo")}{" "}
              </div>
            ) : (
              <div className="space-y-2">
                {selectedIds.map((id) => {
                  const read = deviceReads.get(id);
                  const name = read.state === "ready" ? read.data.name : nameOf(id);
                  return (
                    <div
                      key={id}
                      className="flex items-center justify-between rounded-md border px-3 py-2"
                    >
                      <div>
                        <div className="text-sm font-medium">
                          <EntityLink kind="device" id={id} name={name} />
                        </div>
                        {read.state === "ready" && (
                          <div className="text-xs text-muted-foreground">
                            {specRows[0].value(read.data)}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleToggleDevice(id)}
                        className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                        aria-label={t("deviceCompare.removeDevice", {
                          hostname: name,
                        })}
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            <div
              className={`rounded-md border p-3 text-xs ${canCompare ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700" : "border-muted text-muted-foreground"}`}
            >
              {canCompare
                ? t("deviceCompare.readyToCompare", {
                    count: devices.length,
                  })
                : selectedIds.length < 2
                  ? t("deviceCompare.selectAtLeastTwoDevicesTo2")
                  : loadingDetails
                    ? t("deviceCompare.fetchingComparisonData")
                    : t("deviceCompare.tooFewDevicesRead")}
            </div>
          </div>
        </div>
      </div>

      {failedIds.map((id) => (
        <ReadError
          key={id}
          message={withDeviceLinks(deviceNotRead, [{ id, name: nameOf(id) }])}
          onRetry={() => retryDevice(id)}
        />
      ))}

      {loadingDetails && (
        <ReadProgress message={t("deviceCompare.fetchingComparisonData")} />
      )}

      {canCompare && (
        <>
          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-lg font-semibold">
                  {t("deviceCompare.specsAtAGlance")}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {t("deviceCompare.sideBySideHardwareAndAgent")}
                </p>
              </div>
              <span className="text-xs text-muted-foreground">
                {t("deviceCompare.deviceCount", {
                  count: devices.length,
                })}
              </span>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted/40">
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="py-2">{t("deviceCompare.spec")}</th>
                    {devices.map((device) => (
                      <th key={device.id} className="py-2">
                        <DeviceCell device={device} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {specRows.map((row) => (
                    <tr key={row.label} className="border-b last:border-0">
                      <td className="py-3 font-medium text-muted-foreground">
                        {row.label}
                      </td>
                      {devices.map((device) => (
                        <td key={device.id} className="py-3">
                          {row.value(device)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-lg font-semibold">
                  {t("deviceCompare.softwareDiff")}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {t("deviceCompare.commonPackagesAndSoftwareUniqueTo")}
                </p>
              </div>
              {software && (
                <span className="text-xs text-muted-foreground">
                  {software.common.length} {t("deviceCompare.commonApps")}
                </span>
              )}
            </div>
            <div className="mt-4">
              {softwareRead.state === "loading" && (
                <ReadProgress message={t("deviceCompare.loadingSoftware")} />
              )}
              {softwareRead.state === "error" && (
                <ReadError
                  message={withDeviceLinks(softwareError, softwareRead.failed)}
                  onRetry={() =>
                    softwareRead.failed.forEach(({ id }) => softwareReads.retry(id))
                  }
                />
              )}
              {software?.empty && (
                <p className="text-sm text-muted-foreground">
                  {t("deviceCompare.noSoftwareRecorded")}
                </p>
              )}
            </div>
            {software && !software.empty && (
              <div className="grid gap-4 lg:grid-cols-3">
                <div className="rounded-md border bg-muted/30 p-4">
                  <h3 className="text-sm font-semibold">
                    {t("deviceCompare.commonSoftware")}
                  </h3>
                  {software.common.length === 0 ? (
                    <p className="mt-3 text-xs text-muted-foreground">
                      {t("deviceCompare.noSharedSoftwareDetected")}
                    </p>
                  ) : (
                    <ul className="mt-3 space-y-1 text-xs text-muted-foreground">
                      {software.common.map((name) => (
                        <li key={name}>{name}</li>
                      ))}
                    </ul>
                  )}
                </div>
                {devices.map((device) => {
                  const unique = software.unique.get(device.id) ?? [];
                  return (
                    <div key={device.id} className="rounded-md border p-4">
                      <h3 className="text-sm font-semibold">
                        {t("deviceCompare.uniqueTo")}{" "}
                        <EntityLink kind="device" id={device.id} name={device.name} />
                      </h3>
                      {unique.length === 0 ? (
                        <p className="mt-3 text-xs text-muted-foreground">
                          {noUniqueSoftwareText(device)}
                        </p>
                      ) : (
                        <ul className="mt-3 space-y-1 text-xs text-muted-foreground">
                          {unique.map((name) => (
                            <li key={name}>{name}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-lg font-semibold">
                  {t("deviceCompare.patchStatusComparison")}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {t("devicePatchStatusTab.compliance.description")}
                </p>
              </div>
              {patchRead.state === "ready" && (
                <span className="text-xs text-muted-foreground">
                  {patchRows.length} {t("deviceCompare.patchesTracked")}
                </span>
              )}
            </div>
            <div className="mt-4">
              {patchRead.state === "loading" && (
                <ReadProgress message={t("deviceCompare.loadingPatches")} />
              )}
              {patchRead.state === "error" && (
                <ReadError
                  message={withDeviceLinks(patchError, patchRead.failed)}
                  onRetry={() =>
                    patchRead.failed.forEach(({ id }) => patchReads.retry(id))
                  }
                />
              )}
              {patchRead.state === "ready" && !anyPatchData && (
                <p className="text-sm text-muted-foreground">
                  {t("deviceCompare.noPatchDataAvailable")}
                </p>
              )}
            </div>
            {anyPatchData && (
              <>
                <div className="grid gap-4 lg:grid-cols-3">
                  {devices.map((device) => {
                    const counts = patchCounts(device);
                    return (
                      <div key={device.id} className="rounded-md border p-4">
                        <h3 className="text-sm font-semibold">
                          <EntityLink kind="device" id={device.id} name={device.name} />
                        </h3>
                        {hasPatchData(device) ? (
                            <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                              <div className="rounded-md bg-emerald-500/10 px-2 py-1 text-emerald-700">
                                {t("devicePatchStatusTab.compliance.installed", {
                                  count: counts.installed,
                                })}
                              </div>
                              <div className="rounded-md bg-amber-500/10 px-2 py-1 text-amber-700">
                                {t("devicePatchStatusTab.compliance.pending", {
                                  count: counts.pending,
                                })}
                              </div>
                            </div>
                        ) : (
                          <p className="mt-3 text-xs text-muted-foreground">
                            {t("deviceCompare.noPatchDataAvailable")}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
                {patchRows.length > 0 && (
                <div className="mt-6 overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-muted/40">
                      <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        <th className="py-2">{t("deviceCompare.patch")}</th>
                        {devices.map((device) => (
                          <th key={device.id} className="py-2">
                            <DeviceCell device={device} />
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {patchRows.map((row) => (
                        <tr key={row.id} className="border-b last:border-0">
                          <td className="py-3 font-medium text-muted-foreground">
                            {row.name}
                          </td>
                          {devices.map((device) => {
                            const state = row.states[device.id];
                            return (
                              <td
                                key={device.id}
                                className={`py-3 ${state ? patchStateStyles[state] : "text-muted-foreground"}`}
                              >
                                {patchStateLabel(state)}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                )}
              </>
            )}
          </div>

          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-lg font-semibold">
                  {t("deviceCompare.performanceComparison")}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {t("deviceCompare.compareCpuRamAndDiskUtilization")}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex rounded-md border">
                  {(["cpu", "ram", "disk"] as MetricKey[]).map((key) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setMetricKey(key)}
                      className={`px-3 py-1.5 text-xs font-medium transition ${
                        metricKey === key
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {key.toUpperCase()}
                    </button>
                  ))}
                </div>
                <label htmlFor="device-compare-time-range" className="sr-only">
                  {t("deviceCompare.timeRangeSelectLabel")}
                </label>
                <select
                  id="device-compare-time-range"
                  value={timeRange}
                  onChange={(event) =>
                    setTimeRange(event.target.value as TimeRange)
                  }
                  className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                >
                  {TIME_RANGES.map((value) => (
                    <option key={value} value={value}>
                      {timeRangeLabels[value]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="mt-6 h-80">
              {performance.rows.length === 0 ? (
                <div className="flex h-full items-center justify-center rounded-md border border-dashed text-sm text-muted-foreground">
                  {t("deviceCompare.noPerformanceDataAvailable")}{" "}
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={performance.rows}>
                    <CartesianGrid
                      strokeDasharray="3 3"
                      className="stroke-muted"
                    />
                    <XAxis
                      dataKey="timestamp"
                      type="number"
                      scale="time"
                      domain={[performance.from, performance.to]}
                      ticks={Array.from(
                        { length: 7 },
                        (_, index) =>
                          performance.from +
                          (index * (performance.to - performance.from)) / 6,
                      )}
                      tickFormatter={(value) =>
                        formatTimestamp(Number(value), timeRange, effectiveTimezone)
                      }
                      tick={{ fontSize: 12 }}
                      className="text-muted-foreground"
                    />
                    <YAxis
                      domain={[0, 100]}
                      tick={{ fontSize: 12 }}
                      className="text-muted-foreground"
                      tickFormatter={(value) => `${value}%`}
                      width={40}
                    />
                    <Tooltip
                      wrapperClassName="chart-tooltip"
                      labelFormatter={(value) =>
                        formatDateTime(Number(value), effectiveTimezone)
                      }
                      formatter={(value, name) => [
                        formatPercent(Number(value)),
                        name,
                      ]}
                    />
                    <Legend />
                    {chartLines.map((line) => (
                      <Line
                        key={line.key}
                        type="monotone"
                        dataKey={line.value}
                        stroke={line.color}
                        strokeWidth={2}
                        connectNulls
                        dot={line.isSingleSample}
                        name={line.device.name}
                        legendType={line.isFirst ? "line" : "none"}
                        activeDot={{ r: 4 }}
                      />
                    ))}
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>
            {performance.notes.length > 0 && (
              <ul className="mt-3 space-y-1 text-xs text-muted-foreground">
                {performance.notes.map((note) => (
                  <li key={note.device.id}>
                    {withDeviceLinks(
                      (name) => coverageText(note, name),
                      [note.device],
                      "muted",
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}

      {!canCompare && !(selectedIds.length >= 2 && loadingDetails) && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-700">
          <AlertTriangle className="mt-0.5 h-4 w-4" />
          {selectedIds.length < 2
            ? t("deviceCompare.selectAtLeastTwoDevicesTo3")
            : t("deviceCompare.tooFewDevicesRead")}
        </div>
      )}
    </div>
  );
}
