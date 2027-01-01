// The administrators of a device as `GET /security/admin-audit` gives them, and the table both drawers of the page draw them in.
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useMemo, useRef, type ReactNode } from "react";
import { cn, formatNumber } from "@/lib/utils";
import { formatDate } from "../../lib/dateTimeFormat";
import { MissingValue } from "../shared/states/MissingValue";
import { useShowRowOrganization } from "./RowOrganization";
import { adminIssueLabel } from "./securityLabels";
import { useDeviceOrganizations } from "./useDeviceOrganizations";

export type AdminAccount = {
  username: string;
  isBuiltIn: boolean;
  enabled: boolean;
  lastLogin: string;
  passwordAgeDays: number;
  issues: string[];
};
export type AdminDevice = {
  deviceId: string;
  deviceName: string;
  deviceDisplayName?: string | null;
  /** `false`: the device never sent its administrators. */
  reported?: boolean;
  adminAccounts: AdminAccount[];
  totalAdmins: number;
};
export type AdminAuditAnswer = { data?: AdminDevice[]; pagination?: { total?: number; totalPages?: number } };

/** What an account can have wrong; also what the audit can be asked for. */
export const ADMIN_ISSUES = ["default_account", "weak_password", "stale_account"] as const;
export type AdminIssue = (typeof ADMIN_ISSUES)[number];
/** Asks the audit for the devices with an issue of any kind: those that "With issues" counts. */
export const ANY_ADMIN_ISSUE = "any_issue";

const issueBadge: Record<string, string> = {
  default_account: "bg-warning/15 text-warning-ink border-warning/30",
  weak_password: "bg-destructive/15 text-destructive-ink border-destructive/30",
  stale_account: "bg-warning/15 text-warning-ink border-warning/30",
};

export interface AccountRow {
  key: string;
  /** Null: the device counted the account and did not name it. */
  account: AdminAccount | null;
  /** How many such accounts the row stands for, when that is known. */
  unnamed?: number;
  device?: ReactNode;
  /** The device, for the name of its organization. */
  owner?: { id: string; hostname: string };
}

/** Devices whose organization is asked for at once: an answer holds 100, and a hostname can be that of several devices. */
const OWNERS_AT_ONCE = 50;

/** The rows in groups of at most so many devices; the rows of one device follow each other. */
function rowGroups(rows: AccountRow[]): AccountRow[][] {
  const groups: AccountRow[][] = [[]];
  let devices = new Set<string>();
  for (const row of rows) {
    if (row.owner && !devices.has(row.owner.id) && devices.size === OWNERS_AT_ONCE) {
      groups.push([]);
      devices = new Set();
    }
    if (row.owner) devices.add(row.owner.id);
    groups.at(-1)!.push(row);
  }
  return groups;
}

export function AdminAccountsTable({ rows, showDevice = false }: { rows: AccountRow[]; showDevice?: boolean }) {
  const { t } = useTranslation("security");
  const showOrganization = useShowRowOrganization() && showDevice;
  const groups = useMemo(() => rowGroups(rows), [rows]);
  const th = (label: string) => <th className="py-2 pr-4 font-semibold">{label}</th>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
            {th(t("securityAdminAuditPage.username"))}
            {showDevice && th(t("securityAdminAuditPage.device"))}
            {showOrganization && th(t("common:labels.organization"))}
            {th(t("securityAdminAuditPage.type"))}
            {th(t("securityAdminAuditPage.enabled"))}
            {th(t("securityAdminAuditPage.lastLogin"))}
            {th(t("securityAdminAuditPage.passwordAge"))}
            {th(t("securityAdminAuditPage.issues"))}
          </tr>
        </thead>
        {groups.map((group, i) => <AccountRows key={i} rows={group} showDevice={showDevice} showOrganization={showOrganization} />)}
      </table>
    </div>
  );
}

function AccountRows({ rows, showDevice, showOrganization }: { rows: AccountRow[]; showDevice: boolean; showOrganization: boolean }) {
  const { t } = useTranslation("security");
  const organizationOf = useDeviceOrganizations(showOrganization ? rows.flatMap(({ owner }) => owner ?? []) : []);
  // A group that gets more devices is asked for anew: the names it had stay.
  const known = useRef(new Map<string, string>());
  const organization = (id: string) => {
    const read = organizationOf(id);
    if (read) known.current.set(id, read);
    const name = read ?? known.current.get(id) ?? read;
    // Empty while it is being read.
    return name === undefined ? null : (name ?? <MissingValue reason="unknown" />);
  };
  return (
    <tbody className="divide-y border-b last:border-b-0">
      {rows.map(({ key, account, unnamed, device, owner }) => (
        <tr key={key} data-testid="admin-account">
          <td className="py-2 pr-4 font-medium">
            {account ? account.username : (
              <span className="text-muted-foreground">
                {unnamed
                  ? t("securityAdminAuditPage.unnamed", { count: unnamed, countLabel: formatNumber(unnamed) })
                  : t("securityAdminAuditPage.namesNotSent")}
              </span>
            )}
          </td>
          {showDevice && <td className="py-2 pr-4">{device}</td>}
          {showOrganization && (
            <td className="py-2 pr-4 text-muted-foreground" data-testid="admin-account-organization">
              {owner && organization(owner.id)}
            </td>
          )}
          {account ? (
            <>
              <td className="py-2 pr-4 text-muted-foreground">
                {account.isBuiltIn ? t("securityAdminAuditPage.builtIn") : t("securityAdminAuditPage.custom")}
              </td>
              <td className="py-2 pr-4">
                {account.enabled ? (
                  <span className="text-success-ink">{t("securityAdminAuditPage.yes")}</span>
                ) : (
                  <span className="text-muted-foreground">{t("securityAdminAuditPage.no")}</span>
                )}
              </td>
              <td className="whitespace-nowrap py-2 pr-4 text-muted-foreground">
                {formatDate(account.lastLogin, { fallback: "" }) || <MissingValue reason="notReported" filterable />}
              </td>
              <td className="whitespace-nowrap py-2 pr-4 text-muted-foreground">
                {/* No agent sends the age yet, and the server fills in 0: that is not a password set today. */}
                {account.passwordAgeDays > 0
                  ? t("securityAdminAuditPage.days", { count: account.passwordAgeDays, countLabel: formatNumber(account.passwordAgeDays) })
                  : <MissingValue reason="notReported" filterable />}
              </td>
              <td className="py-2">
                {account.issues.length === 0 ? (
                  <span className="text-muted-foreground">{t("securityAdminAuditPage.none")}</span>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    {account.issues.map((issue) => (
                      <span key={issue} className={cn("inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold", issueBadge[issue])}>
                        {adminIssueLabel(issue, t)}
                      </span>
                    ))}
                  </div>
                )}
              </td>
            </>
          ) : (
            <td colSpan={5} />
          )}
        </tr>
      ))}
    </tbody>
  );
}
