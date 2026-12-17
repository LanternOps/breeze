import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import type { FilterFieldDefinition } from "@breeze/shared";
import { KeyRound } from "lucide-react";
import { formatNumber } from "@/lib/utils";
import type { DeviceRow } from "../../lib/deviceList/types";
import type { DeviceAction } from "../devices/list/deviceActions";
import AccessDenied from "../shared/AccessDenied";
import { showToast } from "../shared/Toast";
import type { ListColumn } from "../shared/list/types";
import PasswordPolicyDetailsDrawer from "./PasswordPolicyDetailsDrawer";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import {
  Blank,
  Pill,
  SecurityDeviceList,
  osQuickFilters,
  quickFilter,
  securityFilterField,
  securityStatusOf,
  useSecuritySummary,
  useListAccessDenied,
} from "./securityDeviceList";

type T = TFunction<"security">;

type CommonFailure = {
  rule: string;
  count: number;
};
type Summary = {
  total: number;
  compliant: number;
  nonCompliant: number;
  compliancePercent: number;
  commonFailures: CommonFailure[];
};

/** Preference key of the list. */
export const PASSWORD_POLICY_LIST_ID = "security.password-policy";
const LIST_TEST_ID = "password-policy-list";
const SUMMARY_PATH = "/security/password-policy?limit=1";

function parseSummary(body: unknown): Summary | null {
  const summary = (body as { summary?: Summary } | null)?.summary;
  if (!summary || typeof summary.total !== "number") return null;
  return { ...summary, commonFailures: Array.isArray(summary.commonFailures) ? summary.commonFailures : [] };
}

export const PASSWORD_POLICY_DEFAULT_COLUMNS: readonly string[] = [
  "hostname",
  "os",
  "passwordPolicyCompliant",
  "localAccounts",
  "adminAccounts",
];

/** Compliance and the account counts, sorted on the server by the projection's keys. */
/** The projection's compliance and account-count fields. */
export function passwordPolicyFilterFields(t: T): FilterFieldDefinition[] {
  return [
    securityFilterField("passwordPolicyCompliant", t("security:securityPasswordPolicyPage.compliance"), "boolean"),
    securityFilterField("localAccounts", t("security:securityPasswordPolicyPage.localAccts"), "count"),
    securityFilterField("adminAccounts", t("security:securityPasswordPolicyPage.adminAccts"), "count"),
  ];
}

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
      const status = securityStatusOf(row);
      if (!status) return <Blank />;
      return (
        <span className="tabular-nums text-muted-foreground" data-testid={`${testPrefix}-${row.id}`}>
          {formatNumber(status[id])}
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
        const status = securityStatusOf(row);
        return status ? String(status.passwordPolicyCompliant) : null;
      },
      cell: (row) => {
        const status = securityStatusOf(row);
        const testId = `password-compliant-${row.id}`;
        if (!status) return <Blank testId={testId} />;
        return status.passwordPolicyCompliant ? (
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
  const { summary, errorKind, error, loading, reload } = useSecuritySummary(
    SUMMARY_PATH,
    parseSummary,
    "PasswordPolicyPage",
  );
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

  // Until the summary loads, and after it fails, a tile shows an em dash,
  // never a fabricated 0 (#2485).
  const stat = (value: number | undefined) => (summary && value !== undefined ? formatNumber(value) : "—");
  return (
    <div className="space-y-6" data-testid="password-policy-page">
      {header(true)}

      <div className="grid gap-4 sm:grid-cols-4">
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
          icon={KeyRound}
          label={t("securityPasswordPolicyPage.compliance")}
          testId="password-stat-compliance"
          value={summary ? `${summary.compliancePercent}%` : "—"}
          variant={summary ? (summary.compliancePercent >= 90 ? "success" : "warning") : "default"}
        />
      </div>

      {summary && summary.commonFailures.length > 0 && (
        <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="password-common-failures">
          <p className="text-sm font-semibold mb-3">{t("securityPasswordPolicyPage.commonFailures")}</p>
          <div className="space-y-2">
            {summary.commonFailures.map((f) => (
              <div key={f.rule} className="flex items-center justify-between text-sm">
                <span>{f.rule}</span>
                <span className="font-medium text-red-600">{f.count} devices</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-testid="password-summary-error"
          className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-center"
        >
          <p className="text-sm text-destructive">{error}</p>
        </div>
      )}

      <SecurityDeviceList
        listId={PASSWORD_POLICY_LIST_ID}
        label={t("securityPasswordPolicyPage.passwordPolicy")}
        columns={columns}
        defaultColumns={PASSWORD_POLICY_DEFAULT_COLUMNS}
        filterFields={filterFields}
        quickFilters={quickFilters}
        pageActions={pageActions}
        refreshKey={listKey}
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
