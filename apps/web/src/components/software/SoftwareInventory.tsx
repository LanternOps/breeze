import { useState, useEffect, useCallback, useRef } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Package,
  RotateCcw,
  Search,
  ShieldCheck,
  ShieldX,
} from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";
import DeviceDrawer from "./DeviceDrawer";
import {
  closeDrawerHash,
  inventorySiteHash,
  readDrawerHash,
  readSiteHash,
  withoutSiteHash,
  writeDrawerHash,
} from "./softwareDeviceList";
import SiteScopeChip from "../shared/SiteScopeChip";
import {
  useSiteFromHash,
  type SiteFromHashOptions,
} from "@/hooks/useSiteFromHash";
import { replaceUrl } from "@/lib/replaceUrl";
import { useHashState } from "@/lib/useHashState";
import { navigateTo } from "@/lib/navigation";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { ActionError, runAction } from "@/lib/runAction";
import {
  competitorList,
  SOFTWARE_POLICY_WOULD_NOT_APPLY,
  wouldNotApplyMessage,
  type SoftwarePolicyCompetitor,
} from "./softwarePolicyCompetitors";
// The site key in `#inventory&site=<id>` (#14521), resolved before any read.
const SITE_FROM_HASH: SiteFromHashOptions = {
  parse: readSiteHash,
  withoutSite: withoutSiteHash,
  keepAcrossOrgSwitch: (hash) => {
    const site = readSiteHash(hash);
    return site ? inventorySiteHash(site) : null;
  },
};
/** A site-filtered read the API refused: shown as a state, never retried without the site. */
type SiteRefusal = "forbidden" | "notFound";
type VersionInfo = {
  version: string;
  count: number;
};
type SoftwareRow = {
  name: string;
  vendor: string | null;
  deviceCount: number;
  versions: VersionInfo[];
  firstSeen: string | null;
  lastSeen: string | null;
  policyStatus: "allowed" | "blocked" | "audit" | "no_policy";
};
type DrawerState = {
  softwareName: string;
  vendor: string | null;
} | null;
type ActionMenu = {
  name: string;
  vendor: string | null;
  x: number;
  y: number;
} | null;
const policyBadge: Record<
  string,
  {
    labelKey: string;
    className: string;
  }
