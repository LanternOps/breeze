import { useMemo, useRef, useState } from "react";
import { fetchWithAuth } from "../../stores/auth";
import { runAction } from "../../lib/runAction";
import { usePermissions } from "@/lib/permissions";
import { useOpensRecords } from "@/hooks/useOpensRecords";
import { CHIP_TONE } from "../shared/chipTones";
import { showToast } from "../shared/Toast";
import { EntityLink } from "../shared/EntityLink";
import ReadFailed from "../shared/ReadFailed";
import { FilterBar } from "../shared/filter/FilterBar";
import { ObjectList } from "../shared/list/ObjectList";
import type { ListColumn, ListQueryState, ObjectAction } from "../shared/list/types";
import type { SettledRows } from "../shared/list/useListSelection";
import { LoadErrorState, LoadingState, NoMatchState, StateRegion, loadErrorFromThrown, type LoadError } from "../shared/states";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import {
  ACCOUNTING_PROVIDER_NAMES,
  accountingPath,
  type AccountingProviderId,
} from "../../lib/accountingProviders";

interface AnnotatedCustomer {
  id: string;
  displayName: string;
  email?: string;
  companyName?: string;
  alreadyImported: boolean;
  organizationId: string | null;
  /** false = archived in the provider (still importable, badged). */
  active?: boolean;
  /** Known to the provider only as a supplier (Xero); hidden unless "show all". */
  supplierOnly?: boolean;
}

interface ImportSummary {
  imported: unknown[];
  skipped: unknown[];
  errors: Array<{ customerId: string; displayName?: string; error: string }>;
}

interface Props {
  provider: AccountingProviderId;
  onUnauthorized?: () => void;
}

const matches = (customer: AnnotatedCustomer, { search }: ListQueryState) => {
  const needle = search.trim().toLowerCase();
  return needle === "" || [customer.displayName, customer.companyName, customer.email].some((text) => text?.toLowerCase().includes(needle));
};
const COLUMNS = ["name", "email", "status"];
/** The address called the order `sort=-name` before. */
const LEGACY_SORT = { name: "name", email: "email", status: "status" };

/**
 * The customers of an accounting system, to be brought in as organizations.
 * The provider sends all of them, so search, order and pages are made here. What
 * is ticked stays ticked over a search.
 */
