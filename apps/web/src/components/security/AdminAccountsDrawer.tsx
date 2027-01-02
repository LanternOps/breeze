import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useRef } from "react";
import { formatNumber } from "@/lib/utils";
import { fetchWithAuth } from "@/stores/auth";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { Drawer } from "../shared/Drawer";
import { EmptyState } from "../shared/EmptyState";
import { EntityLink } from "../shared/EntityLink";
import { FilterSelect } from "../shared/FilterSelect";
import { SearchBox } from "../shared/filter/SearchBox";
import { ReadRegion } from "../shared/states";
import { ADMIN_ISSUES, ANY_ADMIN_ISSUE, AdminAccountsTable, type AdminAccount, type AccountRow, type AdminAuditAnswer, type AdminDevice, type AdminIssue } from "./adminAccounts";
import { readListBody, rowsIn } from "./readListBody";
import { RowOrganization, useShowRowOrganization } from "./RowOrganization";
import { adminIssueLabel } from "./securityLabels";
import { useListRead } from "./useListRead";

export type AccountsChoice = AdminIssue | typeof ANY_ADMIN_ISSUE | "all";
/** The operating systems the audit can be asked for. */
export const ACCOUNT_SYSTEMS = ["windows", "macos", "linux"] as const;
/** The most devices the server gives at once. */
const DEVICES_AT_ONCE = 100;

const fits = (account: AdminAccount, issue: AccountsChoice) =>
  issue === "all" || (issue === ANY_ADMIN_ISSUE ? account.issues.length > 0 : account.issues.includes(issue));

/** A device, and whose it is under its name: a column of its own would push "Issues" out of the panel. */
function DeviceOfAccount({ device }: { device: AdminDevice }) {
  const severalInView = useShowRowOrganization();
  return (
    <div className="min-w-32 [overflow-wrap:anywhere] [&_a>span]:line-clamp-none [&_a>span]:whitespace-normal [&_a>span]:[word-break:normal]">
      <EntityLink kind="device" id={device.deviceId} name={deviceDisplayLabel(device.deviceDisplayName, device.deviceName, device.deviceId)} />
      {severalInView && device.orgId && (
        <div className="text-xs text-muted-foreground" data-testid="admin-account-organization">
          <RowOrganization orgId={device.orgId} orgName={device.orgName} />
        </div>
      )}
    </div>
  );
}

/** The accounts that the audit's answer was asked for: it gives whole devices, with every account of theirs. */
function accountRows(devices: AdminDevice[], issue: AccountsChoice, search: string): AccountRow[] {
  const term = search.trim().toLowerCase();
  // A device can stand on two pages when the audit changes between their reads: the later answer counts.
  return [...new Map(devices.map((d) => [d.deviceId, d])).values()].flatMap((d) => {
    const device = <DeviceOfAccount device={d} />;
    const deviceMatches = [d.deviceName, d.deviceDisplayName].some((name) => name?.toLowerCase().includes(term));
    const accounts = d.adminAccounts.filter((account) =>
      fits(account, issue) && (deviceMatches || account.username.toLowerCase().includes(term)));
    const rows: AccountRow[] = accounts.map((account, i) => ({ key: `${d.deviceId}-${i}`, account, device }));
    // A device can send how many administrators it has, or that one has an issue, and not which.
    if (issue === "all") {
      const unnamed = d.totalAdmins - d.adminAccounts.length;
      return unnamed > 0 && deviceMatches ? [...rows, { key: d.deviceId, account: null, unnamed, device }] : rows;
    }
    return d.adminAccounts.some((account) => fits(account, issue)) ? rows : [{ key: d.deviceId, account: null, device }];
  });
}

/** The devices read so far for one question. */
type Devices = { question: string; pages: AdminDevice[][]; totalPages: number; total: number | null };
type Accounts = { question: string; rows: AccountRow[]; pages: number; totalPages: number; devicesRead: number; total: number };

export interface AdminAccountsDrawerProps {
  issue: AccountsChoice;
  /** An operating system, or '' for all. */
  system: string;
  search: string;
  /** How many pages of devices to read at least. */
  pages: number;
  onChoose(next: { issue?: AccountsChoice; system?: string; search?: string }): void;
  onPages(pages: number): void;
  onClose(): void;
}

/**
 * Accounts across the devices, by issue, operating system and name: what the device list cannot be asked for.
 * The audit is read by devices, and many of them can have no such account: it is read on until there
 * are rows to show, or no devices are left.
 */
