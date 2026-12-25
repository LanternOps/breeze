import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import type { FilterCondition, FilterFieldDefinition } from "@breeze/shared";
import { CircleDashed, CircleHelp, KeyRound } from "lucide-react";
import { formatNumber } from "@/lib/utils";
import type { DeviceRow } from "../../lib/deviceList/types";
import type { DeviceAction } from "../devices/list/deviceActions";
import AccessDenied from "../shared/AccessDenied";
import { ErrorState, StateRegion } from "../shared/states";
import { showToast } from "../shared/Toast";
import type { ListColumn } from "../shared/list/types";
import PasswordPolicyDetailsDrawer from "./PasswordPolicyDetailsDrawer";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import {
  Blank,
  NotReported,
  Pill,
  SecurityDeviceList,
  SummaryTiles,
  osQuickFilters,
  quickFilter,
  securityFilterField,
  securityReportFilterField,
  securityStatusOf,
  useSecuritySummary,
  useListAccessDenied,
} from "./securityDeviceList";
import { NOT_REPORTED_CONDITION, percentOf, useSecurityTiles, type TileConditions } from "./securityTiles";

type T = TFunction<"security">;

type CommonFailure = {
  rule: string;
  count: number;
};
/** Preference key of the list. */
export const PASSWORD_POLICY_LIST_ID = "security.password-policy";
const LIST_TEST_ID = "password-policy-list";
/** The endpoint's summary, read for the common failures panel only. */
const FAILURES_PATH = "/security/password-policy?limit=1";

function parseFailures(body: unknown): CommonFailure[] | null {
  const summary = (body as { summary?: { commonFailures?: unknown } } | null)?.summary;
  if (!summary) return null;
  return Array.isArray(summary.commonFailures) ? (summary.commonFailures as CommonFailure[]) : [];
}

/** "Unknown": a report with no failed check, in which some setting was not read. */
export const PASSWORD_UNKNOWN_CONDITION: FilterCondition = { field: "securityStatus.passwordPolicyCompliant", operator: "isNull", value: "" };

/**
 * The tiles (#13852), one counts request: the list's total and the conditions
 * of the Compliant, Non-compliant, Unknown and Not reported quick filters,
 * which add up to the total.
 */
export const PASSWORD_POLICY_TILES = {
  total: null,
  compliant: { field: "securityStatus.passwordPolicyCompliant", operator: "equals", value: true },
  nonCompliant: { field: "securityStatus.passwordPolicyCompliant", operator: "equals", value: false },
  unknown: PASSWORD_UNKNOWN_CONDITION,
  notReported: NOT_REPORTED_CONDITION,
} satisfies TileConditions<string>;

export const PASSWORD_POLICY_DEFAULT_COLUMNS: readonly string[] = [
  "hostname",
  "os",
  "passwordPolicyCompliant",
  "localAccounts",
  "adminAccounts",
];

/** The projection's compliance and account-count fields; "is empty" is Unknown. */
export function passwordPolicyFilterFields(t: T): FilterFieldDefinition[] {
  return [
    securityFilterField("passwordPolicyCompliant", t("security:securityPasswordPolicyPage.compliance"), "nullableBoolean"),
    securityFilterField("localAccounts", t("security:securityPasswordPolicyPage.localAccts"), "count"),
    securityFilterField("adminAccounts", t("security:securityPasswordPolicyPage.adminAccts"), "count"),
    securityReportFilterField(t),
  ];
}