export default function AccountingCustomerImport({ provider, onUnauthorized }: Props) {
  const { t } = useTranslation("integrations");
  const providerName = ACCOUNTING_PROVIDER_NAMES[provider];
  const [customers, setCustomers] = useState<AnnotatedCustomer[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [importing, setImporting] = useState(false);
  const [failures, setFailures] = useState<ImportSummary["errors"]>([]);
  const [showAll, setShowAll] = useState(false);
  // No longer to be imported, so no longer ticked.
  const [settled, setSettled] = useState<SettledRows<unknown> | null>(null);
  const { can } = usePermissions();
  // What POST /accounting/:provider/customers/import asks for besides what the list itself needs.
  const canImport = can("organizations", "write") && can("sites", "write");
  const opens = useOpensRecords();

  const supplierOnlyCount = (customers ?? []).filter((c) => c.supplierOnly).length;
  const visible = useMemo(() => (customers ?? []).filter((c) => showAll || !c.supplierOnly), [customers, showAll]);

  // Reads may overlap (a refresh while an import runs, and the read after it): only the newest counts.
  const seq = useRef(0);
  async function load() {
    const mine = ++seq.current;
    const superseded = () => mine !== seq.current;
    setLoading(true);
    setFailures([]);
    let failed: LoadError | null = null;
    try {
      const data = await runAction<{ data: AnnotatedCustomer[] }>({
        request: () => fetchWithAuth(accountingPath(provider, "/customers")),
        errorFallback: t(
          "accountingCustomerImport.failedToLoadProviderCustomers", { provider: providerName },
        ),
        // The list says it, with the way to read again.
        suppressErrorToast: () => true,
        onUnauthorized,
      });
      if (!superseded()) {
        setCustomers(data.data);
        setSettled({ rowIds: data.data.filter((c) => c.alreadyImported).map((c) => c.id) });
      }
    } catch (err) {
      // The customers read before stay, and so does what is ticked.
      failed = loadErrorFromThrown(err);
    }
    if (superseded()) return;
    setLoadError(failed);
    setLoading(false);
  }

  async function importSelected(ticked: ReadonlySet<string>) {
    const customerIds = visible.filter((c) => ticked.has(c.id) && !c.alreadyImported).map((c) => c.id);
    if (customerIds.length === 0) return;
    setImporting(true);
    try {
      // The endpoint always returns HTTP 200 with a summary (partial success is
      // a feature), so runAction can't tell a total failure from a win — we own
      // the outcome toast here. No `successMessage`: it only emits green.
      const res = await runAction<{ data: ImportSummary }>({
        request: () =>
          fetchWithAuth(accountingPath(provider, "/customers/import"), {
            method: "POST",
            body: JSON.stringify({ customerIds }),
          }),
        errorFallback: t("accountingCustomerImport.failedToImportCustomers", { provider: providerName }),
        onUnauthorized,
      });
      const s = res.data;
      const parts = [t("accountingCustomerImport.importResultImported", { count: s.imported.length })];
      if (s.skipped.length) parts.push(t("accountingCustomerImport.importResultSkipped", { count: s.skipped.length }));
      if (s.errors.length) parts.push(t("accountingCustomerImport.importResultFailed", { count: s.errors.length }));
      const message = parts.join(", ");
      if (s.imported.length === 0 && s.errors.length > 0) {
        showToast({ type: "error", message: t("accountingCustomerImport.importFailedResult", { result: message }) });
      } else if (s.errors.length > 0) {
        showToast({ type: "warning", message: `${message}.` });
      } else {
        showToast({ type: "success", message: `${message}.` });
      }
      setSettled({ rowIds: customerIds });
      await load(); // refresh so imported rows flip to "already imported" (clears failures)
      setFailures(s.errors); // re-set after the refresh so they stay visible
    } catch {
      // runAction already toasted the request-level failure (non-200 / thrown).
    } finally {
      setImporting(false);
    }
  }

  const columns: ListColumn<AnnotatedCustomer>[] = [
    {
      id: "name", label: t("common:labels.name"), sortKey: "name", locked: true, card: "title", exportValue: (c) => c.displayName,
      cell: (c) => (
        <span className="break-words">
          {c.organizationId
            ? <EntityLink kind="org" id={opens.org ? c.organizationId : ""} name={c.displayName} className="[&>span]:whitespace-normal [&>span]:break-words" />
            : c.displayName}
          {c.active === false && (
            <span
              data-testid={`${provider}-import-archived-${c.id}`}
              className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground"
            >
              {t("accountingCustomerImport.archived")}
            </span>
          )}
        </span>
      ),
    },
    {
      id: "email", label: t("accountingCustomerImport.email", { provider: providerName }), sortKey: "email", exportValue: (c) => c.email ?? null,
      cell: (c) => <span className="text-muted-foreground [overflow-wrap:anywhere]">{c.email ?? "—"}</span>,
    },
    {
      id: "status", label: t("common:labels.status"), sortKey: "status",
      // What can still be imported first.
      exportValue: (c) => (c.alreadyImported ? 1 : 0),
      cell: (c) => c.alreadyImported && (
        <span
          data-testid={`${provider}-import-badge-${c.id}`}
          className={`rounded-full border px-2 py-0.5 text-xs ${CHIP_TONE.success}`}
        >
          {t("accountingCustomerImport.alreadyImported", { provider: providerName })}
        </span>
      ),
    },
  ];
  const importAction: ObjectAction<AnnotatedCustomer, unknown> = {
    id: "import",
    label: t("accountingCustomerImport.import"),
    surfaces: ["bulk"],
    matching: false,
    appliesTo: () => true,
    ...(importing ? { blockedReason: t("accountingCustomerImport.importing", { provider: providerName }) } : {}),
    run: async (targets) => {
      if (targets.mode === "ids") await importSelected(new Set(targets.ids));
    },
  };

  return (
    <div
      data-testid={`${provider}-import-panel`}
      className="mt-6 border-t pt-6"
    >
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-foreground">
          {t("accountingCustomerImport.importCustomers", { provider: providerName })}
        </h3>
        <button
          type="button"
          data-testid={`${provider}-import-load`}
          onClick={load}
          disabled={loading}
          className="rounded-md bg-muted px-3 py-1.5 text-sm font-medium text-foreground hover:bg-accent disabled:opacity-50"
        >
          {loading
            ? t("accountingCustomerImport.loading", { provider: providerName })
            : customers
              ? t("common:actions.refresh")
              : t("accountingCustomerImport.loadCustomers", { provider: providerName })}
        </button>
      </div>

      <StateRegion label={t("accountingCustomerImport.importCustomers")}>
      {loading && !customers && (
        <LoadingState layout="rows" columns={3} rows={5} testId={`${provider}-import-loading`} />
      )}
      {loadError && !loading && !customers && (
        <LoadErrorState
          error={loadError}
          onRetry={() => void load()}
          title={t("accountingCustomerImport.failedToLoadProviderCustomers", { provider: providerName })}
          testId={`${provider}-import-error`}
        />
      )}
      {loadError && customers && (
        <div className="mt-4">
          <ReadFailed
            variant="warning"
            message={[t("common:stateParts.error.refreshFailed"), loadError.message].filter(Boolean).join(" ")}
            retrying={loading}
            onRetry={load}
            testId={`${provider}-import-refresh-failed`}
          />
        </div>
      )}

      {customers && customers.length === 0 && (
        <p
          className="mt-4 text-sm text-muted-foreground"
          data-testid={`${provider}-import-empty`}
        >
          {t("accountingCustomerImport.noCustomersFoundInProvider", { provider: providerName })}
        </p>
      )}

      {customers && customers.length > 0 && (
        <>
          {supplierOnlyCount > 0 && (
            <label className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                data-testid={`${provider}-import-show-all`}
                checked={showAll}
                onChange={(e) => setShowAll(e.target.checked)}
              />
              {t("accountingCustomerImport.showAllContacts", { count: supplierOnlyCount })}
            </label>
          )}

          <div className="mt-4">
            <ObjectList<AnnotatedCustomer>
              listId="integrations.accounting-customers"
              label={t("accountingCustomerImport.importCustomers", { provider: providerName })}
              object={t("accountingCustomerImport.object")}
              columns={columns}
              defaultColumns={COLUMNS}
              legacySortKeys={LEGACY_SORT}
              source={{ kind: "static", whole: true, rows: visible, matches }}
              // Other customers: nothing stays ticked, from page 1.
              sourceKey={showAll ? "all" : "customers"}
              getRowId={(c) => c.id}
              getRowLabel={(c) => c.displayName}
              rowSelection={canImport}
              isSelectable={(c) => (c.alreadyImported ? { reason: t("accountingCustomerImport.alreadyImported", { provider: providerName }) } : true)}
              selectAllRows={{ label: t("accountingCustomerImport.selectAll", { provider: providerName }) }}
              keepSelectionOverSearch
              settledRows={settled}
              actions={canImport ? [importAction] : []}
              toolbar={(list) => (
                <FilterBar
                  state={list}
                  fields={[]}
                  advanced={false}
                  search={{ scope: t("accountingCustomerImport.searchPlaceholder"), wait: false }}
                  testId={`${provider}-customers`}
                />
              )}
              // Every one of them is a supplier only.
              states={{ empty: <NoMatchState object={t("accountingCustomerImport.object")} testId={`${provider}-import-no-match`} /> }}
              testId={`${provider}-import`}
            />
          </div>

          {failures.length > 0 && (
            <div
              className={`mt-4 rounded-md border p-3 ${CHIP_TONE.danger}`}
              data-testid={`${provider}-import-failures`}
            >
              <p className="text-sm font-medium">
                {t("accountingCustomerImport.customerFailedCount", { provider: providerName,
                  count: failures.length,
                })}
              </p>
              <ul className="mt-2 space-y-1 text-xs">
                {failures.map((f) => (
                  <li
                    key={f.customerId}
                    data-testid={`${provider}-import-failure-${f.customerId}`}
                  >
                    <span className="font-medium">
                      {f.displayName ?? f.customerId}
                    </span>
                    : {f.error}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      </StateRegion>
    </div>
  );
}
