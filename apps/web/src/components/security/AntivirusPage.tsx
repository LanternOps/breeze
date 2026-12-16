import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useMemo, useState } from "react";
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from "recharts";
import { ShieldCheck, ShieldOff } from "lucide-react";
import { cn, formatNumber } from "@/lib/utils";
import AccessDenied from "../shared/AccessDenied";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import {
  ANTIVIRUS_DEFAULT_COLUMNS,
  ANTIVIRUS_DEFAULT_SORT,
  ANTIVIRUS_LIST_ID,
  antivirusColumns,
  antivirusFilterFields,
  antivirusQuickFilters,
  providerLabel,
} from "./antivirusDeviceList";
import { SecurityDeviceList, useListAccessDenied, useSecuritySummary } from "./securityDeviceList";

// Only the slices of `/security/dashboard` this page reads. Its
// protectedDevices / atRiskDevices / totalDevices are fleet posture-risk
// counts, not antivirus coverage — do not use them here (#10378).
type DashboardStats = {
  // Real-time protection per device with a security status row; null readings
  // land in `unknown` (#8252). Same buckets as the /security overview card.
  antivirus?: {
    protected: number;
    unprotected: number;
    unknown: number;
  };
  providers?: Array<{
    providerId: string;
    providerName: string;
    deviceCount: number;
    coverage: number;
  }>;
};

const LIST_TEST_ID = "antivirus-list";
const DASHBOARD_PATH = "/security/dashboard";

function parseDashboard(body: unknown): DashboardStats | null {
  const data = (body as { data?: DashboardStats | null } | null)?.data;
  return data && typeof data === "object" ? data : null;
}

const PIE_COLORS = ["#22c55e", "#3b82f6", "#f59e0b", "#8b5cf6"];
const PIE_DOT_CLASSES = [
  "bg-green-500",
  "bg-blue-500",
  "bg-amber-500",
  "bg-violet-500",
];

export default function AntivirusPage() {
  const { t } = useTranslation("security");
  // The dashboard is tolerated separately from the list: when it fails the
  // list still renders and the tiles show an em dash (#2472). Only the list's
  // own 403 ends the page.
  const { summary: dashboard, loading, reload } = useSecuritySummary(DASHBOARD_PATH, parseDashboard, "AntivirusPage");
  const [listDenied, setListDenied] = useListAccessDenied();
  const [listKey, setListKey] = useState(0);
  const refresh = useCallback(() => {
    reload();
    setListKey((key) => key + 1);
  }, [reload]);

  const columns = useMemo(() => antivirusColumns(t), [t]);
  const filterFields = useMemo(() => antivirusFilterFields(t), [t]);
  const quickFilters = useMemo(() => antivirusQuickFilters(t), [t]);

  const header = (withRefresh: boolean) => (
    <SecurityPageHeader
      title={t("securityAntivirusPage.antivirusCoverage")}
      subtitle={t("securityAntivirusPage.endpointProtectionStatusAcrossAllDevices")}
      loading={withRefresh ? loading : undefined}
      onRefresh={withRefresh ? refresh : undefined}
    />
  );

  // A 403 is terminal for this user: stop before the summary tiles, whose zeros
  // would tell someone who may not see the data that 0 devices are protected. (#2472)
  if (listDenied) {
    return (
      <div className="space-y-6">
        {header(false)}
        <AccessDenied testId="security-antivirus-denied" />
      </div>
    );
  }

  // The tiles count real-time protection from the `antivirus` block (#10378) —
  // the same buckets as the /security overview card and the Real-time column.
  // Total includes unknown readings; coverage counts only confirmed
  // protection. Without the block every tile is an em dash, never a 0 (#2472).
  const antivirus = dashboard?.antivirus;
  const hasDashboard = antivirus != null;
  const prot = antivirus?.protected ?? 0;
  const unprot = antivirus?.unprotected ?? 0;
  const total = prot + unprot + (antivirus?.unknown ?? 0);
  const coveragePercent = total ? Math.round((prot / total) * 100) : 0;
  const stat = (value: number) => (hasDashboard ? formatNumber(value) : "—");
  const providers = dashboard?.providers ?? [];
  const pieData = providers
    .filter((p) => p.deviceCount > 0)
    .map((p) => ({ name: providerLabel(t, { id: p.providerId, name: p.providerName }), value: p.deviceCount }));

  return (
    <div className="space-y-6" data-testid="antivirus-page">
      {header(true)}

      <div className="grid gap-4 sm:grid-cols-4">
        <SecurityStatCard
          icon={ShieldCheck}
          label={t("securityAntivirusPage.totalDevices")}
          testId="antivirus-stat-total"
          value={stat(total)}
        />
        <SecurityStatCard
          icon={ShieldCheck}
          label={t("securityAntivirusPage.protected")}
          testId="antivirus-stat-protected"
          value={stat(prot)}
          variant={hasDashboard ? "success" : "default"}
        />
        <SecurityStatCard
          icon={ShieldOff}
          label={t("securityAntivirusPage.unprotected")}
          testId="antivirus-stat-unprotected"
          value={stat(unprot)}
          variant={hasDashboard ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={ShieldCheck}
          label={t("securityAntivirusPage.coverage")}
          testId="antivirus-stat-coverage"
          value={hasDashboard ? `${coveragePercent}%` : "—"}
          variant={!hasDashboard ? "default" : coveragePercent >= 90 ? "success" : "warning"}
        />
      </div>

      <div className="grid gap-6 lg:grid-cols-12">
        {pieData.length > 0 && (
          <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs lg:col-span-4">
            <p className="text-sm font-semibold">{t("securityAntivirusPage.providerDistribution")}</p>
            <div className="mt-4 h-56">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={pieData} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={80} label>
                    {pieData.map((_, i) => (
                      <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip wrapperClassName="chart-tooltip" />
                </PieChart>
              </ResponsiveContainer>
            </div>
            <div className="mt-4 space-y-2">
              {providers.map((p, i) => (
                <div key={p.providerId} className="flex items-center justify-between text-sm">
                  <div className="flex items-center gap-2">
                    <span className={cn("h-2.5 w-2.5 rounded-full", PIE_DOT_CLASSES[i % PIE_DOT_CLASSES.length])} />
                    <span className="truncate">{providerLabel(t, { id: p.providerId, name: p.providerName })}</span>
                  </div>
                  <span className="font-medium">{p.deviceCount}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className={cn("min-w-0", pieData.length > 0 ? "lg:col-span-8" : "lg:col-span-12")}>
          <SecurityDeviceList
            listId={ANTIVIRUS_LIST_ID}
            label={t("securityAntivirusPage.antivirusCoverage")}
            columns={columns}
            defaultColumns={ANTIVIRUS_DEFAULT_COLUMNS}
            defaultSort={ANTIVIRUS_DEFAULT_SORT}
            filterFields={filterFields}
            quickFilters={quickFilters}
            refreshKey={listKey}
            onAccessDenied={setListDenied}
            emptyText={t("securityAntivirusPage.noDevicesFound")}
            testId={LIST_TEST_ID}
          />
        </div>
      </div>
    </div>
  );
}