/** Compliance and the account counts, sorted on the server by the projection's keys. */
export function passwordPolicyColumns(t: T): ListColumn<DeviceRow>[] {
  const count = (id: "localAccounts" | "adminAccounts", label: string, testPrefix: string): ListColumn<DeviceRow> => ({
    id,
    label,
    sortKey: `securityStatus.${id}`,
    card: "field",
    align: "right",
    testId: `device-col-${id}`,
    exportProjection: { projection: 'securityStatus', field: id },
    exportValue: (row) => securityStatusOf(row)?.[id] ?? null,
    cell: (row) => {
      const value = securityStatusOf(row)?.[id];
      // A device with no security report has no count, never 0 (#13852).
      if (typeof value !== "number") return <Blank testId={`${testPrefix}-${row.id}`} />;
      return (
        <span className="tabular-nums text-muted-foreground" data-testid={`${testPrefix}-${row.id}`}>
          {formatNumber(value)}
        </span>
      );
    },
  });
  return [
    {
      id: "passwordPolicyCompliant",
      label: t("security:securityPasswordPolicyPage.status"),
      sortKey: "securityStatus.passwordPolicyCompliant",
      card: "subtitle",
      testId: "device-col-passwordPolicyCompliant",
      exportProjection: { projection: 'securityStatus', field: 'passwordPolicyCompliant' },
      exportValue: (row) => {
        const compliant = securityStatusOf(row)?.passwordPolicyCompliant;
        return typeof compliant === "boolean" ? String(compliant) : null;
      },
      cell: (row) => {
        const status = securityStatusOf(row);
        const compliant = status?.passwordPolicyCompliant;
        const testId = `password-compliant-${row.id}`;
        // Without a measured failure a device is never "Non-compliant": a report
        // with an unread setting is Unknown, no report is Not reported (#13852).
        if (typeof compliant !== "boolean") {
          if (!status) return <Blank testId={testId} />;
          if (!status.reported) return <NotReported testId={testId} t={t} />;
          return <Pill tone="slate" testId={testId}>{t("security:securityPasswordPolicyPage.unknown")}</Pill>;
        }
        return compliant ? (
          <Pill tone="green" testId={testId}>{t("security:securityPasswordPolicyPage.compliant")}</Pill>
        ) : (
          <Pill tone="red" testId={testId}>{t("security:securityPasswordPolicyPage.nonCompliant")}</Pill>
        );
      },
    },
    count("localAccounts", t("security:securityPasswordPolicyPage.localAccts"), "password-local"),
    count("adminAccounts", t("security:securityPasswordPolicyPage.adminAccts"), "password-admin"),
  ];
}