export default function AdminAccountsDrawer({ issue, system, search, pages, onChoose, onPages, onClose }: AdminAccountsDrawerProps) {
  const { t } = useTranslation("security");
  const question = new URLSearchParams({
    ...(search.trim() && { search: search.trim() }),
    ...(issue !== "all" && { issue }),
    ...(system && { os: system }),
  }).toString();
  const known = useRef<Devices | null>(null);
  const answer = useListRead(`${question}|${pages}`, async (_key, signal): Promise<Accounts> => {
    if (known.current?.question !== question) known.current = { question, pages: [], totalPages: 1, total: null };
    const devices = known.current;
    const rowsFrom = (page: number) => accountRows(devices.pages.slice(page - 1).flat(), issue, search);
    while (devices.pages.length < devices.totalPages && (devices.pages.length < pages || rowsFrom(pages).length === 0)) {
      const next = devices.pages.length + 1;
      const url = `/security/admin-audit?page=${next}&limit=${DEVICES_AT_ONCE}${question && `&${question}`}`;
      const body = await readListBody<AdminAuditAnswer>(await fetchWithAuth(url, { signal }));
      signal.throwIfAborted();
      devices.pages.push(rowsIn(body.data));
      devices.totalPages = body.pagination?.totalPages ?? 1;
      devices.total = body.pagination?.total ?? null;
    }
    const read = devices.pages.length;
    const total = devices.total ?? devices.pages.flat().length;
    return { question, rows: rowsFrom(1), pages: read, totalPages: devices.totalPages, total, devicesRead: Math.min(total, read * DEVICES_AT_ONCE) };
    // Up to a hundred pages one after the other when few devices match. Retry goes on where this stopped.
  }, { timeoutMs: 120_000 });
  // The accounts of another question never stand under this one; those of this one stay while more are read.
  const read = answer.data && answer.data.question !== question ? { ...answer, data: null, loading: true, busy: false } : answer;
  return (
    <Drawer open onClose={onClose} width="max-w-4xl" title={t("securityAdminAuditPage.administrators")} dataTestId="admin-accounts">
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          <SearchBox
            value={search}
            onChange={(next) => onChoose({ search: next })}
            scope={t("securityAdminAuditPage.searchDevicesOrUsers")}
            testId="admin-accounts-search"
            framed
            className="sm:w-64"
          />
          <FilterSelect
            label={t("securityAdminAuditPage.issueFilterLabel")}
            value={issue}
            onChange={(e) => onChoose({ issue: e.target.value as AccountsChoice })}
            className="h-10"
            data-testid="admin-accounts-issue"
          >
            <option value="all">{t("securityAdminAuditPage.allAccounts")}</option>
            <option value={ANY_ADMIN_ISSUE}>{t("securityAdminAuditPage.anyIssue")}</option>
            {ADMIN_ISSUES.map((value) => <option key={value} value={value}>{adminIssueLabel(value, t)}</option>)}
          </FilterSelect>
          <FilterSelect
            label={t("securityAdminAuditPage.osFilterLabel")}
            value={system}
            onChange={(e) => onChoose({ system: e.target.value })}
            className="h-10"
            data-testid="admin-accounts-os"
          >
            <option value="">{t("securityAdminAuditPage.allOs")}</option>
            <option value="windows">{t("securityAdminAuditPage.windows")}</option>
            <option value="macos">{t("securityAdminAuditPage.macos")}</option>
            <option value="linux">{t("securityAdminAuditPage.linux")}</option>
          </FilterSelect>
        </div>
        <ReadRegion read={read} label={t("securityAdminAuditPage.administrators")} errorTitle={t("securityAdminAuditPage.loadFailed")} layout="rows" size="sm" testId="admin-accounts">
          {({ rows, pages: pagesRead, totalPages, devicesRead, total }) => (
            <div className="space-y-4" aria-busy={read.busy || undefined}>
              {rows.length === 0
                ? <EmptyState variant="plain" title={t("securityAdminAuditPage.noAccountMatches")} testId="admin-accounts-none" />
                // Long names wrap, and the accounts' issues stay inside the panel.
                : <div className="[&_td:first-child]:min-w-32 [&_td:first-child]:[overflow-wrap:anywhere]"><AdminAccountsTable rows={rows} showDevice /></div>}
              {/* "With issues" counts devices and this lists accounts: here is the number again. */}
              {pagesRead > 1 || totalPages > 1 || (issue === ANY_ADMIN_ISSUE && total > 0) ? (
                <div className="flex items-center justify-between gap-2 text-sm">
                  <p className="text-muted-foreground" data-testid="admin-accounts-read">
                    {t("securityAdminAuditPage.devicesRead", { read: formatNumber(devicesRead), total: formatNumber(total) })}
                  </p>
                  {pagesRead < totalPages && (
                    <button type="button" aria-disabled={read.busy} onClick={() => !read.busy && onPages(pagesRead + 1)} className="rounded-md border px-3 py-1.5 aria-disabled:opacity-50">
                      {t("securityAdminAuditPage.readMore")}
                    </button>
                  )}
                </div>
              ) : null}
            </div>
          )}
        </ReadRegion>
      </div>
    </Drawer>
  );
}
