import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { fetchWithAuth } from "@/stores/auth";
import { formatNumber } from "@/lib/utils";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { Drawer } from "../shared/Drawer";
import { NotReported } from "../devices/facts/cells";
import { EmptyState } from "../shared/EmptyState";
import { EntityLink } from "../shared/EntityLink";
import { ReadRegion, useRead } from "../shared/states";
import { AdminAccountsTable, type AdminAuditAnswer, type AdminDevice } from "./adminAccounts";
import { readListBody, rowsIn } from "./readListBody";

export interface AdminAuditDetailsDrawerProps {
  device: { id: string; hostname: string; displayName?: string | null; orgId: string };
  /** The device sent a security report; its administrators can still be missing from it. */
  hasReport: boolean;
  onClose(): void;
}

/** The device's administrators. The audit is asked by name, which other devices can hold too: the id decides. Null: the audit leaves the device out. */
async function readAdmins({ id, hostname, orgId }: AdminAuditDetailsDrawerProps["device"], signal: AbortSignal): Promise<{ found: AdminDevice | null }> {
  for (let page = 1; ; page += 1) {
    const params = new URLSearchParams({ page: String(page), limit: "100", search: hostname });
    const body = await readListBody<AdminAuditAnswer>(await fetchWithAuth(`/security/admin-audit?${params}`, { signal, orgIdOverride: orgId }));
    const found = rowsIn(body.data).find((device) => device.deviceId === id);
    if (found) return { found };
    if (page >= (body.pagination?.totalPages ?? 1)) return { found: null };
  }
}

/** One device's administrator accounts, opened from the Admin audit page's row. */
export default function AdminAuditDetailsDrawer({ device, hasReport, onClose }: AdminAuditDetailsDrawerProps) {
  const { t } = useTranslation("security");
  const name = deviceDisplayLabel(device.displayName, device.hostname, device.id);
  const read = useRead(`admin-audit|${device.id}`, (_key, signal) => readAdmins(device, signal), { timeoutMs: 60_000 }); // Page after page.
  return (
    <Drawer open onClose={onClose} width="max-w-3xl" title={<EntityLink kind="device" id={device.id} name={name} />} dataTestId="admin-audit-details">
      <div className="flex-1 overflow-y-auto px-5 py-4">
        <ReadRegion read={read} label={t("securityAdminAuditPage.administrators")} errorTitle={t("securityAdminAuditPage.loadFailed")} layout="rows" size="sm" testId="admin-audit-details">
          {({ found }) => {
            if (!found) return <EmptyState variant="plain" title={t("securityAdminAuditPage.leftOut")} testId="admin-audit-details-left-out" />;
            if (found.reported === false && hasReport) {
              return <EmptyState variant="plain" title={t("securityAdminAuditPage.numberUnknown")} testId="admin-audit-details-unknown" />;
            }
            if (found.reported === false) return <NotReported testId="admin-audit-details-not-reported" />;
            const { adminAccounts, totalAdmins } = found;
            const unnamed = totalAdmins - adminAccounts.length;
            return (
              <div className="space-y-3">
                {adminAccounts.length > 0 && <AdminAccountsTable rows={adminAccounts.map((account, i) => ({ key: `${i}`, account }))} />}
                {unnamed > 0 && (
                  <p className="text-sm text-muted-foreground" data-testid="admin-audit-details-unnamed">
                    {t("securityAdminAuditPage.unnamed", { count: unnamed, countLabel: formatNumber(unnamed) })}
                  </p>
                )}
                {totalAdmins === 0 && <EmptyState variant="plain" title={t("securityAdminAuditPage.noAdministrators")} testId="admin-audit-details-none" />}
              </div>
            );
          }}
        </ReadRegion>
      </div>
    </Drawer>
  );
}
