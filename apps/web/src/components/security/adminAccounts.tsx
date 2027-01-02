// The administrators of a device as `GET /security/admin-audit` gives them, and the table both drawers of the page draw them in.
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import type { ReactNode } from "react";
import { cn, formatNumber } from "@/lib/utils";
import { formatDate } from "../../lib/dateTimeFormat";
import { MissingValue } from "../shared/states/MissingValue";
import { RowOrganization, useShowRowOrganization } from "./RowOrganization";
import { adminIssueLabel } from "./securityLabels";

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
  /** Whose device it is; an older server does not say. */
  orgId?: string;
  orgName?: string | null;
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
  /** Whose device it is; absent when the server did not say. */
  organization?: { id: string; name?: string | null };
}

export function AdminAccountsTable({ rows, showDevice = false }: { rows: AccountRow[]; showDevice?: boolean }) {
  const { t } = useTranslation("security");
  const severalInView = useShowRowOrganization();
  const showOrganization = severalInView && showDevice && rows.some((row) => row.organization);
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
        <tbody className="divide-y">
          {rows.map(({ key, account, unnamed, device, organization }) => (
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
                  <RowOrganization orgId={organization?.id} orgName={organization?.name} />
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
      </table>
    </div>
  );
}
