import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Search,
  Shield,
  User,
} from "lucide-react";
import {
  cn,
  formatNumber,
} from "@/lib/utils";
import { FilterSelect } from "../shared/FilterSelect";
import { fetchWithAuth } from "@/stores/auth";
import AccessDenied from "../shared/AccessDenied";
import { EmptyState } from "../shared/EmptyState";
import { NoMatchState, ReadRegion } from "../shared/states";
import { DeviceCell } from "../shared/list/DeviceCell";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import { readListBody } from "./readListBody";
import { NotReported } from "./securityDeviceList";
import { useListPaging } from "./useListPaging";
import { useListRead } from "./useListRead";
import { adminIssueLabel, osLabel } from "./securityLabels";
import { formatDate } from "../../lib/dateTimeFormat";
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
type AuditPage = {
  devices: AdminDevice[];
  /** Null when the answer carried none: the tiles then show a dash. */
  summary: Summary | null;
  pagination: Pagination;
};
const issueBadge: Record<string, string> = {
  default_account: "bg-warning/15 text-warning-ink border-warning/30",
  weak_password: "bg-destructive/15 text-destructive-ink border-destructive/30",
  stale_account: "bg-warning/15 text-warning-ink border-warning/30",
};
export default function AdminAuditPage() {
  const { t } = useTranslation("security");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [issueFilter, setIssueFilter] = useState("");
  const [osFilter, setOsFilter] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(1);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (search === debouncedSearch) return;
      setPage(1);
      setDebouncedSearch(search);
    }, 300);
    return () => clearTimeout(timer);
  }, [search, debouncedSearch]);
  const params = new URLSearchParams({ page: String(page), limit: "50" });
  if (debouncedSearch) params.set("search", debouncedSearch);
  if (issueFilter) params.set("issue", issueFilter);
  if (osFilter) params.set("os", osFilter);
  const answer = useListRead<AuditPage>(`/security/admin-audit?${params}`, async (url, signal) => {
    const json = await readListBody<{ data?: unknown; summary?: Summary; pagination?: Pagination }>(
      await fetchWithAuth(url, { signal }),
    );
    if (!Array.isArray(json.data)) throw new Error("[AdminAuditPage] the answer holds no list");
    return {
      devices: json.data as AdminDevice[],
      summary: json.summary ?? null,
      pagination: json.pagination ?? { page: 1, limit: 50, total: json.data.length, totalPages: 1 },
    };
  }, { keepOnFailure: (data) => data.devices.length > 0 });
  const { read, totalPages } = useListPaging(answer, {
    listKey: JSON.stringify([debouncedSearch, issueFilter, osFilter]),
    page,
    goToPage: setPage,
    rowsOf: (data: AuditPage) => data.devices.length,
    pagesOf: (data: AuditPage) => data.pagination.totalPages,
  });
  const filtered = Boolean(debouncedSearch || issueFilter || osFilter);
  const clearFilters = () => {
    setPage(1);
    setSearch("");
    setDebouncedSearch("");
    setIssueFilter("");
    setOsFilter("");
  };
  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  // A 403 is terminal for this user — a retry hits the same permission gate. Stop
  // before the summary tiles: falling through would paint the zeroed `summary`
  // default and tell someone who may not see the data that 0 admin issues exist.
  // Fabricated zeros are worse than an error. (#2472)
  if (read.error?.kind === "forbidden") {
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
  // Until the answer, and after a failure, a tile shows an em dash, never a
  // fabricated 0. Mirrors AntivirusPage (#2485).
  const summary = read.data?.summary ?? null;
  const stat = (value: number | undefined) => (value === undefined ? "—" : formatNumber(value));
  return (
    <div className="space-y-6">
      <SecurityPageHeader
        title={t("securityAdminAuditPage.adminAccountAudit")}
        subtitle={t(
          "securityAdminAuditPage.privilegedAccountReviewAcrossAllDevices",
        )}
        loading={read.loading}
        onRefresh={read.reload}
      />

      <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
        <SecurityStatCard
          icon={User}
          label={t("securityAdminAuditPage.totalDevices")}
          value={stat(summary?.totalDevices)}
        />
        <SecurityStatCard
          icon={Shield}
          label={t("securityAdminAuditPage.withIssues")}
          value={stat(summary?.devicesWithIssues)}
          variant={summary ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={User}
          label={t("securityAdminAuditPage.totalAdmins")}
          value={stat(summary?.totalAdmins)}
        />
        <SecurityStatCard
          icon={User}
          label={t("securityAdminAuditPage.defaultAccts")}
          value={stat(summary?.defaultAccounts)}
          variant={summary && summary.defaultAccounts > 0 ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={User}
          label={t("securityAdminAuditPage.weakPasswords")}
          value={stat(summary?.weakPasswords)}
          variant={summary && summary.weakPasswords > 0 ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={User}
          label={t("securityAdminAuditPage.staleAccts")}
          value={stat(summary?.staleAccounts)}
          variant={summary && summary.staleAccounts > 0 ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={CircleDashed}
          label={t("securityDeviceList.notReported")}
          testId="admin-audit-stat-not-reported"
          value={stat(summary?.notReported)}
        />
      </div>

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
          onChange={(e) => { setPage(1); setIssueFilter(e.target.value); }}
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
          onChange={(e) => { setPage(1); setOsFilter(e.target.value); }}
          className="h-10"
        >
          <option value="">{t("securityAdminAuditPage.allOS")}</option>
          <option value="windows">{t("securityAdminAuditPage.windows")}</option>
          <option value="macos">{t("securityAdminAuditPage.macos")}</option>
          <option value="linux">{t("securityAdminAuditPage.linux")}</option>
        </FilterSelect>
      </div>

      <ReadRegion
        read={read}
        label={t("securityAdminAuditPage.adminAccountAudit")}
        errorTitle={t("securityAdminAuditPage.loadFailed")}
        layout="rows"
        testId="security-admin-audit"
      >
        {({ devices }) => devices.length === 0 ? (
          filtered ? (
            <NoMatchState object={t('common:stateParts.objects.devices')} onClearFilters={clearFilters} testId="security-admin-audit-no-match" />
          ) : (
            <EmptyState title={t("securityAdminAuditPage.noDevicesFound")} testId="security-admin-audit-none" />
          )
        ) : (
      <div className="space-y-6">
      <div className="overflow-x-auto rounded-lg border bg-card shadow-xs" aria-busy={read.busy || undefined}>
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
            {devices.map((d) => {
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
                        <div className="px-4 py-3 text-sm text-muted-foreground" data-testid={`admin-audit-os-${d.deviceId}`}>
                          {osLabel(d.os, t)}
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
                                  {adminIssueLabel(issue, t)}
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
                                      <span className="text-success-ink">
                                        {t("securityAdminAuditPage.yes")}
                                      </span>
                                    ) : (
                                      <span className="text-muted-foreground">
                                        {t("securityAdminAuditPage.no")}
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-1 text-muted-foreground">
                                    {formatDate(a.lastLogin, { fallback: "" }) || <MissingValue reason="notReported" filterable />}
                                  </td>
                                  <td className="py-1 text-muted-foreground">
                                    {/* No agent sends the age yet, and the server fills in 0: that is not a password set today. */}
                                    {a.passwordAgeDays > 0 ? `${a.passwordAgeDays}d` : <MissingValue reason="notReported" filterable />}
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
                                            {adminIssueLabel(issue, t)}
                                          </span>
                                        ))}
                                      </div>
                                    ) : (
                                      <span className="text-xs text-muted-foreground">
                                        {t("securityAdminAuditPage.none")}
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
              })}
          </tbody>
        </table>
      </div>
      </div>
        )}
      </ReadRegion>

      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t("securityAdminAuditPage.pageOf", {
              page,
              totalPages,
            })}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
              className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {t("securityAdminAuditPage.previous")}
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage(page + 1)}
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
