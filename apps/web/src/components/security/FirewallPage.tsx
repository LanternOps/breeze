import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useMemo, useState } from "react";
import type { TFunction } from "i18next";
import type { FilterFieldDefinition } from "@breeze/shared";
import { CircleDashed, Shield, ShieldOff } from "lucide-react";
import { formatNumber, widthPercentClass } from "@/lib/utils";
import type { DeviceRow } from "../../lib/deviceList/types";
import AccessDenied from "../shared/AccessDenied";
import type { ListColumn } from "../shared/list/types";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import {
  Blank,
  Pill,
  SecurityDeviceList,
  osQuickFilters,
  quickFilter,
  securityFilterField,
  securityReportFilterField,
  securityStatusOf,
  useListAccessDenied,
} from "./securityDeviceList";
import { NOT_REPORTED_CONDITION, percentOf, reportingDevices, useSecurityTiles, type TileConditions } from "./securityTiles";

type T = TFunction<"security">;

/** Preference key of the list. */
export const FIREWALL_LIST_ID = "security.firewall";
const LIST_TEST_ID = "firewall-list";

/**
 * The tiles (#13852), one counts request: the list's total and the conditions
 * of the Enabled, Disabled and Not reported quick filters. A device that
 * reported no firewall reading is in the total only.
 */
export const FIREWALL_TILES = {
  total: null,
  enabled: { field: "securityStatus.firewallEnabled", operator: "equals", value: true },
  disabled: { field: "securityStatus.firewallEnabled", operator: "equals", value: false },
  notReported: NOT_REPORTED_CONDITION,
} satisfies TileConditions<string>;

export const FIREWALL_DEFAULT_COLUMNS: readonly string[] = ["hostname", "os", "firewallEnabled"];

/**
 * Whether the firewall is on, sorted on the server by the projection's key. A
 * reading the device did not give stays blank. The old table's profiles and
 * rule count are not carried by the projection and are not shown.
 */
/** The projection's firewall field. */
export function firewallFilterFields(t: T): FilterFieldDefinition[] {
  return [
    securityFilterField("firewallEnabled", t("security:securityFirewallPage.firewall"), "boolean"),
    securityReportFilterField(t),
  ];
}

export function firewallColumns(t: T): ListColumn<DeviceRow>[] {
  return [
    {
      id: "firewallEnabled",
      label: t("security:securityFirewallPage.firewall"),
      sortKey: "securityStatus.firewallEnabled",
      card: "subtitle",
      testId: "device-col-firewallEnabled",
      exportProjection: { projection: 'securityStatus', field: 'firewallEnabled' },
      exportValue: (row) => {
        const enabled = securityStatusOf(row)?.firewallEnabled;
        return enabled === undefined || enabled === null ? null : String(enabled);
      },
      cell: (row) => {
        const enabled = securityStatusOf(row)?.firewallEnabled;
        const testId = `firewall-enabled-${row.id}`;
        if (enabled === true) return <Pill tone="green" testId={testId}>{t("security:securityFirewallPage.enabled")}</Pill>;
        if (enabled === false) return <Pill tone="red" testId={testId}>{t("security:securityFirewallPage.disabled")}</Pill>;
        return <Blank testId={testId} />;
      },
    },
  ];
}

export default function FirewallPage() {
  const { t } = useTranslation("security");
  const { summary, errorKind, error, loading, reload } = useSecurityTiles(FIREWALL_TILES, "FirewallPage");
  const [listDenied, setListDenied] = useListAccessDenied();
  const [listKey, setListKey] = useState(0);
  const refresh = useCallback(() => {
    reload();
    setListKey((key) => key + 1);
  }, [reload]);

  const columns = useMemo(() => firewallColumns(t), [t]);
  const filterFields = useMemo(() => firewallFilterFields(t), [t]);
  const quickFilters = useMemo(
    () => [
      quickFilter("firewall-enabled", t("securityFirewallPage.enabled"), {
        field: "securityStatus.firewallEnabled",
        operator: "equals",
        value: true,
      }),
      quickFilter("firewall-disabled", t("securityFirewallPage.disabled"), {
        field: "securityStatus.firewallEnabled",
        operator: "equals",
        value: false,
      }),
      ...osQuickFilters({
        windows: t("securityFirewallPage.windows"),
        macos: t("securityFirewallPage.macos"),
        linux: t("securityFirewallPage.linux"),
      }),
    ],
    [t],
  );

  const header = (withRefresh: boolean) => (
    <SecurityPageHeader
      title={t("securityFirewallPage.firewallStatus")}
      subtitle={t("securityFirewallPage.networkProtectionAcrossAllDevices")}
      loading={withRefresh ? loading : undefined}
      onRefresh={withRefresh ? refresh : undefined}
    />
  );

  // A 403 is terminal for this user: stop before the summary tiles, whose zeros
  // would tell someone who may not see the data that 0 devices are covered. (#2472)
  if (errorKind === "denied" || listDenied) {
    return (
      <div className="space-y-6">
        {header(false)}
        <AccessDenied testId="security-firewall-denied" />
      </div>
    );
  }

  // Until the tiles load, and after they fail, a tile shows an em dash,
  // never a fabricated 0 (#2485).
  const stat = (value: number | undefined) => (summary && value !== undefined ? formatNumber(value) : "—");
  // Coverage of the devices that sent a report: "Not reported" stands beside it.
  const coveragePercent = summary ? percentOf(summary.enabled, reportingDevices(summary)) : 0;
  return (
    <div className="space-y-6" data-testid="firewall-page">
      {header(true)}

      <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-5">
        <SecurityStatCard
          icon={Shield}
          label={t("securityFirewallPage.totalDevices")}
          testId="firewall-stat-total"
          value={stat(summary?.total)}
        />
        <SecurityStatCard
          icon={Shield}
          label={t("securityFirewallPage.enabled")}
          testId="firewall-stat-enabled"
          value={stat(summary?.enabled)}
          variant={summary ? "success" : "default"}
        />
        <SecurityStatCard
          icon={ShieldOff}
          label={t("securityFirewallPage.disabled")}
          testId="firewall-stat-disabled"
          value={stat(summary?.disabled)}
          variant={summary ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={CircleDashed}
          label={t("security:securityDeviceList.notReported")}
          testId="firewall-stat-not-reported"
          value={stat(summary?.notReported)}
        />
        <SecurityStatCard
          icon={Shield}
          label={t("securityFirewallPage.coverage")}
          testId="firewall-stat-coverage"
          value={summary ? `${coveragePercent}%` : "—"}
          variant={summary ? (coveragePercent >= 90 ? "success" : "warning") : "default"}
        />
      </div>

      {/* No bar without a summary: an empty (0%-width) bar reads as "0% coverage". */}
      {summary && (
        <div className="h-3 w-full rounded-full bg-muted">
          <div className={`h-3 rounded-full bg-sky-500 ${widthPercentClass(coveragePercent)}`} />
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-testid="firewall-summary-error"
          className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-center"
        >
          <p className="text-sm text-destructive">{error}</p>
        </div>
      )}

      <SecurityDeviceList
        listId={FIREWALL_LIST_ID}
        label={t("securityFirewallPage.firewallStatus")}
        columns={columns}
        defaultColumns={FIREWALL_DEFAULT_COLUMNS}
        filterFields={filterFields}
        quickFilters={quickFilters}
        refreshKey={listKey}
        onDevicesChanged={reload}
        onAccessDenied={setListDenied}
        emptyText={t("securityFirewallPage.noDevicesFound")}
        testId={LIST_TEST_ID}
      />
    </div>
  );
}
