import { useState, useEffect, useCallback, useRef } from "react";
import { Loader2, ChevronLeft, ChevronRight } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { formatDate } from "@/lib/dateTimeFormat";
import { Drawer } from "../shared/Drawer";
import { useDeviceListPreview } from "../devices/list/useDeviceListPreview";
import ApplicationDevicesDrawer from "./ApplicationDevicesDrawer";
type DeviceRow = {
  deviceId: string;
  hostname: string;
  osType: string;
  osVersion: string;
  version: string | null;
  lastSeen: string | null;
};
type DeviceDrawerProps = {
  softwareName: string;
  vendor?: string | null;
  /** One site's devices only (#14521): the inventory's resolved site filter. */
  siteId?: string;
  onClose: () => void;
};
/** A site-filtered read the API refused: shown as a state, never retried without the site. */
type SiteRefusal = "forbidden" | "notFound";
/**
 * The Software Inventory application drawer: the shared device list. The list
 * below is unreachable now and goes in W3b (#13852).
 */
export default function DeviceDrawer(props: DeviceDrawerProps) {
  const preview = useDeviceListPreview();
  if (!preview.settled) {
    return (
      <Drawer open onClose={props.onClose} dataTestId="software-app-devices-drawer" title={props.softwareName}>
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </Drawer>
    );
  }
  if (preview.available) return <ApplicationDevicesDrawer {...props} />;
  return <LegacyDeviceDrawer {...props} />;
}

function LegacyDeviceDrawer({
  softwareName,
  vendor,
  siteId,
  onClose,
}: DeviceDrawerProps) {
  useTranslation("policies");
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [siteRefusal, setSiteRefusal] = useState<SiteRefusal | null>(null);
  const [failed, setFailed] = useState(false);
  // Only the latest request may write: a late answer for another site or page is dropped.
  const latestRequest = useRef(0);
  const limit = 25;
  const fetchDevices = useCallback(async () => {
    const request = ++latestRequest.current;
    setLoading(true);
    setSiteRefusal(null);
    setFailed(false);
    try {
      const params = new URLSearchParams({
        limit: String(limit),
        offset: String(offset),
      });
      if (vendor) params.set("vendor", vendor);
      if (siteId) params.set("siteId", siteId);
      const res = await fetchWithAuth(
        `/software-inventory/${encodeURIComponent(softwareName)}/devices?${params}`,
      );
      if (request !== latestRequest.current) return;
      if (siteId && (res.status === 403 || res.status === 404)) {
        setDevices([]);
        setTotal(0);
        setSiteRefusal(res.status === 403 ? "forbidden" : "notFound");
        return;
      }
      if (!res.ok)
        throw new Error(
          i18n.t("policies:software.deviceDrawer.failedToFetchDevices"),
        );
      const data = await res.json();
      if (request !== latestRequest.current) return;
      setDevices(Array.isArray(data.data) ? data.data : []);
      setTotal(data.pagination?.total ?? 0);
    } catch (err) {
      if (request !== latestRequest.current) return;
      console.error("[DeviceDrawer] loading the application's devices failed", err);
      setDevices([]);
      setTotal(0);
      setFailed(true);
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, [softwareName, vendor, siteId, offset]);
  useEffect(() => {
    fetchDevices();
  }, [fetchDevices]);
  const totalPages = Math.ceil(total / limit);
  const currentPage = Math.floor(offset / limit) + 1;
  return (
    <Drawer
      open
      onClose={onClose}
      width="max-w-lg"
      dataTestId="software-app-devices-drawer"
      title={
        <span className="block min-w-0">
          <span className="block truncate">
            {i18n.t("policies:software.deviceDrawer.devicesWith", {
              name: softwareName,
            })}
          </span>
          {vendor && (
            <span className="block truncate text-sm font-normal text-muted-foreground">
              {i18n.t("policies:software.deviceDrawer.by", { vendor })}
            </span>
          )}
        </span>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : siteRefusal ? (
            <p
              data-testid="software-drawer-site-error"
              role="alert"
              className="px-6 py-8 text-center text-sm text-destructive-ink"
            >
              {siteRefusal === "forbidden"
                ? i18n.t("common:shared.siteScope.forbidden")
                : i18n.t("common:shared.siteScope.notFound")}
            </p>
          ) : failed ? (
            <p
              data-testid="software-drawer-error"
              role="alert"
              className="px-6 py-8 text-center text-sm text-destructive-ink"
            >
              {i18n.t("policies:software.deviceDrawer.failedToFetchDevices")}
            </p>
          ) : devices.length === 0 ? (
            <p className="px-6 py-8 text-center text-sm text-muted-foreground">
              {i18n.t(
                "policies:software.deviceDrawer.noDevicesFoundWithThisSoftware",
              )}
            </p>
          ) : (
            <table className="min-w-full text-sm">
              <thead className="sticky top-0 z-10 bg-card bg-linear-to-r from-muted/30 to-muted/30 text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-6 py-3">
                    {i18n.t("policies:software.deviceDrawer.hostname")}
                  </th>
                  <th className="px-4 py-3">
                    {i18n.t("policies:software.deviceDrawer.oS")}
                  </th>
                  <th className="px-4 py-3">
                    {i18n.t("policies:software.deviceDrawer.version")}
                  </th>
                  <th className="px-4 py-3">
                    {i18n.t("policies:software.deviceDrawer.lastSeen")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {devices.map((d) => (
                  <tr key={d.deviceId} className="hover:bg-muted/20">
                    <td className="px-6 py-3">
                      <a
                        href={`/devices/${d.deviceId}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {d.hostname}
                      </a>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {d.osType}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {d.version ?? "-"}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {d.lastSeen ? formatDate(d.lastSeen) : "-"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer / Pagination */}
        {total > limit && (
          <div className="flex items-center justify-between border-t px-6 py-3 text-sm">
            <span className="text-muted-foreground">
              {i18n.t("policies:software.deviceDrawer.deviceTotal", {
                count: total,
              })}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - limit))}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-40"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="text-muted-foreground">
                {currentPage} / {totalPages}
              </span>
              <button
                type="button"
                disabled={offset + limit >= total}
                onClick={() => setOffset(offset + limit)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-40"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
