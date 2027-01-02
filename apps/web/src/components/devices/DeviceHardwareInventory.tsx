import { useCallback, useEffect, useMemo, useState } from "react";
import { Cpu, HardDrive, MemoryStick, Network } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import AssetCircuitCard from "./AssetCircuitCard";
import HashLink from "../shared/HashLink";
import StorageHealthSection from "./hardware/StorageHealthSection";
import { formatNumber } from "@/lib/i18n/format";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useStableT } from "@/lib/i18n/useStableT";
import "../../lib/i18n";

type DiskDrive = {
  id?: string;
  name?: string;
  model?: string;
  sizeGb?: number | string;
  sizeGB?: number | string;
  capacityGb?: number | string;
  usedGb?: number | string;
  usedGB?: number | string;
  used?: number | string;
  totalGb?: number | string;
  usedPercent?: number | string;
  percentUsed?: number | string;
  usagePercent?: number | string;
  mountPoint?: string;
  device?: string;
  health?: string;
  status?: string;
};

type NetworkAdapter = {
  id?: string;
  name?: string;
  interfaceName?: string;
  ipAddress?: string;
  ip?: string;
  macAddress?: string;
  mac?: string;
  isPrimary?: boolean;
  speedMbps?: number | string;
  status?: string;
};

type HardwareInventory = {
  cpuModel?: string | null;
  cpuCores?: number | null;
  cpuThreads?: number | null;
  ramTotalMb?: number | null;
  diskTotalGb?: number | null;
  // Memory summary (#5351): null until the agent reports slot inventory.
  memorySlotsTotal?: number | null;
  memoryMaxCapacityMb?: number | null;
  memorySoldered?: boolean | null;
  memoryObservedAt?: string | null;
};

// One physical memory slot (#5351), populated or empty, as returned by
// GET /devices/:id/hardware `memoryModules` (ordered by slot).
type MemoryModule = {
  id?: string;
  slotKey?: string;
  slotIndex?: number;
  locator?: string;
  bankLabel?: string | null;
  populated?: boolean;
  capacityMb?: number | null;
  memoryType?: string | null;
  formFactor?: string | null;
  speedMts?: number | null;
  configuredSpeedMts?: number | null;
  manufacturer?: string | null;
  partNumber?: string | null;
  serialNumber?: string | null;
};

type HardwareInventoryResponse = HardwareInventory & {
  hardware?: HardwareInventory;
  memoryModules?: MemoryModule[];
  disks?: DiskDrive[];
  diskDrives?: DiskDrive[];
  drives?: DiskDrive[];
  networkAdapters?: NetworkAdapter[];
  networkInterfaces?: NetworkAdapter[];
  adapters?: NetworkAdapter[];
};

type DeviceHardwareInventoryProps = {
  deviceId: string;
};

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatGb(value: number | null | undefined, t: TFunction): string {
  if (value === null || value === undefined) return t("recordWords.notReported");
  if (value >= 1024)
    return `${formatNumber(value / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} TB`;
  return `${formatNumber(value, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GB`;
}

function formatRam(valueMb: number | null | undefined, t: TFunction): string {
  if (valueMb === null || valueMb === undefined) return t("recordWords.notReported");
  const gb = valueMb / 1024;
  return gb >= 1
    ? `${formatNumber(gb, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GB`
    : `${formatNumber(valueMb)} MB`;
}

function formatSpeed(value: number): string {
  return formatNumber(value);
}

function positive(values: Array<number | null | undefined>): number[] {
  return values.filter((v): v is number => typeof v === "number" && v > 0);
}

/**
 * Card speed line: one value when every populated module runs at the same
 * speed, a range when mixed. Configured (running) speed is preferred; rated
 * speed is the fallback, and the caller labels which one is shown.
 */
function summarizeSpeed(
  modules: MemoryModule[],
): { label: string; kind: "configured" | "rated" } | null {
  const populated = modules.filter((module) => module.populated);
  const configured = positive(populated.map((m) => m.configuredSpeedMts));
  const rated = positive(populated.map((m) => m.speedMts));
  const kind = configured.length > 0 ? "configured" : "rated";
  const speeds = kind === "configured" ? configured : rated;
  if (speeds.length === 0) return null;
  const min = Math.min(...speeds);
  const max = Math.max(...speeds);
  const label =
    min === max
      ? `${formatSpeed(min)} MT/s`
      : `${formatSpeed(min)}–${formatSpeed(max)} MT/s`;
  return { label, kind };
}

