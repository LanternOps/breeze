import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useMemo, useState } from "react";
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from "recharts";
import { CircleDashed, ShieldAlert, ShieldCheck, ShieldOff, WifiOff } from "lucide-react";
import { cn, formatNumber } from "@/lib/utils";
import { loadDeviceListCounts } from "../../lib/deviceList/deviceListClient";
import AccessDenied from "../shared/AccessDenied";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import {
  ANTIVIRUS_DEFAULT_COLUMNS,
  ANTIVIRUS_DEFAULT_SORT,
  ANTIVIRUS_LIST_ID,
  ANTIVIRUS_TILES,
  antivirusColumns,
  antivirusFilterFields,
  antivirusProviderRequests,
  antivirusQuickFilters,
  providerLabel,
} from "./antivirusDeviceList";
import { ANTIVIRUS_PROVIDERS } from "./antivirusProviders";
import { SecurityDeviceList, useListAccessDenied, useSummaryRead } from "./securityDeviceList";
import { percentOf, reportingDevices, useSecurityListContext, useSecurityTiles } from "./securityTiles";

const LIST_TEST_ID = "antivirus-list";

const PIE_COLORS = ["#22c55e", "#3b82f6", "#f59e0b", "#8b5cf6"];
const PIE_DOT_CLASSES = [
  "bg-green-500",
  "bg-blue-500",
  "bg-amber-500",
  "bg-violet-500",
];

/** Devices per provider id, over the list's devices for the scope. */
type ProviderCounts = Record<string, number>;

/**
 * The Antivirus page (#13852): the tiles count the list's own status (the
 * Status column, its quick filters and its default order), one counts request
 * for the switcher's scope; the provider breakdown counts the list's devices
 * per provider. A device with no security report is in "Not reported" only.
 * Neither read is narrowed by the list's own filters or search.
 */
export default function AntivirusPage() {
  const { t } = useTranslation("security");
  // The tiles are tolerated separately from the list: when they fail the list
  // still renders and the tiles show an em dash (#2472). Only the list's own
  // 403 ends the page.
  const { summary: tiles, loading, reload: reloadTiles } = useSecurityTiles(ANTIVIRUS_TILES, "AntivirusPage");
  const context = useSecurityListContext();
  const providerRequests = useMemo(() => antivirusProviderRequests(context), [context]);
  const readProviders = useCallback(async (signal: AbortSignal) => {
    const counts: ProviderCounts = {};
    // In sequence: one statement at a time.
    for (const { request, providers } of providerRequests) {
      const answer = await loadDeviceListCounts(request, signal);
      for (const [key, id] of Object.entries(providers)) counts[id] = answer[key] ?? 0;
    }
    return counts;
  }, [providerRequests]);
  const { summary: providerCounts, reload: reloadProviders } = useSummaryRead<ProviderCounts>(
    `antivirus-providers|${context.scope === "org" ? context.orgId : ""}`,
    readProviders,
    "AntivirusPage.providers",
  );
  const [listDenied, setListDenied] = useListAccessDenied();
  const [listKey, setListKey] = useState(0);
  // The tiles and provider counts; after a bulk action the list reads again on its own.
  const reloadCounts = useCallback(() => {
    reloadTiles();
    reloadProviders();
  }, [reloadTiles, reloadProviders]);
  const refresh = useCallback(() => {
    reloadCounts();
    setListKey((key) => key + 1);
  }, [reloadCounts]);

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

  // Without the tiles every tile is an em dash, never a 0 (#2472). Coverage is
  // protected of the devices that sent a report: "Not reported" stands beside it.
  const stat = (value: number | undefined) => (tiles && value !== undefined ? formatNumber(value) : "—");
  const coveragePercent = tiles ? percentOf(tiles.protected, reportingDevices(tiles)) : 0;
  const providers = providerCounts
    ? ANTIVIRUS_PROVIDERS.filter((p) => (providerCounts[p.id] ?? 0) > 0).map((p) => ({ ...p, deviceCount: providerCounts[p.id]! }))
    : [];
  const pieData = providers.map((p) => ({ name: providerLabel(t, p), value: p.deviceCount }));

  return (
    <div className="space-y-6" data-testid="antivirus-page">
      {header(true)}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <SecurityStatCard
          icon={ShieldCheck}
          label={t("securityAntivirusPage.totalDevices")}
          testId="antivirus-stat-total"
          value={stat(tiles?.total)}
        />
        <SecurityStatCard
          icon={ShieldCheck}
          label={t("securityAntivirusPage.protected")}
          testId="antivirus-stat-protected"
          value={stat(tiles?.protected)}
          variant={tiles ? "success" : "default"}
        />
        <SecurityStatCard
          icon={WifiOff}
          label={t("securityAntivirusPage.offline")}
          testId="antivirus-stat-offline"
          value={stat(tiles?.offline)}
        />
        <SecurityStatCard
          icon={ShieldAlert}
          label={t("securityAntivirusPage.atRisk")}
          testId="antivirus-stat-at-risk"
          value={stat(tiles?.atRisk)}
          variant={tiles ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={ShieldOff}
          label={t("securityAntivirusPage.unprotected")}
          testId="antivirus-stat-unprotected"
          value={stat(tiles?.unprotected)}
          variant={tiles ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={CircleDashed}
          label={t("security:securityDeviceList.notReported")}
          testId="antivirus-stat-not-reported"
          value={stat(tiles?.notReported)}
        />
        <SecurityStatCard
          icon={ShieldCheck}
          label={t("securityAntivirusPage.coverage")}
          testId="antivirus-stat-coverage"
          value={tiles ? `${coveragePercent}%` : "—"}
          variant={!tiles ? "default" : coveragePercent >= 90 ? "success" : "warning"}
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
                <div key={p.id} className="flex items-center justify-between text-sm" data-testid={`antivirus-provider-count-${p.id}`}>
                  <div className="flex items-center gap-2">
                    <span className={cn("h-2.5 w-2.5 rounded-full", PIE_DOT_CLASSES[i % PIE_DOT_CLASSES.length])} />
                    <span className="truncate">{providerLabel(t, p)}</span>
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
            onDevicesChanged={reloadCounts}
            onAccessDenied={setListDenied}
            emptyText={t("securityAntivirusPage.noDevicesFound")}
            testId={LIST_TEST_ID}
          />
        </div>
      </div>
    </div>
  );
}
