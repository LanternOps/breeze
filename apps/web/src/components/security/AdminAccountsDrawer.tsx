import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useState } from "react";
import { fetchWithAuth } from "@/stores/auth";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { Drawer } from "../shared/Drawer";
import { EmptyState } from "../shared/EmptyState";
import { EntityLink } from "../shared/EntityLink";
import { FilterSelect } from "../shared/FilterSelect";
import { SearchBox } from "../shared/filter/SearchBox";
import { ReadRegion } from "../shared/states";
import { ADMIN_ISSUES, AdminAccountsTable, type AccountRow, type AdminAuditAnswer, type AdminDevice, type AdminIssue } from "./adminAccounts";
import { readListBody, rowsIn } from "./readListBody";
import { adminIssueLabel } from "./securityLabels";
import { useListPaging } from "./useListPaging";
import { useListRead } from "./useListRead";

export type AccountsChoice = AdminIssue | "all";

/** The accounts that the audit's answer was asked for: it gives whole devices, with every account of theirs. */
function accountRows(devices: AdminDevice[], issue: AccountsChoice, search: string): AccountRow[] {
  const term = search.trim().toLowerCase();
  return devices.flatMap((d) => {
    const device = <EntityLink kind="device" id={d.deviceId} name={deviceDisplayLabel(d.deviceDisplayName, d.deviceName, d.deviceId)} />;
    const deviceMatches = [d.deviceName, d.deviceDisplayName].some((name) => name?.toLowerCase().includes(term));
    const accounts = d.adminAccounts.filter((account) =>
      (issue === "all" || account.issues.includes(issue)) && (deviceMatches || account.username.toLowerCase().includes(term)));
    const rows: AccountRow[] = accounts.map((account, i) => ({ key: `${d.deviceId}-${i}`, account, device }));
    // A device can send how many administrators it has, or that one has an issue, and not which.
    if (issue === "all") {
      const unnamed = d.totalAdmins - d.adminAccounts.length;
      return unnamed > 0 && deviceMatches ? [...rows, { key: d.deviceId, account: null, unnamed, device }] : rows;
    }
    return d.adminAccounts.some((account) => account.issues.includes(issue)) ? rows : [{ key: d.deviceId, account: null, device }];
  });
}

type AccountsPage = { rows: AccountRow[]; totalPages: number };

export interface AdminAccountsDrawerProps {
  issue: AccountsChoice;
  onIssue(issue: AccountsChoice): void;
  onClose(): void;
}

/** Accounts across the devices, by issue and by name: what the device list cannot be asked for. */
export default function AdminAccountsDrawer({ issue, onIssue, onClose }: AdminAccountsDrawerProps) {
  const { t } = useTranslation("security");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ page: String(page), limit: "50" });
  if (search.trim()) params.set("search", search.trim());
  if (issue !== "all") params.set("issue", issue);
  const answer = useListRead(`/security/admin-audit?${params}`, async (url, signal): Promise<AccountsPage> => {
    const body = await readListBody<AdminAuditAnswer>(await fetchWithAuth(url, { signal }));
    // Drawn with the choice they were read for: the rows of the one before stay until the answer.
    return { rows: accountRows(rowsIn(body.data), issue, search), totalPages: body.pagination?.totalPages ?? 1 };
  });
  const { read, totalPages } = useListPaging(answer, {
    listKey: JSON.stringify([search, issue]),
    page,
    goToPage: setPage,
    rowsOf: (data: AccountsPage) => data.rows.length,
    pagesOf: (data: AccountsPage) => data.totalPages,
  });
  return (
    <Drawer open onClose={onClose} width="max-w-4xl" title={t("securityAdminAuditPage.administrators")} dataTestId="admin-accounts">
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="flex h-10 w-full rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring sm:w-64">
            <SearchBox
              value={search}
              onChange={(next) => { setSearch(next); setPage(1); }}
              scope={t("securityAdminAuditPage.searchDevicesOrUsers")}
              testId="admin-accounts-search"
            />
          </div>
          <FilterSelect
            label={t("securityAdminAuditPage.issueFilterLabel")}
            value={issue}
            onChange={(e) => { onIssue(e.target.value as AccountsChoice); setPage(1); }}
            className="h-10"
            data-testid="admin-accounts-issue"
          >
            <option value="all">{t("securityAdminAuditPage.allAccounts")}</option>
            {ADMIN_ISSUES.map((value) => <option key={value} value={value}>{adminIssueLabel(value, t)}</option>)}
          </FilterSelect>
        </div>
        <ReadRegion read={read} label={t("securityAdminAuditPage.administrators")} errorTitle={t("securityAdminAuditPage.loadFailed")} layout="rows" size="sm" testId="admin-accounts">
          {({ rows }) => (
            <div aria-busy={read.busy || undefined}>
              {rows.length === 0
                ? <EmptyState variant="plain" title={t("securityAdminAuditPage.noAccountMatches")} testId="admin-accounts-none" />
                : <AdminAccountsTable rows={rows} showDevice />}
            </div>
          )}
        </ReadRegion>
        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-2 text-sm">
            <p className="text-muted-foreground">{t("securityAdminAuditPage.pageOf", { page, totalPages })}</p>
            <div className="flex gap-2">
              <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)} className="rounded-md border px-3 py-1.5 disabled:opacity-50">
                {t("securityAdminAuditPage.previous")}
              </button>
              <button type="button" disabled={page >= totalPages} onClick={() => setPage(page + 1)} className="rounded-md border px-3 py-1.5 disabled:opacity-50">
                {t("securityAdminAuditPage.next")}
              </button>
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