function getHealthBadge(t: TFunction, health?: string, status?: string) {
  const normalized = (health || status || "").toLowerCase();
  // A word the server uses for a known state is translated; any other is shown as reported.
  const labelFor = (state: "healthy" | "warning" | "critical" | "unknown") =>
    normalized === "" || normalized === state ? t(/* i18n-dynamic */ `recordWords.health.${state}`) : health || status || "";
  if (["healthy", "ok", "good", "normal"].includes(normalized)) {
    return {
      label: labelFor("healthy"),
      className: "bg-success/15 text-success border-success/30",
    };
  }
  if (["warning", "degraded"].includes(normalized)) {
    return {
      label: labelFor("warning"),
      className: "bg-warning/15 text-warning border-warning/30",
    };
  }
  if (["critical", "failed", "error"].includes(normalized)) {
    return {
      label: labelFor("critical"),
      className: "bg-destructive/15 text-destructive border-destructive/30",
    };
  }
  return {
    label: labelFor("unknown"),
    className: "bg-muted/40 text-muted-foreground border-muted",
  };
}

export default function DeviceHardwareInventory({
  deviceId,
}: DeviceHardwareInventoryProps) {
  const { t } = useTranslation("devices");
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [hardware, setHardware] = useState<HardwareInventory | null>(null);
  const [disks, setDisks] = useState<DiskDrive[]>([]);
  const [adapters, setAdapters] = useState<NetworkAdapter[]>([]);
  const [memoryModules, setMemoryModules] = useState<MemoryModule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  const fetchHardware = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetchWithAuth(`/devices/${deviceId}/hardware`);
      if (!response.ok) throw new Error(stableT("deviceHardwareInventory.failedToFetchHardwareInventory"));
      const json: HardwareInventoryResponse & {
        data?: HardwareInventoryResponse;
      } = await response.json();
      const payload = json?.data ?? json;
      const normalizedHardware = payload.hardware ?? payload;
      const diskList =
        payload.disks ?? payload.diskDrives ?? payload.drives ?? [];
      const adapterList =
        payload.networkAdapters ??
        payload.networkInterfaces ??
        payload.adapters ??
        [];

      setHardware(normalizedHardware);
      setDisks(Array.isArray(diskList) ? diskList : []);
      setAdapters(Array.isArray(adapterList) ? adapterList : []);
      setMemoryModules(
        Array.isArray(payload.memoryModules) ? payload.memoryModules : [],
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : stableT("deviceHardwareInventory.failedToFetchHardwareInventory"),
      );
    } finally {
      setLoading(false);
    }
  }, [deviceId, stableT]);

  useEffect(() => {
    fetchHardware();
  }, [fetchHardware]);

  const diskRows = useMemo(() => {
    return disks.map((disk, index) => {
      const sizeGb = toNumber(
        disk.sizeGb ?? disk.sizeGB ?? disk.totalGb ?? disk.capacityGb ?? null,
      );
      const usedGb = toNumber(disk.usedGb ?? disk.usedGB ?? disk.used ?? null);
      const percentValue = toNumber(
        disk.percentUsed ?? disk.usagePercent ?? disk.usedPercent ?? null,
      );
      const computedPercent =
        percentValue ??
        (sizeGb && usedGb
          ? Math.min(100, Math.round((usedGb / sizeGb) * 100))
          : null);

      return {
        key: disk.id ?? `${disk.name ?? disk.model ?? "disk"}-${index}`,
        name: disk.name ?? disk.mountPoint ?? disk.model ?? t("recordWords.hardware.disk", { number: index + 1 }),
        sizeLabel: formatGb(sizeGb, t),
        usedLabel:
          usedGb !== null
            ? formatGb(usedGb, t)
            : t("deviceHardwareInventory.notReported"),
        percentLabel:
          computedPercent !== null
            ? `${computedPercent}%`
            : t("deviceHardwareInventory.notReported"),
        health: getHealthBadge(t, disk.health, disk.status),
      };
    });
  }, [disks, t]);

  // #5351: slot usage + speed for the memory card. No module rows and no
  // memoryObservedAt = the agent never reported slot inventory (it needs an
  // update) — shown as a hint, not as a misleading "0 of 0 slots".
  const memorySummary = useMemo(() => {
    const reported =
      memoryModules.length > 0 || Boolean(hardware?.memoryObservedAt);
    const used = memoryModules.filter((module) => module.populated).length;
    const total = hardware?.memorySlotsTotal ?? memoryModules.length;
    return {
      reported,
      used,
      total,
      soldered: hardware?.memorySoldered === true,
      speed: summarizeSpeed(memoryModules),
    };
  }, [memoryModules, hardware?.memoryObservedAt, hardware?.memorySlotsTotal, hardware?.memorySoldered]);

  // Compute total storage from disks
  const totalStorageGb = useMemo(() => {
    if (!disks || disks.length === 0) return hardware?.diskTotalGb ?? null;
    const seen = new Set<string>();
    let total = 0;
    for (const disk of disks) {
      const size = toNumber(
        disk.totalGb ?? disk.sizeGb ?? disk.capacityGb ?? null,
      );
      const deviceKey = disk.device ?? disk.mountPoint ?? disk.id;
      if (disk.mountPoint === "/" || disk.mountPoint === "C:\\") {
        return size;
      }
      if (deviceKey && !seen.has(deviceKey)) {
        seen.add(deviceKey);
        total += size ?? 0;
      }
    }
    return total > 0 ? total : (hardware?.diskTotalGb ?? null);
  }, [disks, hardware?.diskTotalGb]);

  if (loading) {
    return (
      <div className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">
            {t("deviceHardwareInventory.loadingHardwareInventory")}
          </p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchHardware}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t("deviceHardwareInventory.retry")}{" "}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Cpu className="h-4 w-4" />
            CPU
          </div>
          <p className="mt-3 text-lg font-semibold">
            {hardware?.cpuModel || t("recordWords.notReported")}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            {hardware?.cpuCores
              ? `${hardware.cpuCores} cores`
              : t("deviceHardwareInventory.coresNotReported")}
            {hardware?.cpuThreads ? ` • ${hardware.cpuThreads} threads` : ""}
          </p>
        </div>

        <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <MemoryStick className="h-4 w-4" />
            {t("deviceHardwareInventory.memory")}{" "}
          </div>
          <p className="mt-3 text-lg font-semibold">
            {formatRam(hardware?.ramTotalMb, t)}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("deviceHardwareInventory.totalInstalledRam")}
          </p>
          {memorySummary.soldered ? (
            <p
              className="mt-1 text-sm text-muted-foreground"
              data-testid="memory-on-package"
            >
              {t("deviceHardwareInventory.onPackageMemory")}
            </p>
          ) : (
            memorySummary.reported &&
            memorySummary.total > 0 && (
              <p
                className="mt-1 text-sm text-muted-foreground"
                data-testid="memory-slots-used"
              >
                {t("deviceHardwareInventory.memorySlotsUsed", {
                  used: memorySummary.used,
                  total: memorySummary.total,
                })}
              </p>
            )
          )}
          {memorySummary.speed && (
            <p
              className="mt-1 text-sm text-muted-foreground"
              data-testid="memory-speed-summary"
            >
              {memorySummary.speed.kind === "configured"
                ? t("deviceHardwareInventory.memorySpeedConfigured", {
                    speed: memorySummary.speed.label,
                  })
                : t("deviceHardwareInventory.memorySpeedRated", {
                    speed: memorySummary.speed.label,
                  })}
            </p>
          )}
          {/* #7214 (paper cut #21): the reported max capacity is stored and
              returned by the API but was never shown anywhere on this tab. */}
          {typeof hardware?.memoryMaxCapacityMb === "number" &&
            hardware.memoryMaxCapacityMb > 0 && (
              <p
                className="mt-1 text-sm text-muted-foreground"
                data-testid="memory-max-capacity"
              >
                {t("deviceHardwareInventory.memoryMaxCapacity", {
                  capacity: formatRam(hardware.memoryMaxCapacityMb, t),
                })}
              </p>
            )}
        </div>

        <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <HardDrive className="h-4 w-4" />
            {t("deviceHardwareInventory.storage")}{" "}
          </div>
          <p className="mt-3 text-lg font-semibold">
            {formatGb(totalStorageGb, t)}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("deviceHardwareInventory.totalDiskCapacity")}
          </p>
        </div>
      </div>

      <div
        className="min-w-0 rounded-lg border bg-card p-6 shadow-xs"
        data-testid="memory-modules-card"
      >
        <h3 className="text-sm font-semibold">
          {t("deviceHardwareInventory.memoryModules")}
        </h3>
        {!memorySummary.reported ? (
          <p
            className="mt-4 text-sm text-muted-foreground"
            data-testid="memory-modules-not-reported"
          >
            {t("deviceHardwareInventory.memoryNotReported")}
          </p>
        ) : memoryModules.length === 0 ? (
          memorySummary.soldered ? (
            // #7214 (paper cut #21): on-package (soldered) memory has no
            // discrete slots to enumerate — say so explicitly instead of the
            // generic "no modules reported", which reads like missing data.
            <p
              className="mt-4 text-sm text-muted-foreground"
              data-testid="memory-modules-on-package"
            >
              {t("deviceHardwareInventory.memoryModulesOnPackage")}
            </p>
          ) : (
            <p className="mt-4 text-sm text-muted-foreground">
              {t("deviceHardwareInventory.noMemoryModulesReported")}
            </p>
          )
        ) : (
          <div
            className="mt-4 overflow-x-auto rounded-md border"
            data-testid="memory-modules-scroll"
          >
            <table
              className="min-w-full divide-y"
              data-testid="memory-modules-table"
            >
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="whitespace-nowrap px-4 py-3">
                    {t("deviceHardwareInventory.slot")}
                  </th>
                  <th className="whitespace-nowrap px-4 py-3">
                    {t("deviceHardwareInventory.capacity")}
                  </th>
                  <th className="whitespace-nowrap px-4 py-3">
                    {t("deviceHardwareInventory.memoryType")}
                  </th>
                  <th className="whitespace-nowrap px-4 py-3">
                    {t("deviceHardwareInventory.speed")}
                  </th>
                  <th className="whitespace-nowrap px-4 py-3">
                    {t("deviceHardwareInventory.manufacturer")}
                  </th>
                  <th className="whitespace-nowrap px-4 py-3">
                    {t("deviceHardwareInventory.partNumber")}
                  </th>
                  <th className="whitespace-nowrap px-4 py-3">
                    {t("deviceHardwareInventory.serialNumber")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {memoryModules.map((module, index) => {
                  const key = module.id ?? module.slotKey ?? `slot-${index}`;
                  const slot = (
                    <td className="whitespace-nowrap px-4 py-3">
                      <div className="font-medium">
                        {module.locator || `#${index + 1}`}
                      </div>
                      {module.bankLabel && (
                        <div className="text-xs text-muted-foreground">
                          {module.bankLabel}
                        </div>
                      )}
                    </td>
                  );
                  if (!module.populated) {
                    return (
                      <tr
                        key={key}
                        className="text-sm"
                        data-testid="memory-module-row"
                      >
                        {slot}
                        <td
                          colSpan={6}
                          className="px-4 py-3 text-muted-foreground"
                        >
                          <span
                            className="inline-flex items-center rounded-full border border-muted bg-muted/40 px-2.5 py-0.5 text-xs font-medium"
                            data-testid="memory-module-empty"
                          >
                            {t("deviceHardwareInventory.emptySlot")}
                          </span>
                        </td>
                      </tr>
                    );
                  }
                  const running = module.configuredSpeedMts ?? null;
                  const rated = module.speedMts ?? null;
                  const shown = running ?? rated;
                  return (
                    <tr
                      key={key}
                      className="text-sm"
                      data-testid="memory-module-row"
                    >
                      {slot}
                      <td className="whitespace-nowrap px-4 py-3">
                        {module.capacityMb
                          ? formatRam(module.capacityMb, t)
                          : "—"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">
                        {[module.memoryType, module.formFactor]
                          .filter(Boolean)
                          .join(" · ") || "—"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">
                        {shown ? `${formatSpeed(shown)} MT/s` : "—"}
                        {running && rated && running !== rated && (
                          <span className="ml-1 text-xs">
                            (
                            {t("deviceHardwareInventory.ratedSpeed", {
                              speed: `${formatSpeed(rated)} MT/s`,
                            })}
                            )
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">
                        {module.manufacturer || "—"}
                      </td>
                      {/* #7214 (paper cut #21): part/serial values (often
                          15-25+ chars) previously forced the table wider than
                          its scroll container at narrow viewports (Serial
                          overflowed at 1200px). Truncate with a tooltip
                          instead of an unconditional nowrap cell. */}
                      <td
                        className="max-w-[10rem] truncate px-4 py-3 font-mono text-xs"
                        title={module.partNumber || undefined}
                      >
                        {module.partNumber || "—"}
                      </td>
                      <td
                        className="max-w-[10rem] truncate px-4 py-3 font-mono text-xs"
                        title={module.serialNumber || undefined}
                      >
                        {module.serialNumber || "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <StorageHealthSection deviceId={deviceId} />

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">
              {t("deviceHardwareInventory.diskDrives")}
            </h3>
            <HashLink
              hash="performance/storage"
              data-testid="hardware-disks-storage-link"
              className="text-xs font-medium text-primary hover:underline"
            >
              {t("deviceHardwareInventory.storageHistoryLink")}
            </HashLink>
          </div>
          <div className="relative mt-4 overflow-x-auto rounded-md border">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">
                    {t("deviceHardwareInventory.drive")}
                  </th>
                  <th className="px-4 py-3">
                    {t("deviceHardwareInventory.size")}
                  </th>
                  <th className="px-4 py-3">
                    {t("deviceHardwareInventory.used")}
                  </th>
                  <th className="px-4 py-3">
                    {t("deviceHardwareInventory.usedPercent")}
                  </th>
                  <th className="px-4 py-3">
                    {t("deviceHardwareInventory.health")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {diskRows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="px-4 py-6 text-center text-sm text-muted-foreground"
                    >
                      {t(
                        "deviceHardwareInventory.noDiskInventoryReported",
                      )}{" "}
                    </td>
                  </tr>
                ) : (
                  diskRows.map((disk) => (
                    <tr key={disk.key} className="text-sm">
                      <td className="px-4 py-3 font-medium">{disk.name}</td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {disk.sizeLabel}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {disk.usedLabel}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {disk.percentLabel}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${disk.health.className}`}
                        >
                          {disk.health.label}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="text-sm font-semibold">
            {t("deviceHardwareInventory.networkAdapters")}
          </h3>
          <div className="mt-4 space-y-3">
            {adapters.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t("deviceHardwareInventory.noNetworkAdaptersReported")}
              </p>
            ) : (
              adapters.map((adapter, index) => {
                const name =
                  adapter.name ??
                  adapter.interfaceName ??
                  t("recordWords.hardware.adapter", { number: index + 1 });
                const ip = adapter.ipAddress ?? adapter.ip ?? t("recordWords.notReported");
                const mac = adapter.macAddress ?? adapter.mac ?? t("recordWords.notReported");
                const speed = adapter.speedMbps
                  ? `${adapter.speedMbps} Mbps`
                  : t("deviceHardwareInventory.speedNotReported");
                return (
                  <div
                    key={adapter.id ?? `${name}-${index}`}
                    className="rounded-md border p-3"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
                        <Network className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 break-words">{name}</span>
                      </div>
                      {adapter.isPrimary && (
                        <span className="rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                          {t("deviceHardwareInventory.primary")}{" "}
                        </span>
                      )}
                    </div>
                    <dl className="mt-3 space-y-1 text-xs text-muted-foreground">
                      <div className="flex justify-between gap-3">
                        <dt>{t("deviceHardwareInventory.ipAddress")}</dt>
                        <dd className="min-w-0 break-all text-right font-mono">{ip}</dd>
                      </div>
                      <div className="flex justify-between gap-3">
                        <dt>{t("deviceHardwareInventory.macAddress")}</dt>
                        <dd className="min-w-0 break-all text-right font-mono">{mac}</dd>
                      </div>
                      <div className="flex justify-between">
                        <dt>{t("deviceHardwareInventory.linkSpeed")}</dt>
                        <dd>{speed}</dd>
                      </div>
                    </dl>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* WAN role and circuit sit below the adapters they describe; a
          workstation lists a "Mark as WAN" link per virtual adapter, which is
          noise anywhere but here. */}
      <AssetCircuitCard subject="device" id={deviceId} />
    </div>
  );
}