> = {
  allowed: {
    labelKey: "software.softwareInventory.allowed",
    className: "bg-green-100 text-green-700 border-green-300",
  },
  blocked: {
    labelKey: "software.softwareInventory.blocked",
    className: "bg-red-100 text-red-700 border-red-300",
  },
  audit: {
    labelKey: "software.softwareInventory.audit",
    className: "bg-yellow-100 text-yellow-700 border-yellow-300",
  },
  no_policy: {
    labelKey: "software.softwareInventory.noPolicy",
    className: "bg-muted text-muted-foreground border-muted",
  },
};
type SoftwareInventoryProps = {
  onSwitchToPolicies?: (prefill?: {
    name: string;
    vendor?: string;
    mode?: string;
  }) => void;
};
export default function SoftwareInventory({
  onSwitchToPolicies,
}: SoftwareInventoryProps = {}) {
  const { t } = useTranslation("policies");
  const [data, setData] = useState<SoftwareRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [rowsTotal, setTotal] = useState(0);
  const [sortBy, setSortBy] = useState<
    "deviceCount" | "name" | "vendor" | "lastSeen"
  >("deviceCount");
  const [sortOrder, setSortOrder] = useState<"asc" | "desc">("desc");
  const limit = 50;
  // A site in the hash holds every read until it resolves under its own
  // organization; an unreadable site shows the chip's state and no rows.
  const siteFromHash = useSiteFromHash(SITE_FROM_HASH);
  const { canRead, siteId } = siteFromHash;
  // A refused site-filtered read, kept with its site so it shows only for that site.
  const [siteRefusal, setSiteRefusal] = useState<{ site: string; kind: SiteRefusal } | null>(null);
  // The site the shown rows were read for (null: no site). Rows render only
  // when it matches the current filter, so a response read for another site,
  // or for none, never shows under this one.
  const [rowsSite, setRowsSite] = useState<string | null | undefined>(undefined);
  // Only the latest request may write: an older one answering late is dropped.
  const latestRequest = useRef(0);
  // The open drawer lives in the hash (`#inventory&app=<name>&vendor=<vendor>`),
  // so it survives a reload and can be linked.
  const [drawer, setDrawerState] = useHashState<DrawerState>(null, (hash) => {
    const open = readDrawerHash(hash);
    return open ? { softwareName: open.name, vendor: open.vendor } : null;
  });
  const setDrawer = useCallback(
    (next: DrawerState) => {
      setDrawerState(next);
      if (typeof window === "undefined") return;
      if (next) {
        window.location.hash = writeDrawerHash(window.location.hash, {
          name: next.softwareName,
          vendor: next.vendor,
        });
      } else {
        replaceUrl(
          `${window.location.pathname}${window.location.search}${closeDrawerHash(window.location.hash)}`,
        );
      }
    },
    [setDrawerState],
  );
  const [actionMenu, setActionMenu] = useState<ActionMenu>(null);
  // Debounce search
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setOffset(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);
  // Another site, or none, starts at the first page.
  useEffect(() => {
    setOffset(0);
  }, [siteId]);
  const fetchData = useCallback(async () => {
    const request = ++latestRequest.current;
    if (!canRead) {
      // The site has not resolved: read nothing.
      setLoading(false);
      return;
    }
    const site = siteId ?? null;
    setLoading(true);
    setError(null);
    setSiteRefusal(null);
    try {
      const params = new URLSearchParams({
        limit: String(limit),
        offset: String(offset),
        sortBy,
        sortOrder,
      });
      if (debouncedSearch) params.set("search", debouncedSearch);
      if (site) params.set("siteId", site);
      const res = await fetchWithAuth(`/software-inventory?${params}`);
      if (request !== latestRequest.current) return;
      if (site && (res.status === 403 || res.status === 404)) {
        setData([]);
        setTotal(0);
        setRowsSite(site);
        setSiteRefusal({ site, kind: res.status === 403 ? "forbidden" : "notFound" });
        return;
      }
      if (!res.ok)
        throw new Error(
          i18n.t(
            "policies:software.softwareInventory.failedToLoadSoftwareInventory",
          ),
        );
      const json = await res.json();
      if (request !== latestRequest.current) return;
      setData(Array.isArray(json.data) ? json.data : []);
      setTotal(json.pagination?.total ?? 0);
      setRowsSite(site);
    } catch (err) {
      if (request !== latestRequest.current) return;
      setError(err instanceof Error ? err.message : "Failed to load data");
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, [offset, debouncedSearch, sortBy, sortOrder, canRead, siteId]);
  useEffect(() => {
    fetchData();
  }, [fetchData]);
  // Close action menu on outside click
  useEffect(() => {
    if (!actionMenu) return;
    const handler = () => setActionMenu(null);
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [actionMenu]);
  const handleSort = (col: typeof sortBy) => {
    if (sortBy === col) {
      setSortOrder((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(col);
      setSortOrder(col === "name" || col === "vendor" ? "asc" : "desc");
    }
    setOffset(0);
  };
  // Approve / Deny add the title to the org's Default Allowlist / Blocklist.
  // #9635: the API refuses (409 SOFTWARE_POLICY_WOULD_NOT_APPLY) when that
  // list would govern no device because another software policy wins them;
  // runAction toasts the refusal, naming the winner. On success it may report
  // policies the new default now takes precedence over.
  const writeDefaultList = async (
    action: "approve" | "deny",
    name: string,
    vendor: string | null,
  ) => {
    const listName = action === "approve" ? "Default Allowlist" : "Default Blocklist";
    const failed =
      action === "approve"
        ? i18n.t("policies:software.softwareInventory.failedToApprove")
        : i18n.t("policies:software.softwareInventory.failedToDeny");
    try {
      const result = await runAction<{
        overrides?: SoftwarePolicyCompetitor[];
        defaultConfigPolicyLink?: { linked: boolean; error?: string };
      }>({
        request: () =>
          fetchWithAuth(`/software-inventory/${action}`, {
            method: "POST",
            body: JSON.stringify({
              softwareName: name,
              vendor: vendor || undefined,
            }),
          }),
        errorFallback: failed,
        successMessage:
          action === "approve"
            ? `"${name}" added to allowlist`
            : `"${name}" added to blocklist`,
        friendly: (code, _message, body) =>
          code === SOFTWARE_POLICY_WOULD_NOT_APPLY ? wouldNotApplyMessage(body) : undefined,
      });
      if (result?.overrides && result.overrides.length > 0) {
        showToast({
          type: "warning",
          message: i18n.t("policies:software.softwareInventory.nowOverridesPolicies", {
            policy: listName,
            names: competitorList(result.overrides),
          }),
        });
      }
      // The entry is saved; the org's default configuration policy may not be
      // linked to it (the API says why, e.g. it carries Privileged Access settings).
      const link = result?.defaultConfigPolicyLink;
      if (link && link.linked === false) {
        showToast({
          type: "warning",
          message: i18n.t("policies:software.softwareInventory.defaultListNotLinked", {
            policy: listName,
            reason: link.error ?? "",
          }),
        });
      }
      await fetchData();
    } catch (err) {
      if (err instanceof ActionError) return; // runAction already toasted
      showToast({ type: "error", message: err instanceof Error ? err.message : failed });
    }
  };
  const handleApprove = (name: string, vendor: string | null) =>
    writeDefaultList("approve", name, vendor);
  const handleDeny = (name: string, vendor: string | null) =>
    writeDefaultList("deny", name, vendor);
  const handleClear = async (name: string, vendor: string | null) => {
    try {
      const res = await fetchWithAuth("/software-inventory/clear", {
        method: "POST",
        body: JSON.stringify({
          softwareName: name,
          vendor: vendor || undefined,
        }),
      });
      if (!res.ok)
        throw new Error(
          i18n.t("policies:software.softwareInventory.failedToClearStatus"),
        );
      showToast({
        type: "success",
        message: `"${name}" policy status cleared`,
      });
      await fetchData();
    } catch (err) {
      showToast({
        type: "error",
        message: err instanceof Error ? err.message : "Failed to clear status",
      });
    }
  };
  const handleCreatePolicy = (name: string, vendor: string | null) => {
    if (onSwitchToPolicies) {
      onSwitchToPolicies({
        name,
        vendor: vendor || undefined,
        mode: "blocklist",
      });
    } else {
      const params = new URLSearchParams({ prefill: "1", name });
      if (vendor) params.set("vendor", vendor);
      params.set("mode", "blocklist");
      void navigateTo(`/software-policies?${params}`);
    }
  };
  // Rows and their count only for the filter they were read under.
  const rowsCurrent = canRead && rowsSite === (siteId ?? null);
  const rows = rowsCurrent ? data : [];
  const total = rowsCurrent ? rowsTotal : 0;
  const refusal = siteRefusal && siteRefusal.site === siteId ? siteRefusal.kind : null;
  // A failed read with no rows for this filter shows the error alone, not the empty state.
  const showTable = refusal === null && !(error !== null && rows.length === 0);
  const totalPages = Math.ceil(total / limit);
  const currentPage = Math.floor(offset / limit) + 1;
  const SortIcon = ({ col }: { col: typeof sortBy }) => {
    if (sortBy !== col) return null;
    return sortOrder === "asc" ? (
      <span className="ml-1">&#9650;</span>
    ) : (
      <span className="ml-1">&#9660;</span>
    );
  };
  const chip = (
    <SiteScopeChip
      scope={siteFromHash.scope}
      onRemove={siteFromHash.remove}
      onRetry={siteFromHash.retry}
    />
  );
  if (!canRead) return <div className="space-y-6">{chip}</div>;
  return (
    <div className="space-y-6">
      {chip}
      {/* Search */}
      <div className="flex items-center gap-4">
        <div className="relative flex-1 max-w-md">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            placeholder={i18n.t(
              "policies:software.softwareInventory.searchSoftware",
            )}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-10 w-full rounded-md border bg-background pl-10 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <span className="text-sm text-muted-foreground">
          {i18n.t("policies:software.softwareInventory.uniqueSoftwareSummary", {
            total,
          })}
        </span>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </div>
      )}

      {refusal && (
        <div
          data-testid="software-inventory-site-error"
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive-ink"
        >
          {refusal === "forbidden"
            ? i18n.t("common:shared.siteScope.forbidden")
            : i18n.t("common:shared.siteScope.notFound")}
        </div>
      )}

      {/* Table */}
      {showTable && (
      <div className="rounded-lg border bg-card">
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-muted/30 text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th
                  className="cursor-pointer px-4 py-3 hover:text-foreground"
                  onClick={() => handleSort("name")}
                >
                  {i18n.t("common:labels.name")}
                  <SortIcon col="name" />
                </th>
                <th
                  className="cursor-pointer px-4 py-3 hover:text-foreground"
                  onClick={() => handleSort("vendor")}
                >
                  {i18n.t("policies:software.softwareInventory.vendor")}
                  <SortIcon col="vendor" />
                </th>
                <th
                  className="cursor-pointer px-4 py-3 hover:text-foreground"
                  onClick={() => handleSort("deviceCount")}
                >
                  {i18n.t("policies:software.softwareInventory.devices")}
                  <SortIcon col="deviceCount" />
                </th>
                <th className="px-4 py-3">
                  {i18n.t("policies:software.softwareInventory.versions")}
                </th>
                <th className="px-4 py-3">
                  {i18n.t("policies:software.softwareInventory.policyStatus")}
                </th>
                <th className="px-4 py-3 text-right">
                  {i18n.t("common:labels.actions")}
                </th>
              </tr>
            </thead>
            <tbody>
              {loading && rows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-12 text-center">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" />
                    <p className="mt-2 text-sm text-muted-foreground">
                      {i18n.t(
                        "policies:software.softwareInventory.loadingSoftwareInventory",
                      )}
                    </p>
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-12 text-center">
                    <Package className="mx-auto h-8 w-8 text-muted-foreground/50" />
                    <p className="mt-2 text-sm font-medium text-muted-foreground">
                      {i18n.t(
                        "policies:software.softwareInventory.noSoftwareDataCollectedYet",
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {i18n.t(
                        "policies:software.softwareInventory.softwareInventoryIsCollectedAutomaticallyFromEnrolled",
                      )}
                    </p>
                  </td>
                </tr>
              ) : (
                rows.map((row) => {
                  const badge =
                    policyBadge[row.policyStatus] ?? policyBadge.no_policy;
                  return (
                    <tr
                      key={`${row.name}|${row.vendor}`}
                      className="border-t hover:bg-muted/20"
                    >
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          onClick={() =>
                            setDrawer({
                              softwareName: row.name,
                              vendor: row.vendor,
                            })
                          }
                          className="font-medium text-primary hover:underline text-left"
                        >
                          {row.name}
                        </button>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {row.vendor || "-"}
                      </td>
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          onClick={() =>
                            setDrawer({
                              softwareName: row.name,
                              vendor: row.vendor,
                            })
                          }
                          className="inline-flex items-center rounded-full border bg-muted/50 px-2.5 py-0.5 text-xs font-medium hover:bg-muted"
                        >
                          {row.deviceCount}
                        </button>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1">
                          {row.versions.slice(0, 3).map((v) => (
                            <span
                              key={v.version}
                              className="inline-flex items-center rounded-full border bg-muted/30 px-2 py-0.5 text-xs"
                            >
                              {v.version}
                              <span className="ml-1 text-muted-foreground">
                                ({v.count})
                              </span>
                            </span>
                          ))}
                          {row.versions.length > 3 && (
                            <span className="inline-flex items-center text-xs text-muted-foreground">
                              +{row.versions.length - 3}
                              {i18n.t(
                                "policies:software.softwareInventory.more",
                              )}
                            </span>
                          )}
                          {row.versions.length === 0 && (
                            <span className="text-xs text-muted-foreground">
                              -
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${badge.className}`}
                        >
                          {t(/* i18n-dynamic */ badge.labelKey)}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <div className="relative flex justify-end">
                          <button
                            type="button"
                            data-testid={`software-inventory-actions-${row.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setActionMenu(
                                actionMenu?.name === row.name
                                  ? null
                                  : {
                                      name: row.name,
                                      vendor: row.vendor,
                                      x: e.clientX,
                                      y: e.clientY,
                                    },
                              );
                            }}
                            className="inline-flex h-8 items-center gap-1 rounded-md border px-2 text-xs font-medium hover:bg-muted"
                          >
                            {i18n.t("common:labels.actions")}
                            <ChevronDown className="h-3 w-3" />
                          </button>
                          {actionMenu?.name === row.name && (
                            <div
                              className="fixed z-50 w-44 rounded-md border bg-card shadow-lg"
                              style={{
                                left: `${Math.min(actionMenu.x - 160, window.innerWidth - 192)}px`,
                                top: `${actionMenu.y + 8}px`,
                              }}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                data-testid="software-inventory-approve"
                                onClick={() => {
                                  setActionMenu(null);
                                  handleApprove(row.name, row.vendor);
                                }}
                                className="flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-muted"
                              >
                                <ShieldCheck className="h-4 w-4 text-green-600" />
                                {i18n.t(
                                  "policies:software.softwareInventory.approve",
                                )}
                              </button>
                              <button
                                type="button"
                                data-testid="software-inventory-deny"
                                onClick={() => {
                                  setActionMenu(null);
                                  handleDeny(row.name, row.vendor);
                                }}
                                className="flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-muted"
                              >
                                <ShieldX className="h-4 w-4 text-red-600" />
                                {i18n.t(
                                  "policies:software.softwareInventory.deny",
                                )}
                              </button>
                              {(row.policyStatus === "allowed" ||
                                row.policyStatus === "blocked") && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setActionMenu(null);
                                    handleClear(row.name, row.vendor);
                                  }}
                                  className="flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-muted"
                                >
                                  <RotateCcw className="h-4 w-4 text-muted-foreground" />
                                  {i18n.t(
                                    "policies:software.softwareInventory.clearStatus",
                                  )}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  setActionMenu(null);
                                  handleCreatePolicy(row.name, row.vendor);
                                }}
                                className="flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-muted"
                              >
                                <Package className="h-4 w-4" />
                                {i18n.t(
                                  "policies:software.softwareInventory.createPolicy",
                                )}
                              </button>
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {total > limit && (
          <div className="flex items-center justify-between border-t px-4 py-3 text-sm">
            <span className="text-muted-foreground">
              {i18n.t("policies:software.softwareInventory.summary", {
                range: `${offset + 1}-${Math.min(offset + limit, total)}`,
                total,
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
      )}

      {/* Device Drawer */}
      {drawer && (
        <DeviceDrawer
          softwareName={drawer.softwareName}
          vendor={drawer.vendor}
          siteId={siteId}
          onClose={() => setDrawer(null)}
        />
      )}
    </div>
  );
}
