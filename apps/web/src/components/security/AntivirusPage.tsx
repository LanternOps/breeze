import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { usePageHistory } from "@/lib/usePageHistory";
import { useCallback, useMemo, useState } from "react";
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from "recharts";
import { CircleDashed, ShieldCheck, ShieldOff, ShieldQuestion } from "lucide-react";
import { formatNumber } from "@/lib/utils";
import { claimSamePageHashClick } from "../../lib/samePageHashClick";
import { loadDeviceListCounts } from "../../lib/deviceList/deviceListClient";
import AccessDenied from "../shared/AccessDenied";
import ReadFailed from "../shared/ReadFailed";
import { StateRegion } from "../shared/states";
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
import { ANTIVIRUS_PROVIDERS, ANTIVIRUS_PROVIDER_COLORS } from "./antivirusProviders";
import { securityListHref } from "./securityListHref";
import { SecurityDeviceList, SummaryTiles, useListAccessDenied, useSummaryRead } from "./securityDeviceList";
import { percentOf, reportingDevices, useSecurityListContext, useSecurityTiles } from "./securityTiles";

const LIST_TEST_ID = "antivirus-list";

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
  usePageHistory();
  const { t } = useTranslation("security");
  // The tiles are tolerated separately from the list: when they fail the list
  // still renders, the tiles show an em dash (#2472) and a notice says why. A
  // 403 of either ends the page.
  const tilesRead = useSecurityTiles(ANTIVIRUS_TILES, "AntivirusPage");
  const { summary: tiles, loading, reload: reloadTiles } = tilesRead;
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
  const providersRead = useSummaryRead<ProviderCounts>(
    `antivirus-providers|${context.scope === "org" ? context.orgId : ""}`,
    readProviders,
    "AntivirusPage.providers",
  );
  const { summary: providerCounts, reload: reloadProviders } = providersRead;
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
  if (listDenied || tilesRead.errorKind === "denied") {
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
  // A number that was read leads to its devices in the list below.
  const listHref = (key: keyof typeof ANTIVIRUS_TILES) => (tiles ? securityListHref("/security/antivirus", ANTIVIRUS_TILES[key]) : undefined);
  const coveragePercent = tiles ? percentOf(tiles.protected, reportingDevices(tiles)) : 0;
  const providers = providerCounts
    ? ANTIVIRUS_PROVIDERS.filter((p) => (providerCounts[p.id] ?? 0) > 0).map((p) => ({ ...p, deviceCount: providerCounts[p.id]! }))
    : [];
  const pieData = providers.map((p) => ({ name: providerLabel(t, p), value: p.deviceCount }));

  return (
    <div className="space-y-6" data-testid="antivirus-page">
      {header(true)}

      <SummaryTiles label={t("securityAntivirusPage.antivirusCoverage")} read={tilesRead} testId="antivirus-summary-error">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <SecurityStatCard
          icon={ShieldCheck}
          label={t("securityAntivirusPage.totalDevices")}
          testId="antivirus-stat-total"
          href={listHref("total")}
          value={stat(tiles?.total)}
        />
        <SecurityStatCard
          icon={ShieldCheck}
          label={t("securityAntivirusPage.protected")}
          testId="antivirus-stat-protected"
          href={listHref("protected")}
          value={stat(tiles?.protected)}
          variant={tiles ? "success" : "default"}
        />
        <SecurityStatCard
          icon={ShieldOff}
          label={t("securityAntivirusPage.unprotected")}
          testId="antivirus-stat-unprotected"
          href={listHref("unprotected")}
          value={stat(tiles?.unprotected)}
          variant={tiles ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={ShieldQuestion}
          label={t("securityAntivirusPage.statusUnknown")}
          testId="antivirus-stat-unknown"
          href={listHref("unknown")}
          value={stat(tiles?.unknown)}
        />
        <SecurityStatCard
          icon={CircleDashed}
          label={t("security:securityDeviceList.notReported")}
          testId="antivirus-stat-not-reported"
          href={listHref("notReported")}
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
      </SummaryTiles>

      {/* The provider breakdown sits above the list as a compact block, and the
          list takes the full width: beside a chart column its toolbar was
          squeezed (#14388). */}
      <StateRegion label={t("securityAntivirusPage.providerDistribution")} className="empty:hidden">
      {providersRead.errorKind === "other" && (
        <ReadFailed
          variant="warning"
          message={t("securityAntivirusPage.providersFailed")}
          onRetry={reloadProviders}
          retrying={providersRead.loading}
          testId="antivirus-providers-error"
          retryTestId="antivirus-providers-error-retry"
        />
      )}
      {pieData.length > 0 && (
        <div className="min-w-0 rounded-lg border bg-card p-4 shadow-xs" data-testid="antivirus-provider-breakdown">
          <p className="text-sm font-semibold">{t("securityAntivirusPage.providerDistribution")}</p>
          <div className="mt-3 flex flex-col gap-4 sm:flex-row sm:items-center">
            <div className="h-28 w-28 shrink-0" data-testid="antivirus-provider-chart">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={pieData} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={52}>
                    {providers.map((p) => (
                      <Cell key={p.id} fill={ANTIVIRUS_PROVIDER_COLORS[p.id]} />
                    ))}
                  </Pie>
                  <Tooltip wrapperClassName="chart-tooltip" />
                </PieChart>
              </ResponsiveContainer>
            </div>
            <ul className="grid min-w-0 flex-1 gap-x-6 gap-y-2 sm:grid-cols-2 xl:grid-cols-4">
              {providers.map((p) => (
                <li key={p.id} className="flex min-w-0 items-center justify-between gap-2 text-sm" data-testid={`antivirus-provider-count-${p.id}`}>
                  <span className="flex min-w-0 items-center gap-2">
                    <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 shrink-0" aria-hidden="true">
                      <circle cx="5" cy="5" r="5" fill={ANTIVIRUS_PROVIDER_COLORS[p.id]} />
                    </svg>
                    <a
                      href={securityListHref("/security/antivirus", { field: "securityStatus.provider", operator: "equals", value: p.id })}
                      onClick={(event) => claimSamePageHashClick(event)}
                      className="truncate underline decoration-border underline-offset-4 hover:decoration-current"
                    >
                      {providerLabel(t, p)}
                    </a>
                  </span>
                  <span className="font-medium tabular-nums">{formatNumber(p.deviceCount)}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      </StateRegion>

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
  );
}