export default function PasswordPolicyPage() {
  const { t } = useTranslation("security");
  const tiles = useSecurityTiles(PASSWORD_POLICY_TILES, "PasswordPolicyPage");
  const { summary, errorKind, loading, reload: reloadTiles } = tiles;
  // The panel is read apart from the tiles, and says its own failure.
  const failures = useSecuritySummary(FAILURES_PATH, parseFailures, "PasswordPolicyPage.failures");
  const reloadFailures = failures.reload;
  const reload = useCallback(() => {
    reloadTiles();
    reloadFailures();
  }, [reloadTiles, reloadFailures]);
  const commonFailures = failures.summary ?? [];
  const [listDenied, setListDenied] = useListAccessDenied();
  const [listKey, setListKey] = useState(0);
  const [details, setDetails] = useState<DeviceRow | null>(null);
  const refresh = useCallback(() => {
    reload();
    setListKey((key) => key + 1);
  }, [reload]);

  // Every row the list has shown, by row id, for the row action.
  const seenRows = useRef(new Map<string, DeviceRow>());
  const onRowsLoaded = useCallback((rows: DeviceRow[]) => {
    for (const row of rows) seenRows.current.set(row.rowId, row);
  }, []);

  const columns = useMemo(() => passwordPolicyColumns(t), [t]);
  const filterFields = useMemo(() => passwordPolicyFilterFields(t), [t]);
  const quickFilters = useMemo(
    () => [
      quickFilter("compliance-compliant", t("securityPasswordPolicyPage.compliant"), {
        field: "securityStatus.passwordPolicyCompliant",
        operator: "equals",
        value: true,
      }),
      quickFilter("compliance-non-compliant", t("securityPasswordPolicyPage.nonCompliant"), {
        field: "securityStatus.passwordPolicyCompliant",
        operator: "equals",
        value: false,
      }),
      {
        ...quickFilter("compliance-unknown", t("securityPasswordPolicyPage.unknown"), PASSWORD_UNKNOWN_CONDITION),
        activeLabel: t("securityPasswordPolicyPage.unknownFilterChip"),
      },
      ...osQuickFilters({
        windows: t("securityPasswordPolicyPage.windows"),
        macos: t("securityPasswordPolicyPage.macos"),
        linux: t("securityPasswordPolicyPage.linux"),
      }),
    ],
    [t],
  );
  const pageActions = useMemo<DeviceAction[]>(
    () => [
      {
        id: "security-details",
        label: t("securityPasswordPolicyPage.details"),
        appliesTo: () => true,
        visibleFor: (row) => row.class === "agent",
        surfaces: ["row"],
        primary: true,
        run: async (targets) => {
          if (targets.mode !== "ids") return;
          const row = seenRows.current.get(targets.ids[0] ?? "");
          if (row) {
            setDetails(row);
            return;
          }
          // Every row the list offers the action on was read by this page.
          console.error("[security] details could not resolve its row", { ticked: targets.ids.length });
          showToast({ type: "error", message: t("common:list.actionFailed") });
        },
      },
    ],
    [t],
  );

  const header = (withRefresh: boolean) => (
    <SecurityPageHeader
      title={t("securityPasswordPolicyPage.passwordPolicy")}
      subtitle={t("securityPasswordPolicyPage.passwordComplianceAcrossAllDevices")}
      loading={withRefresh ? loading : undefined}
      onRefresh={withRefresh ? refresh : undefined}
    />
  );

  // A 403 is terminal for this user: stop before the summary tiles, whose zeros
  // would tell someone who may not see the data that 0 devices are compliant. (#2472)
  if (errorKind === "denied" || listDenied) {
    return (
      <div className="space-y-6">
        {header(false)}
        <AccessDenied testId="security-password-policy-denied" />
      </div>
    );
  }

  // Until the tiles load, and after they fail, a tile shows an em dash,
  // never a fabricated 0 (#2485).
  const stat = (value: number | undefined) => (summary && value !== undefined ? formatNumber(value) : "—");
  // Compliance of the devices that were measured: "Unknown" and "Not reported"
  // stand beside it. With none measured there is no percentage to show.
  const measured = summary ? summary.compliant + summary.nonCompliant : 0;
  const compliancePercent = summary && measured > 0 ? percentOf(summary.compliant, measured) : null;
  return (
    <div className="space-y-6" data-testid="password-policy-page">
      {header(true)}

      <SummaryTiles label={t("securityPasswordPolicyPage.passwordPolicy")} read={tiles} testId="password-summary-error">
      <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6">
        <SecurityStatCard
          icon={KeyRound}
          label={t("securityPasswordPolicyPage.totalDevices")}
          testId="password-stat-total"
          value={stat(summary?.total)}
        />
        <SecurityStatCard
          icon={KeyRound}
          label={t("securityPasswordPolicyPage.compliant")}
          testId="password-stat-compliant"
          value={stat(summary?.compliant)}
          variant={summary ? "success" : "default"}
        />
        <SecurityStatCard
          icon={KeyRound}
          label={t("securityPasswordPolicyPage.nonCompliant")}
          testId="password-stat-noncompliant"
          value={stat(summary?.nonCompliant)}
          variant={summary ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={CircleHelp}
          label={t("securityPasswordPolicyPage.unknown")}
          testId="password-stat-unknown"
          value={stat(summary?.unknown)}
        />
        <SecurityStatCard
          icon={CircleDashed}
          label={t("security:securityDeviceList.notReported")}
          testId="password-stat-not-reported"
          value={stat(summary?.notReported)}
        />
        <SecurityStatCard
          icon={KeyRound}
          label={t("securityPasswordPolicyPage.compliance")}
          testId="password-stat-compliance"
          value={compliancePercent !== null ? `${compliancePercent}%` : "—"}
          variant={compliancePercent !== null ? (compliancePercent >= 90 ? "success" : "warning") : "default"}
        />
      </div>
      </SummaryTiles>

      {/* No failures: no panel. A read that failed is not that. */}
      <StateRegion label={t("securityPasswordPolicyPage.commonFailures")} className="empty:hidden">
      {failures.errorKind === "denied" ? (
        <AccessDenied testId="password-common-failures-denied" message={t("securityPasswordPolicyPage.commonFailuresDenied")} />
      ) : failures.errorKind === "other" ? (
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <p className="text-sm font-semibold mb-3">{t("securityPasswordPolicyPage.commonFailures")}</p>
          <ErrorState
            size="sm"
            title={t("securityPasswordPolicyPage.commonFailuresFailed")}
            onRetry={failures.loading ? () => {} : reloadFailures}
            testId="password-common-failures-error"
          />
        </div>
      ) : commonFailures.length > 0 && (
        <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="password-common-failures">
          <p className="text-sm font-semibold mb-3">{t("securityPasswordPolicyPage.commonFailures")}</p>
          <div className="space-y-2">
            {commonFailures.map((f) => (
              <div key={f.rule} className="flex items-center justify-between text-sm">
                <span>{f.rule}</span>
                <span className="font-medium text-destructive-ink">{f.count} devices</span>
              </div>
            ))}
          </div>
        </div>
      )}
      </StateRegion>

      <SecurityDeviceList
        listId={PASSWORD_POLICY_LIST_ID}
        label={t("securityPasswordPolicyPage.passwordPolicy")}
        columns={columns}
        defaultColumns={PASSWORD_POLICY_DEFAULT_COLUMNS}
        filterFields={filterFields}
        quickFilters={quickFilters}
        pageActions={pageActions}
        refreshKey={listKey}
        onDevicesChanged={reload}
        onAccessDenied={setListDenied}
        onRowsLoaded={onRowsLoaded}
        emptyText={t("securityPasswordPolicyPage.noDevicesFound")}
        testId={LIST_TEST_ID}
      />

      {details && (
        <PasswordPolicyDetailsDrawer
          deviceName={details.displayName || details.hostname}
          checks={securityStatusOf(details)?.passwordPolicyChecks ?? []}
          onClose={() => setDetails(null)}
        />
      )}
    </div>
  );
}
