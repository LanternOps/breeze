import { useId, useRef, useState } from "react";
import { ChevronDown, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useDeviceOptions } from "../../hooks/useDeviceOptions";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { DeviceOptionPicker } from "../filters/DeviceOptionPicker";

/** Chooses the one device whose scans are shown. The choice opens in place, under its button. */
export default function ScanDeviceFilter({ deviceId, onChange, clearLabel }: {
  deviceId?: string;
  onChange: (deviceId: string | undefined) => void;
  /** What the list then shows, where it is not a list of scans. */
  clearLabel?: string;
}) {
  const { t } = useTranslation("security");
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const panelId = useId();
  const selected = deviceId ? [deviceId] : [];
  // Read when first needed, and from then on: the hook empties its list when it is turned off.
  const needed = useRef(false);
  needed.current ||= open || deviceId !== undefined;
  const options = useDeviceOptions({ search, includeIds: selected, enabled: needed.current });
  const device = options.options.find((option) => option.id === deviceId);
  const label = !deviceId
    ? t("securitySecurityScanManager.allDevices")
    : device
      ? deviceDisplayLabel(device.displayName, device.hostname)
      : t("securitySecurityScanManager.oneDevice");

  return (
    <div className="w-full sm:w-80">
      <div className="flex gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={t("securitySecurityScanManager.filterDevice", { device: label })}
          onClick={() => setOpen(!open)}
          data-testid="scan-filter-device"
          className="flex h-10 min-w-0 flex-1 items-center justify-between gap-2 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="truncate">{label}</span>
          <ChevronDown className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} aria-hidden="true" />
        </button>
        {deviceId && (
          <button
            type="button"
            aria-label={clearLabel ?? t("securitySecurityScanManager.clearDevice")}
            title={clearLabel ?? t("securitySecurityScanManager.clearDevice")}
            onClick={() => onChange(undefined)}
            data-testid="scan-filter-device-clear"
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md border bg-background hover:bg-muted"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>
      {open && (
        <div id={panelId} className="mt-2 rounded-md border bg-card p-3" data-testid="scan-filter-device-panel">
          <DeviceOptionPicker
            result={options}
            selectedIds={selected}
            onSelectedIdsChange={(ids) => {
              onChange(ids[0]);
              setOpen(false);
            }}
            search={search}
            onSearchChange={setSearch}
            selectionMode="single"
          />
        </div>
      )}
    </div>
  );
}
