import { LoadErrorState } from "@/components/shared/states/LoadErrorState";
import type { LoadError } from "@/components/shared/states/loadError";
import { HardDrive, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatNumber } from "@/lib/i18n/format";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import type { FilesystemVolume } from "./useFilesystemVolumes";
import HashLink from "../../shared/HashLink";
import { useDeviceTimezone } from "../deviceTimezone";
import "../../../lib/i18n";

type VolumePickerProps = {
  volumes: FilesystemVolume[];
  /** The scan path currently driving every panel below the picker. */
  selectedScanPath: string;
  onSelect: (scanPath: string) => void;
  loading: boolean;
  error?: LoadError | null;
  /** Reads the volumes again. */
  onRetry: () => void;
};

function formatGb(value: number): string {
  return `${formatNumber(value, { minimumFractionDigits: 0, maximumFractionDigits: 0 })} GB`;
}

function formatScannedAt(value: string, timeZone: string | undefined): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return formatUserDateTime(parsed, {
    timeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * The volume selector for the Disk Cleanup tab (spec §8). Selecting a chip
 * re-keys every panel below it; the picker itself owns no data.
 */
export default function VolumePicker({
  volumes,
  selectedScanPath,
  onSelect,
  loading,
  error,
  onRetry,
}: VolumePickerProps) {
  const { t } = useTranslation("devices");
  const timezone = useDeviceTimezone();

  if (loading) {
    return (
      <div
        data-testid="volume-picker-loading"
        className="flex items-center gap-2 text-sm text-muted-foreground"
        role="status"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {t("deviceFilesystemTab.volumesLoading")}
      </div>
    );
  }

  if (error) {
    return (
      <LoadErrorState
        error={error}
        onRetry={onRetry}
        title={t("deviceFilesystemTab.failedToFetchVolumes")}
        size="sm"
        testId="volume-picker-error"
      />
    );
  }

  if (volumes.length === 0) {
    return (
      <div
        data-testid="volume-picker-empty"
        className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground"
      >
        {t("deviceFilesystemTab.volumesEmpty")}
      </div>
    );
  }

  return (
    <div data-testid="volume-picker" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted-foreground">
          {t("deviceFilesystemTab.volumes")}
        </p>
        {/* Beside the label, never inside a chip: each chip is a <button>. */}
        <HashLink
          hash="performance/storage"
          data-testid="volume-picker-storage-link"
          className="text-xs font-medium text-primary hover:underline"
        >
          {t("deviceFilesystemTab.storageHistoryLink")}
        </HashLink>
      </div>
      <div className="flex flex-wrap gap-2">
        {volumes.map((volume) => {
          const selected = volume.scanPath === selectedScanPath;
          const capacityKnown =
            typeof volume.usedGb === "number" &&
            typeof volume.totalGb === "number" &&
            typeof volume.usedPercent === "number";
          return (
            <button
              key={volume.scanPath}
              type="button"
              data-testid="volume-chip"
              data-volume={volume.scanPath}
              aria-pressed={selected}
              aria-label={t("deviceFilesystemTab.volumeSelectAria", {
                mountPoint: volume.mountPoint,
              })}
              onClick={() => onSelect(volume.scanPath)}
              className={`min-w-[12rem] rounded-md border px-3 py-2 text-left text-xs transition-colors ${
                selected
                  ? "border-primary bg-primary/10"
                  : "hover:bg-muted"
              }`}
            >
              <span className="flex items-center gap-1.5 font-medium">
                <HardDrive className="h-3.5 w-3.5 text-muted-foreground" />
                {volume.mountPoint}
                {volume.isOsRoot && (
                  <span
                    data-testid="volume-os-badge"
                    className="rounded-full border px-1.5 py-0.5 text-[10px] font-semibold uppercase text-muted-foreground"
                  >
                    {t("deviceFilesystemTab.volumeOsBadge")}
                  </span>
                )}
              </span>

              <span data-testid="volume-capacity" className="mt-1 block text-muted-foreground">
                {capacityKnown
                  ? t("deviceFilesystemTab.volumeUsedOfTotal", {
                      used: formatGb(volume.usedGb as number),
                      total: formatGb(volume.totalGb as number),
                    })
                  : t("deviceFilesystemTab.volumeCapacityUnknown")}
              </span>

              {capacityKnown && (
                <span
                  data-testid="volume-usage-bar"
                  className="mt-1 block h-1 w-full overflow-hidden rounded-full bg-muted"
                >
                  <span
                    className="block h-full bg-primary"
                    style={{ width: `${Math.min(100, Math.max(0, volume.usedPercent as number))}%` }}
                  />
                </span>
              )}

              <span className="mt-1 block text-muted-foreground">
                {volume.latestSnapshot
                  ? t("deviceFilesystemTab.volumeLastScanned", {
                      when: formatScannedAt(volume.latestSnapshot.capturedAt, timezone),
                    })
                  : t("deviceFilesystemTab.volumeNeverScanned")}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
