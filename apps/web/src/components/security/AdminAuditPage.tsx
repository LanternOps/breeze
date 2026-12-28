import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import type { FilterCondition, FilterFieldDefinition } from "@breeze/shared";
import { CircleDashed, CircleHelp, Shield, User } from "lucide-react";
import { formatNumber } from "@/lib/utils";
import type { DeviceRow } from "../../lib/deviceList/types";
import { parseHashGrammar, writeHashKeys } from "../../lib/hashParams";
import { markHistoryEntry } from "../../lib/replaceUrl";
import { useOrgStore } from "../../stores/orgStore";
import AccessDenied from "../shared/AccessDenied";
import type { ListColumn } from "../shared/list/types";
import { EMPTY_LIST_HASH_STATE, writeListHash } from "../shared/list/useListHashState";
import { MissingValue } from "../shared/states";
import AdminAccountsDrawer, { type AccountsChoice } from "./AdminAccountsDrawer";
import AdminAuditDetailsDrawer from "./AdminAuditDetailsDrawer";
import { ADMIN_ISSUES } from "./adminAccounts";
import DeviceNotListedDrawer from "./DeviceNotListedDrawer";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import { securityListHref } from "./securityListHref";
import { useAddressKeys } from "./useAddressKeys";
import { useDeviceDetails } from "./useDeviceDetails";
import {
  NotReported,
  SecurityDeviceList,
  SummaryTiles,
  osQuickFilters,
  quickFilter,
  securityFilterField,
  securityReportFilterField,
  securityStatusOf,
  useListAccessDenied,
  useSecuritySummary,
} from "./securityDeviceList";
import { NOT_REPORTED_CONDITION, useSecurityTiles, type TileConditions } from "./securityTiles";

type T = TFunction<"security">;

const PATH = "/security/admin-audit";
/** Preference key of the list. */
export const ADMIN_AUDIT_LIST_ID = "security.admin-audit";
const LIST_TEST_ID = "admin-audit-list";
/** The audit's summary: it counts accounts, which the device list does not. */
const ACCOUNTS_PATH = "/security/admin-audit?page=1&limit=1";

type AccountCounts = {
  devicesWithIssues: number;
  totalAdmins: number;
  defaultAccounts: number;
  weakPasswords: number;
  staleAccounts: number;
};
const parseAccountCounts = (body: unknown): AccountCounts | null =>
  (body as { summary?: AccountCounts | null } | null)?.summary ?? null;

const COUNTED_CONDITION: FilterCondition = { field: "securityStatus.adminAccounts", operator: "greaterThanOrEquals", value: 0 };

/** The numbers of devices, read over the list's own query. */
export const ADMIN_AUDIT_TILES = {
  total: null,
  counted: COUNTED_CONDITION,
  notReported: NOT_REPORTED_CONDITION,
} satisfies TileConditions<string>;

export const ADMIN_AUDIT_DEFAULT_COLUMNS: readonly string[] = ["hostname", "os", "adminAccounts"];
/** The device with the most administrators first; one without a count is last. */
const DEFAULT_SORT = { key: "securityStatus.adminAccounts", dir: "desc" } as const;

export function adminAuditFilterFields(t: T): FilterFieldDefinition[] {
  return [
    securityFilterField("adminAccounts", t("security:securityAdminAuditPage.administrators"), "count"),
    securityReportFilterField(t),
  ];
}

export function adminAuditColumns(t: T): ListColumn<DeviceRow>[] {
  return [
    {
      id: "adminAccounts",
      label: t("security:securityAdminAuditPage.administrators"),
      sortKey: "securityStatus.adminAccounts",
      card: "field",
      align: "right",
      testId: "device-col-adminAccounts",
      exportProjection: { projection: "securityStatus", field: "adminAccounts" },
      exportValue: (row) => securityStatusOf(row)?.adminAccounts ?? null,
      cell: (row) => {
        const status = securityStatusOf(row);
        const testId = `admin-audit-admins-${row.id}`;
        if (!status?.reported) return <NotReported testId={testId} t={t} />;
        // A report without the administrators: their number is not known, and not 0.
        return (
          <span className="tabular-nums" data-testid={testId}>
            {typeof status.adminAccounts === "number" ? formatNumber(status.adminAccounts) : <MissingValue reason="unknown" />}
          </span>
        );
      },
    },
  ];
}

const ADDRESS_KEYS = ["issue"] as const;
const KNOWN = { issue: ["all", ...ADMIN_ISSUES] };

