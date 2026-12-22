import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Loader2,
  Search,
  Shield,
  User,
} from "lucide-react";
import {
  cn,
  formatNumber,
  formatSafeDate,
  friendlyFetchError,
} from "@/lib/utils";
import { errorKindOf, throwIfNotOk, type LoadErrorKind } from "@/lib/httpError";
import { FilterSelect } from "../shared/FilterSelect";
import { fetchWithAuth } from "@/stores/auth";
import AccessDenied from "../shared/AccessDenied";
import { DeviceCell } from "../shared/list/DeviceCell";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import { NotReported } from "./securityDeviceList";
import { MissingValue } from "../shared/states/MissingValue";
type AdminAccount = {
  username: string;
  isBuiltIn: boolean;
  enabled: boolean;
  lastLogin: string;
  passwordAgeDays: number;
  issues: string[];
};
type AdminDevice = {
  deviceId: string;
  deviceName: string;
  deviceDisplayName?: string | null;
  os: string;
  /** `false`: the device never sent its administrators. */
  reported?: boolean;
  adminAccounts: AdminAccount[];
  totalAdmins: number;
  hasIssues: boolean;
  issueTypes: string[];
};
type Summary = {
  totalDevices: number;
  devicesWithIssues: number;
  notReported?: number;
  totalAdmins: number;
  defaultAccounts: number;
  weakPasswords: number;
  staleAccounts: number;
};
type Pagination = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
};
const issueBadge: Record<string, string> = {
  default_account: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  weak_password: "bg-red-500/15 text-red-700 border-red-500/30",
  stale_account: "bg-orange-500/15 text-orange-700 border-orange-500/30",
};
export default function AdminAuditPage() {
  const { t } = useTranslation("security");
  const [devices, setDevices] = useState<AdminDevice[]>([]);
  const [summary, setSummary] = useState<Summary>({
    totalDevices: 0,
    devicesWithIssues: 0,
    totalAdmins: 0,
    defaultAccounts: 0,
    weakPasswords: 0,
    staleAccounts: 0,
  });
  const [pagination, setPagination] = useState<Pagination>({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [errorKind, setErrorKind] = useState<LoadErrorKind>("none");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [issueFilter, setIssueFilter] = useState("");
  const [osFilter, setOsFilter] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const abortRef = useRef<AbortController | null>(null);
  const issueLabels: Record<string, string> = {
    default_account: t("securityAdminAuditPage.default"),
    weak_password: t("securityAdminAuditPage.weakPassword"),
    stale_account: t("securityAdminAuditPage.stale"),
  };
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(timer);
  }, [search]);
  const fetchData = useCallback(
    async (page = 1) => {
      setError(undefined);
      setErrorKind("none");
      setLoading(true);
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const params = new URLSearchParams({ page: String(page), limit: "50" });
        if (debouncedSearch) params.set("search", debouncedSearch);
        if (issueFilter) params.set("issue", issueFilter);
        if (osFilter) params.set("os", osFilter);
        const res = await fetchWithAuth(`/security/admin-audit?${params}`, {
          signal: controller.signal,
        });
        // HttpError (not a bare Error) so a 403 survives the throw and the render
        // can tell "you may not see this" from "this broke, try again" (#2472).
        throwIfNotOk(res);
        const json = await res.json();
        if (!Array.isArray(json.data))
          throw new Error(
            t("securityAdminAuditPage.invalidResponseFromServer"),
          );
        setDevices(json.data);
        if (json.pagination) setPagination(json.pagination);
        if (json.summary) setSummary(json.summary);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        console.error("[AdminAuditPage] fetch error:", err);
        const kind = errorKindOf(err);
        setErrorKind(kind);
        // 'denied' renders AccessDenied, which supplies its own copy.
        if (kind === "other") setError(friendlyFetchError(err));
      } finally {
        setLoading(false);
      }
    },
    [debouncedSearch, issueFilter, osFilter],
  );
  useEffect(() => {
    fetchData();
    return () => abortRef.current?.abort();
  }, [fetchData]);
  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  if (loading && devices.length === 0) {
    return (
      <div className="space-y-6">
        <SecurityPageHeader
          title={t("securityAdminAuditPage.adminAccountAudit")}
          subtitle={t(
            "securityAdminAuditPage.privilegedAccountReviewAcrossAllDevices",
          )}
        />
        <div className="flex items-center justify-center py-20">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </div>
    );
  }
  // A 403 is terminal for this user — a retry hits the same permission gate. Stop
  // before the summary tiles: falling through would paint the zeroed `summary`
  // default and tell someone who may not see the data that 0 admin issues exist.
  // Fabricated zeros are worse than an error. (#2472)
  if (errorKind === "denied") {
    return (
      <div className="space-y-6">
        <SecurityPageHeader
          title={t("securityAdminAuditPage.adminAccountAudit")}
          subtitle={t(
            "securityAdminAuditPage.privilegedAccountReviewAcrossAllDevices",
          )}
        />
        <AccessDenied testId="security-admin-audit-denied" />
      </div>
    );
  }
  // On a 500/network failure (errorKind "other") the summary is still the zeroed
  // initial state — show an em dash instead of fabricated zeros. A genuinely
  // empty 200 tenant keeps its real 0s. Mirrors AntivirusPage (#2485).
  const hasData = errorKind !== "other";
  const stat = (value: number) => (hasData ? formatNumber(value) : "—");
  return (
    <div className="space-y-6">
      <SecurityPageHeader
        title={t("securityAdminAuditPage.adminAccountAudit")}
        subtitle={t(
          "securityAdminAuditPage.privilegedAccountReviewAcrossAllDevices",
        )}
        loading={loading}
        onRefresh={() => fetchData(pagination.page)}
      />

      <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-7">
        <SecurityStatCard
          icon={User}
          label={t("securityAdminAuditPage.totalDevices")}
          value={stat(summary.totalDevices)}
        />
        <SecurityStatCard
          icon={Shield}
          label={t("securityAdminAuditPage.withIssues")}
          value={stat(summary.devicesWithIssues)}
          variant={hasData ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={User}
          label={t("securityAdminAuditPage.totalAdmins")}
          value={stat(summary.totalAdmins)}
        />
        <SecurityStatCard
          icon={User}
          label={t("securityAdminAuditPage.defaultAccts")}
          value={stat(summary.defaultAccounts)}
          variant={hasData && summary.defaultAccounts > 0 ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={User}
          label={t("securityAdminAuditPage.weakPasswords")}
          value={stat(summary.weakPasswords)}
          variant={hasData && summary.weakPasswords > 0 ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={User}
          label={t("securityAdminAuditPage.staleAccts")}
          value={stat(summary.staleAccounts)}
          variant={hasData && summary.staleAccounts > 0 ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={CircleDashed}
          label={t("securityDeviceList.notReported")}
          testId="admin-audit-stat-not-reported"
          value={summary.notReported === undefined ? "—" : stat(summary.notReported)}
        />
      </div>

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-center">
          <p className="text-sm text-destructive">{error}</p>
        </div>
      )}

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
        <div className="relative w-full lg:w-64">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            placeholder={t("securityAdminAuditPage.searchDevicesOrUsers")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <FilterSelect
          label={t("securityAdminAuditPage.issueFilterLabel")}
          value={issueFilter}
          onChange={(e) => setIssueFilter(e.target.value)}
          className="h-10"
        >
          <option value="">{t("securityAdminAuditPage.all")}</option>
          <option value="default_account">
            {t("securityAdminAuditPage.defaultAccounts")}
          </option>
          <option value="weak_password">
            {t("securityAdminAuditPage.weakPasswords")}
          </option>
          <option value="stale_account">
            {t("securityAdminAuditPage.staleAccounts")}
          </option>
          <option value="no_issues">
            {t("securityAdminAuditPage.noIssues")}
          </option>
          <option value="not_reported">
            {t("securityDeviceList.notReported")}
          </option>
        </FilterSelect>
        <FilterSelect
          label={t("securityAdminAuditPage.osFilterLabel")}
          value={osFilter}
          onChange={(e) => setOsFilter(e.target.value)}
          className="h-10"
        >
          <option value="">{t("securityAdminAuditPage.allOS")}</option>
          <option value="windows">{t("securityAdminAuditPage.windows")}</option>
          <option value="macos">{t("securityAdminAuditPage.macos")}</option>
          <option value="linux">{t("securityAdminAuditPage.linux")}</option>
        </FilterSelect>
      </div>

      <div className="overflow-x-auto rounded-lg border bg-card shadow-xs">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3 w-8" />
              <th className="px-4 py-3">
                {t("securityAdminAuditPage.device")}
              </th>
              <th className="px-4 py-3">{t("securityAdminAuditPage.os")}</th>
              <th className="px-4 py-3 text-center">
                {t("securityAdminAuditPage.admins")}
              </th>
              <th className="px-4 py-3">
                {t("securityAdminAuditPage.issues")}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {devices.length === 0 ? (
              <tr>
                <td
                  colSpan={5}
                  className="px-4 py-8 text-center text-sm text-muted-foreground"
                >
                  {t("securityAdminAuditPage.noDevicesFound")}
                </td>
              </tr>
            ) : (
              devices.map((d) => {
                const isExpanded = expanded.has(d.deviceId);
                return (
                  <tr key={d.deviceId}>
                    <td colSpan={5} className="p-0">
                      <div
                        className="flex cursor-pointer items-center transition hover:bg-muted/40"
                        onClick={() => toggleExpand(d.deviceId)}
                      >
                        <div className="px-4 py-3 w-8">
                          {isExpanded ? (
                            <ChevronDown className="h-4 w-4 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="h-4 w-4 text-muted-foreground" />
                          )}
                        </div>
                        <div className="flex-1 px-4 py-3 text-sm font-medium">
                          <DeviceCell
                            device={{ id: d.deviceId, name: deviceDisplayLabel(d.deviceDisplayName, d.deviceName, d.deviceId), hostname: d.deviceName }}
                            showOrg={false}
                          />
                        </div>
                        <div className="px-4 py-3 text-sm capitalize text-muted-foreground">
                          {d.os}
                        </div>
                        <div className="px-4 py-3 text-center text-sm" data-testid={`admin-audit-admins-${d.deviceId}`}>
                          {d.reported === false ? <MissingValue reason="notReported" /> : d.totalAdmins}
                        </div>
                        <div className="px-4 py-3" data-testid={`admin-audit-issues-${d.deviceId}`}>
                          {d.reported === false ? (
                            <NotReported t={t} />
                          ) : d.hasIssues ? (
                            <div className="flex flex-wrap gap-1">
                              {d.issueTypes.map((issue) => (
                                <span
                                  key={issue}
                                  className={cn(
                                    "inline-flex rounded-full border px-2 py-0.5 chart-legend-xs font-semibold",
                                    issueBadge[issue] ?? "",
                                  )}
                                >
                                  {issueLabels[issue] ?? issue}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              {t("securityAdminAuditPage.none")}
                            </span>
                          )}
                        </div>
                      </div>
                      {isExpanded && d.reported === false && (
                        <div className="border-t bg-muted/20 px-12 py-3">
                          <NotReported testId={`admin-audit-details-not-reported-${d.deviceId}`} t={t} />
                        </div>
                      )}
                      {isExpanded && d.reported !== false && (
                        <div className="border-t bg-muted/20 px-12 py-3">
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="text-left text-xs font-semibold uppercase text-muted-foreground">
                                <th className="pb-2">
                                  {t("securityAdminAuditPage.username")}
                                </th>
                                <th className="pb-2">
                                  {t("securityAdminAuditPage.type")}
                                </th>
                                <th className="pb-2">
                                  {t("securityAdminAuditPage.enabled")}
                                </th>
                                <th className="pb-2">
                                  {t("securityAdminAuditPage.lastLogin")}
                                </th>
                                <th className="pb-2">
                                  {t("securityAdminAuditPage.passwordAge")}
                                </th>
                                <th className="pb-2">
                                  {t("securityAdminAuditPage.issues")}
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {d.adminAccounts.map((a) => (
                                <tr key={a.username}>
                                  <td className="py-1 font-medium">
                                    {a.username}
                                  </td>
                                  <td className="py-1">
                                    {a.isBuiltIn ? (
                                      <span className="inline-flex rounded border bg-muted/50 px-1.5 py-0.5 chart-legend-xs font-medium">
                                        {t("securityAdminAuditPage.builtIn")}
                                      </span>
                                    ) : (
                                      <span className="text-muted-foreground">
                                        {t("securityAdminAuditPage.custom")}
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-1">
                                    {a.enabled ? (
                                      <span className="text-emerald-600">
                                        {t("securityAdminAuditPage.yes")}
                                      </span>
                                    ) : (
                                      <span className="text-muted-foreground">
                                        {t("securityAdminAuditPage.no")}
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-1 text-muted-foreground">
                                    {formatSafeDate(a.lastLogin)}
                                  </td>
                                  <td className="py-1 text-muted-foreground">
                                    {a.passwordAgeDays}d
                                  </td>
                                  <td className="py-1">
                                    {a.issues.length > 0 ? (
                                      <div className="flex flex-wrap gap-1">
                                        {a.issues.map((issue) => (
                                          <span
                                            key={issue}
                                            className={cn(
                                              "inline-flex rounded-full border px-1.5 py-0.5 chart-legend-xs font-semibold",
                                              issueBadge[issue] ?? "",
                                            )}
                                          >
                                            {issueLabels[issue] ?? issue}
                                          </span>
                                        ))}
                                      </div>
                                    ) : (
                                      <span className="text-xs text-muted-foreground">
                                        -
                                      </span>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {pagination.totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t("securityAdminAuditPage.pageOf", {
              page: pagination.page,
              totalPages: pagination.totalPages,
            })}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={pagination.page <= 1}
              onClick={() => fetchData(pagination.page - 1)}
              className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {t("securityAdminAuditPage.previous")}
            </button>
            <button
              type="button"
              disabled={pagination.page >= pagination.totalPages}
              onClick={() => fetchData(pagination.page + 1)}
              className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {t("securityAdminAuditPage.next")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
