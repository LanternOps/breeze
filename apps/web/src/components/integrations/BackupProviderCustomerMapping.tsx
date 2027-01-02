import { useCallback, useMemo, useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { fetchWithAuth, useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { useOpensRecords } from "@/hooks/useOpensRecords";
import { usePermissions } from "@/lib/permissions";
import { ActionError, handleActionError, runAction } from "@/lib/runAction";
import "@/lib/i18n";
import { useSortedPages } from "../settings/useSortedPages";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { EntityLink } from "../shared/EntityLink";
import { ListPager } from "../shared/list/ListPager";
import { SortableTh } from "../shared/SortableTh";
import { showToast } from "../shared/Toast";
import { SuggestionChip } from "./matching/SuggestionChip";
import { SuggestedMatchReviewModal } from "./matching/SuggestedMatchReviewModal";
import { buildSuggestionReviewLists, type OrgSuggestion } from "./matching/orgSuggestions";

// Mirrors BackupCustomerSuggestion from apps/api/src/services/backupProviders/customerSuggestions.ts.
export type BackupCustomerSuggestion = OrgSuggestion<{ customerId: string; vendorCustomerName: string }>;

export type BackupProviderCustomer = {
  id: string;
  vendorCustomerId: string;
  vendorCustomerName: string;
  vendorLevel: string | null;
  vendorExternalCode: string | null;
  orgId: string | null;
  orgName?: string | null;
  mappingSource: "manual" | "auto_name" | "auto_external_code" | "manual_unmapped" | null;
  /** All devices of the account, mapped or not; the sum over the unmapped ones is only in the answer's summary. */
  deviceCount: number;
  /** `ready` is a real count (including 0); the others mean the count is not current. Optional so an older API reads as ready. */
  countState?: "ready" | "pending_sync" | "last_sync_failed";
  lastSeenAt: string | null;
  /**
   * A name-match suggestion (#12933). Present only for undecided customers and
   * only for callers who may accept it. Accepting sends just the ids; the API
   * re-checks the match before it maps anything.
   */
  suggestion?: BackupCustomerSuggestion | null;
};

/**
 * Sentinel for "deliberately not mapped". `orgId: null` on the wire means two
 * different things to the API — a never-decided customer keeps mapping_source
 * NULL so auto-mapping retries it, while an explicit unmap sets
 * `manual_unmapped`, which auto-mapping must never touch. The empty-string
 * placeholder therefore stays INERT: opening the dropdown and closing it must
 * not silently pin a customer out of auto-mapping forever.
 */
const UNMAPPED = "__unmapped__";

/** Refusals from the accept route that mean "this list is out of date". */
const isStaleRefusal = (status: number, code: string | undefined) =>
  (status === 409 && (code === "NOT_SUGGESTED" || code === "ALREADY_MAPPED")) ||
  (status === 404 && code === "NOT_FOUND");

export default function BackupProviderCustomerMapping({
  connectionId,
  provider = "cove",
  customers,
  onChanged,
}: {
  connectionId: string;
  provider?: string;
  customers: BackupProviderCustomer[];
  onChanged: () => void;
}) {
  const { t } = useTranslation("integrations");
  const organizations = useOrgStore((s) => s.organizations);
  // What both changes ask for: PUT …/mapping and POST …/accept-suggestions.
  const mayManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const canManage = usePermissions().can("organizations", "write") && mayManagePartnerWide;
  const opens = useOpensRecords();
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [reviewOpen, setReviewOpen] = useState(false);
  // A mapped account about to move: the server deletes its stored devices and
  // history with the change, so this is asked first.
  const [remap, setRemap] = useState<{ row: BackupProviderCustomer; value: string } | null>(null);

  const summary = useMemo(() => {
    const unmappedCustomers = customers.filter((c) => !c.orgId);
    return {
      customers: unmappedCustomers.length,
      devices: unmappedCustomers.reduce((sum, c) => sum + (c.deviceCount ?? 0), 0),
    };
  }, [customers]);

  const { items: reviewItems, blocked: reviewBlocked } = useMemo(
    () =>
      buildSuggestionReviewLists(
        customers.filter((c) => !c.orgId),
        (c) => ({ key: c.id, externalName: c.vendorCustomerName, suggestion: c.suggestion }),
      ),
    [customers],
  );

  const handleMap = async (customerId: string, value: string) => {
    if (value === "") return; // inert placeholder
    const orgId = value === UNMAPPED ? null : value;
    setSaving((s) => ({ ...s, [customerId]: true }));
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/backup/providers/customers/${customerId}/mapping`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ orgId }),
          }),
        errorFallback: t("backupProviders.errorMap"),
        successMessage: t("backupProviders.mappedToast"),
      });
      onChanged();
    } catch (err) {
      handleActionError(err, t("backupProviders.errorMap"));
    } finally {
      setSaving((s) => ({ ...s, [customerId]: false }));
    }
  };

  const orgName = (id: string) =>
    organizations.find((o) => o.id === id)?.name ?? customers.find((c) => c.orgId === id)?.orgName ?? id;

  const onSelect = (row: BackupProviderCustomer, value: string) => {
    if (row.orgId && value !== "" && value !== row.orgId) setRemap({ row, value });
    else void handleMap(row.id, value);
  };

  /**
   * Accept one or more suggestions: the row chip sends one, the review modal
   * sends every checked row. The API refuses the whole batch if any row
   * changed since this list was loaded, so a stale list just reloads.
   */
  const acceptSuggestions = useCallback(
    async (customerIds: string[]) => {
      const items = customerIds.flatMap((customerId) => {
        const s = customers.find((c) => c.id === customerId)?.suggestion;
        return s && s.status === "match" ? [{ customerId, orgId: s.orgId }] : [];
      });
      // Unreachable from the UI: the chip unmounts with its suggestion and the
      // modal disables Confirm at zero rows, both recomputed from `customers`.
      if (items.length === 0) return;
      setSaving((prev) => ({ ...prev, ...Object.fromEntries(items.map((i) => [i.customerId, true])) }));
      try {
        await runAction({
          request: () =>
            fetchWithAuth(`/backup/providers/connections/${connectionId}/customers/accept-suggestions`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ items }),
            }),
          errorFallback: t("backupProviders.errorMap"),
          successMessage: t("backupProviders.mappedToast"),
          // A stale list gets its own warning below; avoid a second toast.
          suppressErrorToast: (status, code) => isStaleRefusal(status, code),
        });
        setReviewOpen(false);
        onChanged();
      } catch (err) {
        if (err instanceof ActionError && isStaleRefusal(err.status, err.code)) {
          showToast({ type: "warning", message: t("externalMatch.staleReview") });
          onChanged();
          return;
        }
        handleActionError(err, t("backupProviders.errorMap"));
      } finally {
        setSaving((prev) => {
          const next = { ...prev };
          for (const i of items) delete next[i.customerId];
          return next;
        });
      }
    },
    [customers, connectionId, onChanged, t],
  );

  /** An unmapped ambiguous row's dropdown offers only its candidates. */
  const optionsFor = (row: BackupProviderCustomer) => {
    const s = row.suggestion;
    if (row.orgId || !s || s.status !== "ambiguous") return organizations;
    const allowed = new Set(s.candidates.map((c) => c.orgId));
    return organizations.filter((o) => allowed.has(o.id));
  };

  const renderSuggestion = (row: BackupProviderCustomer) => {
    const s = row.suggestion;
    if (!canManage || !s || row.orgId) return null;
    const testId = `backup-mapping-suggestion-${row.id}`;
    const detail = t("externalMatch.matchedOn", { key: s.matchKey });
    let chip;
    if (s.status === "match") {
      chip = (
        <SuggestionChip
          testId={testId}
          label={t("externalMatch.suggested", { target: s.orgName })}
          detail={detail}
          disabled={saving[row.id]}
          onAccept={() => void acceptSuggestions([row.id])}
        />
      );
    } else if (s.status === "ambiguous") {
      chip = (
        <SuggestionChip
          testId={testId}
          label={t("externalMatch.possibleMatches", { count: s.candidates.length })}
          detail={detail}
        />
      );
    } else {
      chip = (
        <SuggestionChip
          testId={testId}
          label={t("externalMatch.alsoMatches", { names: s.contestedWith.map((w) => w.vendorCustomerName).join(", ") })}
          detail={detail}
        />
      );
    }
    return <div className="mb-1">{chip}</div>;
  };

  const list = useSortedPages({
    rows: customers,
    testId: `backup-customers-${connectionId}`,
    // Every connection has a list of its own, so the address holds none of them.
    inAddress: false,
    valueOf: {
      customer: (row) => row.vendorCustomerName,
      level: (row) => row.vendorLevel,
      // A count that is not current has no number on screen either.
      count: (row) => (row.countState && row.countState !== "ready" ? null : row.deviceCount),
      org: (row) => (row.orgId ? orgName(row.orgId) : null),
      // Mapped, kept without an organization on purpose, not decided.
      status: (row) => (row.orgId ? 0 : row.mappingSource === "manual_unmapped" ? 1 : 2),
    },
  });

  return (
    <div data-testid={`backup-mapping-${connectionId}`} className="mt-6 rounded-lg border bg-card p-5 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold text-foreground">{t("backupProviders.mappingTitle")}</h4>
        {canManage && reviewItems.length > 0 && (
          <button
            type="button"
            data-testid="backup-mapping-review-suggestions"
            onClick={() => setReviewOpen(true)}
            className="h-8 rounded-md border px-3 text-xs font-medium hover:bg-muted"
          >
            {t("externalMatch.reviewButton", { count: reviewItems.length })}
          </button>
        )}
      </div>
      <p className="mt-1 text-sm text-muted-foreground">{t(/* i18n-dynamic */ provider === "dropsuite" ? "backupProviders.workloadMappingHelp" : "backupProviders.mappingHelp")}</p>
      <p data-testid="backup-mapping-summary" className="mt-2 text-xs text-muted-foreground">
        {t(/* i18n-dynamic */ provider === "dropsuite" ? "backupProviders.unmappedWorkloadsSummary" : "backupProviders.unmappedSummary", { customers: summary.customers, devices: summary.devices })}
      </p>

      <SuggestedMatchReviewModal
        open={canManage && reviewOpen}
        items={reviewItems}
        blocked={reviewBlocked}
        onConfirm={acceptSuggestions}
        onClose={() => setReviewOpen(false)}
        testIdPrefix="backup-mapping"
      />

      {remap && (
        <ConfirmDialog
          open
          onClose={() => setRemap(null)}
          onConfirm={() => {
            setRemap(null);
            void handleMap(remap.row.id, remap.value);
          }}
          title={t("backupProviders.remapConfirm.title", { customer: remap.row.vendorCustomerName })}
          message={
            remap.value === UNMAPPED
              ? t("backupProviders.remapConfirm.unmapMessage", {
                  customer: remap.row.vendorCustomerName,
                  from: orgName(remap.row.orgId ?? ""),
                  devices: remap.row.deviceCount,
                })
              : t("backupProviders.remapConfirm.message", {
                  customer: remap.row.vendorCustomerName,
                  from: orgName(remap.row.orgId ?? ""),
                  to: orgName(remap.value),
                  devices: remap.row.deviceCount,
                })
          }
          confirmLabel={t("backupProviders.remapConfirm.confirm")}
          confirmTestId="backup-remap-confirm"
        />
      )}

      {customers.length === 0 ? (
        <p data-testid="backup-mapping-empty" className="mt-4 rounded-md border border-dashed p-4 text-sm text-muted-foreground">
          {t("backupProviders.mappingEmpty")}
        </p>
      ) : (
        <>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <SortableTh {...list.column("customer", t("backupProviders.vendorCustomer"))} className="px-0 pb-2 pr-4 pt-0" />
                <SortableTh {...list.column("level", t("backupProviders.level"))} className="px-0 pb-2 pr-4 pt-0" />
                <SortableTh {...list.column("count", t(/* i18n-dynamic */ provider === "dropsuite" ? "backupProviders.workloads" : "backupProviders.devices"))} testId="backup-mapping-count-heading" className="px-0 pb-2 pr-4 pt-0" />
                <SortableTh {...list.column("org", t("common:labels.organization"))} className="px-0 pb-2 pr-4 pt-0" />
                <SortableTh {...list.column("status", t("common:labels.status"))} className="px-0 pb-2 pt-0" />
              </tr>
            </thead>
            <tbody>
              {list.pageRows.map((row) => (
                <tr key={row.id} data-testid={`backup-mapping-row-${row.id}`} className="border-b last:border-0">
                  <td className="py-3 pr-4">
                    <div className="font-medium">{row.vendorCustomerName}</div>
                    <div className="text-xs text-muted-foreground">{row.vendorCustomerId}</div>
                  </td>
                  <td className="py-3 pr-4 text-muted-foreground">{row.vendorLevel ?? "--"}</td>
                  <td data-testid={`backup-mapping-devices-${row.id}`} className="py-3 pr-4 text-muted-foreground">
                    {row.countState === "last_sync_failed"
                      ? t("backupProviders.countSyncFailed")
                      : row.countState === "pending_sync"
                        ? t("backupProviders.countWaitingSync")
                        : row.deviceCount}
                  </td>
                  <td className="py-3 pr-4">
                    {renderSuggestion(row)}
                    <div className="flex items-center gap-2">
                      {canManage ? <select
                        data-testid={`backup-mapping-select-${row.id}`}
                        aria-label={`${t("common:labels.organization")}: ${row.vendorCustomerName}`}
                        value={row.orgId ?? (row.mappingSource === "manual_unmapped" ? UNMAPPED : "")}
                        onChange={(e) => onSelect(row, e.target.value)}
                        disabled={saving[row.id]}
                        className="h-9 w-full max-w-xs rounded-md border bg-background px-2 text-sm disabled:opacity-50"
                      >
                        <option value="">{t("backupProviders.selectOrganization")}</option>
                        <option value={UNMAPPED}>{t("backupProviders.keepUnmapped")}</option>
                        {row.orgId && !organizations.some((o) => o.id === row.orgId) && (
                          <option value={row.orgId}>{orgName(row.orgId)}</option>
                        )}
                        {optionsFor(row).map((org) => (
                          <option key={org.id} value={org.id}>
                            {org.name}
                          </option>
                        ))}
                      </select> : row.orgId
                        ? <EntityLink kind="org" id={opens.org ? row.orgId : ""} name={row.orgName ?? orgName(row.orgId)} />
                        : <span className="text-muted-foreground">--</span>}
                      {(row.mappingSource === "auto_name" || row.mappingSource === "auto_external_code") && (
                        <span
                          data-testid={`backup-mapping-auto-${row.id}`}
                          title={t("backupProviders.autoTitle", { source: row.mappingSource })}
                          className="shrink-0 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-xs text-primary-ink"
                        >
                          {t("backupProviders.auto")}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="py-3">
                    {saving[row.id] ? (
                      <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                    ) : row.orgId ? (
                      <CheckCircle2 className="h-4 w-4 text-success" />
                    ) : (
                      <span data-testid={`backup-mapping-status-${row.id}`} className="text-xs text-muted-foreground">
                        {row.mappingSource === "manual_unmapped"
                          ? t("backupProviders.keepUnmapped")
                          : t("backupProviders.notDecidedYet")}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.pager && <ListPager {...list.pager} />}
        </>
      )}
    </div>
  );
}