/** On the history entry that opening the accounts drawer added. */
const OPENED_MARK = "adminAccountsOpened";
/** A filter the list cannot read, so that it holds: it cannot be asked for the devices without issues. */
const HELD_FILTER = "old:no_issues";
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** The address with the filters of the page's former own list written as the shared list's; null when it has none. */
function withoutFormerFilters(hash: string): string | null {
  const { params } = parseHashGrammar(hash, []);
  const os = params.os?.[0];
  const notReported = params.issue?.[0] === "not_reported";
  if (params.filters) return null;
  if (params.issue?.[0] === "no_issues") return writeHashKeys(hash, { os: null, page: null, issue: null, filters: [HELD_FILTER] }, []);
  if (!os && !notReported) return null;
  const conditions: FilterCondition[] = [
    ...(os && ["windows", "macos", "linux"].includes(os) ? [{ field: "osType", operator: "equals", value: os } as const] : []),
    ...(notReported ? [NOT_REPORTED_CONDITION] : []),
  ];
  const kept = writeHashKeys(hash, { os: null, page: null, ...(notReported ? { issue: null } : {}) }, []);
  if (conditions.length === 0) return kept;
  return writeListHash(kept, { ...EMPTY_LIST_HASH_STATE, search: params.q?.join(",") ?? "", filter: { operator: "AND", conditions } });
}

export default function AdminAuditPage() {
  const { t } = useTranslation("security");
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  const tiles = useSecurityTiles(ADMIN_AUDIT_TILES, "AdminAuditPage");
  const accounts = useSecuritySummary(ACCOUNTS_PATH, parseAccountCounts, "AdminAuditPage.accounts");
  const { reload: reloadTiles } = tiles;
  const { reload: reloadAccounts } = accounts;
  const reload = useCallback(() => {
    reloadTiles();
    reloadAccounts();
  }, [reloadTiles, reloadAccounts]);
  const [listDenied, setListDenied] = useListAccessDenied();
  const [listKey, setListKey] = useState(0);
  const refresh = useCallback(() => {
    reload();
    setListKey((key) => key + 1);
  }, [reload]);

  // The accounts drawer is open while the address names an issue, or `all`.
  const [{ issue }, setAddress] = useAddressKeys(ADDRESS_KEYS, KNOWN);
  const steppingBack = useRef(false);
  // Before the list reads the address, and again for a link followed while the page is open.
  useIsomorphicLayoutEffect(() => {
    const adopt = () => {
      steppingBack.current = false;
      const adopted = withoutFormerFilters(window.location.hash);
      if (adopted !== null) window.location.replace(adopted || "#");
    };
    adopt();
    window.addEventListener("hashchange", adopt);
    return () => window.removeEventListener("hashchange", adopt);
  }, []);
  // A step of its own in the history, beside the list's keys: Back closes the drawer.
  const openAccounts = (next: AccountsChoice) => {
    steppingBack.current = false;
    window.location.hash = writeHashKeys(window.location.hash, { issue: [next] }, []);
    markHistoryEntry({ [OPENED_MARK]: true });
  };
  // Closing takes that step back, so the next Back leaves the page; a second close does not step again.
  const closeAccounts = () => {
    if (steppingBack.current) return;
    if ((window.history.state as Record<string, unknown> | null)?.[OPENED_MARK]) {
      steppingBack.current = true;
      window.history.back();
      return;
    }
    setAddress({ issue: "" });
  };

  const details = useDeviceDetails(t("securityAdminAuditPage.administrators"));
  const pageActions = useMemo(() => [details.action], [details.action]);
  const columns = useMemo(() => adminAuditColumns(t), [t]);
  const filterFields = useMemo(() => adminAuditFilterFields(t), [t]);
  const quickFilters = useMemo(
    () => [
      quickFilter("admins-many", t("securityAdminAuditPage.moreThanTwo"), { field: "securityStatus.adminAccounts", operator: "greaterThan", value: 2 }),
      ...osQuickFilters({
        windows: t("securityAdminAuditPage.windows"),
        macos: t("securityAdminAuditPage.macos"),
        linux: t("securityAdminAuditPage.linux"),
      }),
    ],
    [t],
  );
  const loading = tiles.loading || accounts.loading;
  const header = (withRefresh: boolean) => (
    <SecurityPageHeader
      title={t("securityAdminAuditPage.adminAccountAudit")}
      subtitle={t("securityAdminAuditPage.privilegedAccountReviewAcrossAllDevices")}
      loading={withRefresh ? loading : undefined}
      onRefresh={withRefresh ? refresh : undefined}
    />
  );

  // A 403 is terminal for this user: stop before the tiles, whose zeros would
  // tell someone who may not see the data that there are no administrators. (#2472)
  if (tiles.errorKind === "denied" || accounts.errorKind === "denied" || listDenied) {
    return (
      <div className="space-y-6">
        {header(false)}
        <AccessDenied testId="security-admin-audit-denied" />
      </div>
    );
  }

  const { summary } = tiles;
  const counts = accounts.summary;
  // Until the tiles load, and after they fail, a tile shows an em dash, never a fabricated 0 (#2485).
  const stat = (value: number | undefined) => (value === undefined ? "—" : formatNumber(value));
  const listHref = (key: "total" | "notReported") => (summary ? securityListHref(PATH, ADMIN_AUDIT_TILES[key]) : undefined);
  /** A number of accounts; the drawer lists them. */
  const accountsTile = (choice: AccountsChoice, label: string, testId: string, value: string, variant: "default" | "warning" | "danger" = "default") => (
    <button
      type="button"
      onClick={() => openAccounts(choice)}
      className="block h-full rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <SecurityStatCard icon={User} label={label} testId={testId} value={value} variant={variant} interactive />
    </button>
  );
  const alarm = (value: number | undefined, variant: "warning" | "danger") => (value ? variant : "default");
  return (
    <div className="space-y-6" data-testid="admin-audit-page">
      {header(true)}

      <SummaryTiles
        label={t("securityAdminAuditPage.adminAccountAudit")}
        read={{ errorKind: tiles.errorKind === "other" || accounts.errorKind === "other" ? "other" : "none", loading, reload }}
        testId="admin-audit-counts-error"
      >
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <SecurityStatCard icon={User} label={t("securityAdminAuditPage.totalDevices")} testId="admin-audit-stat-total" href={listHref("total")} value={stat(summary?.total)} />
          <SecurityStatCard icon={CircleDashed} label={t("securityDeviceList.notReported")} testId="admin-audit-stat-not-reported" href={listHref("notReported")} value={stat(summary?.notReported)} />
          <SecurityStatCard
            icon={CircleHelp}
            label={t("securityAdminAuditPage.numberUnknown")}
            testId="admin-audit-stat-unknown"
            value={stat(summary ? Math.max(0, summary.total - summary.notReported - summary.counted) : undefined)}
          />
          <SecurityStatCard icon={Shield} label={t("securityAdminAuditPage.withIssues")} testId="admin-audit-stat-issues" value={stat(counts?.devicesWithIssues)} variant={alarm(counts?.devicesWithIssues, "warning")} />
          {accountsTile("all", t("securityAdminAuditPage.totalAdmins"), "admin-audit-stat-admins", stat(counts?.totalAdmins))}
          {accountsTile("default_account", t("securityAdminAuditPage.defaultAccts"), "admin-audit-stat-default", stat(counts?.defaultAccounts), alarm(counts?.defaultAccounts, "warning"))}
          {accountsTile(
            "weak_password",
            t("securityAdminAuditPage.weakPasswords"),
            "admin-audit-stat-old-passwords",
            // No agent sends the age of a password yet, so 0 is not "none is old".
            counts?.weakPasswords === 0 ? t("securityDeviceList.notReported") : stat(counts?.weakPasswords),
            alarm(counts?.weakPasswords, "danger"),
          )}
          {accountsTile("stale_account", t("securityAdminAuditPage.staleAccts"), "admin-audit-stat-stale", stat(counts?.staleAccounts), alarm(counts?.staleAccounts, "warning"))}
        </div>
      </SummaryTiles>

      <SecurityDeviceList
        listId={ADMIN_AUDIT_LIST_ID}
        label={t("securityAdminAuditPage.adminAccountAudit")}
        columns={columns}
        defaultColumns={ADMIN_AUDIT_DEFAULT_COLUMNS}
        defaultSort={DEFAULT_SORT}
        filterFields={filterFields}
        quickFilters={quickFilters}
        pageActions={pageActions}
        refreshKey={listKey}
        onDevicesChanged={reload}
        onAccessDenied={setListDenied}
        onRowsLoaded={details.onRowsLoaded}
        emptyText={t("securityAdminAuditPage.noDevicesFound")}
        testId={LIST_TEST_ID}
      />

      {details.row && <AdminAuditDetailsDrawer key={details.row.id} device={details.row} hasReport={securityStatusOf(details.row)?.reported === true} onClose={details.close} />}
      {details.notListed && details.openId && (
        <DeviceNotListedDrawer deviceId={details.openId} title={t("securityAdminAuditPage.administrators")} onClose={details.close} />
      )}
      {issue && !details.openId && (
        // Another organization's accounts are another list: nothing of the former one stays.
        <AdminAccountsDrawer
          key={currentOrgId ?? "all"}
          issue={issue as AccountsChoice}
          onIssue={(next) => setAddress({ issue: next })}
          onClose={closeAccounts}
        />
      )}
    </div>
  );
}
