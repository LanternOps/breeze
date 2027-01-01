import { useRef, useState } from "react";
import { fetchWithAuth } from "../../stores/auth";
import { runAction } from "../../lib/runAction";
import { usePermissions } from "@/lib/permissions";
import { useOpensRecords } from "@/hooks/useOpensRecords";
import { useHashParam } from "@/lib/useHashParam";
import { useSortedPages } from "../settings/useSortedPages";
import { showToast } from "../shared/Toast";
import { EntityLink } from "../shared/EntityLink";
import ReadFailed from "../shared/ReadFailed";
import { SearchBox } from "../shared/filter/SearchBox";
import { ListPager } from "../shared/list/ListPager";
import { SortableTh } from "../shared/SortableTh";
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

const holds = (customer: AnnotatedCustomer, needle: string) =>
  [customer.displayName, customer.companyName, customer.email].some((text) => text?.toLowerCase().includes(needle));

/**
 * The customers of an accounting system, to be brought in as organizations.
 * The provider sends all of them, so search, order and pages are made here. It
 * keeps its own table: what is ticked stays ticked over a search, which the
 * shared list does not do.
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
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set());
  const { can } = usePermissions();
  // What POST /accounting/:provider/customers/import asks for besides what the list itself needs.
  const canImport = can("organizations", "write") && can("sites", "write");
  const opens = useOpensRecords();

  const all = customers ?? [];
  const supplierOnlyCount = all.filter((c) => c.supplierOnly).length;
  const visible = showAll ? all : all.filter((c) => !c.supplierOnly);
  const importable = visible.filter((c) => !c.alreadyImported);
  // What is counted and sent: a customer that is gone or imported by now is neither.
  const selected = new Set(importable.filter((c) => ticked.has(c.id)).map((c) => c.id));
  const [search, setSearch] = useHashParam("q");
  const needle = search.trim().toLowerCase();
  const found = needle ? visible.filter((c) => holds(c, needle)) : visible;
  const list = useSortedPages({
    rows: found,
    testId: `${provider}-customers`,
    valueOf: {
      name: (c) => c.displayName,
      email: (c) => c.email,
      // What can still be imported first.
      status: (c) => (c.alreadyImported ? 1 : 0),
    },
  });
  const searchFor = (next: string) => {
    setSearch(next);
    list.resetPage();
  };
  const onPage = new Set(list.pageRows.map((c) => c.id));
  const selectedElsewhere = [...selected].filter((id) => !onPage.has(id)).length;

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
      if (!superseded()) setCustomers(data.data);
    } catch (err) {
      // The customers read before stay, and so does what is ticked.
      failed = loadErrorFromThrown(err);
    }
    if (superseded()) return;
    setLoadError(failed);
    setLoading(false);
  }

  async function importSelected() {
    const customerIds = [...selected];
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
      setTicked((prev) => new Set([...prev].filter((id) => !customerIds.includes(id))));
      await load(); // refresh so imported rows flip to "already imported" (clears failures)
      setFailures(s.errors); // re-set after the refresh so they stay visible
    } catch {
      // runAction already toasted the request-level failure (non-200 / thrown).
    } finally {
      setImporting(false);
    }
  }

  // "Select all" is about the customers that were found, over all pages; the other ticks stay.
  const foundImportable = found.filter((c) => !c.alreadyImported);
  const allSelected = foundImportable.length > 0 && foundImportable.every((c) => selected.has(c.id));
  const toggleSelectAll = () => setTicked((prev) => {
    const next = new Set(prev);
    for (const { id } of foundImportable) {
      if (allSelected) next.delete(id);
      else next.add(id);
    }
    return next;
  });
  const toggle = (id: string) => setTicked((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <div
      data-testid={`${provider}-import-panel`}
      className="mt-6 border-t border-gray-200 pt-6"
    >
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-gray-900">
          {t("accountingCustomerImport.importCustomers", { provider: providerName })}
        </h3>
        <button
          type="button"
          data-testid={`${provider}-import-load`}
          onClick={load}
          disabled={loading}
          className="rounded-md bg-gray-100 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-200 disabled:opacity-50"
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
          className="mt-4 text-sm text-gray-500"
          data-testid={`${provider}-import-empty`}
        >
          {t("accountingCustomerImport.noCustomersFoundInProvider", { provider: providerName })}
        </p>
      )}

      {customers && customers.length > 0 && (
        <>
          {supplierOnlyCount > 0 && (
            <label className="mt-3 flex items-center gap-2 text-xs text-gray-600">
              <input
                type="checkbox"
                data-testid={`${provider}-import-show-all`}
                checked={showAll}
                onChange={(e) => {
                  setShowAll(e.target.checked);
                  setTicked(new Set());
                  list.resetPage();
                }}
              />
              {t("accountingCustomerImport.showAllContacts", { count: supplierOnlyCount })}
            </label>
          )}

          <SearchBox
            framed
            className="mt-4 sm:w-80"
            value={search}
            onChange={searchFor}
            scope={t("accountingCustomerImport.searchPlaceholder")}
            wait={false}
            testId={`${provider}-customers-search`}
          />

          {found.length === 0 && (
            <NoMatchState
              object={t("accountingCustomerImport.object")}
              onClearFilters={needle ? () => searchFor("") : undefined}
              testId={`${provider}-import-no-match`}
            />
          )}
          {found.length > 0 && <div className="mt-4 overflow-x-auto">
          <table
            className="w-full text-sm"
            data-testid={`${provider}-import-table`}
          >
            <thead>
              <tr className="text-left text-gray-500">
                {canImport && <th className="w-8">
                  <input
                    type="checkbox"
                    data-testid={`${provider}-import-select-all`}
                    aria-label={t("accountingCustomerImport.selectAll", { provider: providerName })}
                    checked={allSelected}
                    onChange={toggleSelectAll}
                  />
                </th>}
                <SortableTh {...list.column("name", t("common:labels.name"))} className="px-0 py-1.5 pr-4" />
                <SortableTh {...list.column("email", t("accountingCustomerImport.email", { provider: providerName }))} className="px-0 py-1.5 pr-4" />
                <SortableTh {...list.column("status", t("common:labels.status"))} className="px-0 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {list.pageRows.map((c) => (
                <tr
                  key={c.id}
                  data-testid={`${provider}-import-row-${c.id}`}
                  className="border-t border-gray-100"
                >
                  {canImport && <td>
                    <input
                      type="checkbox"
                      aria-label={c.displayName}
                      data-testid={`${provider}-import-select-${c.id}`}
                      checked={selected.has(c.id)}
                      disabled={c.alreadyImported}
                      onChange={() => toggle(c.id)}
                    />
                  </td>}
                  <td className="py-1.5 pr-4 text-gray-900">
                    {c.organizationId
                      ? <EntityLink kind="org" id={opens.org ? c.organizationId : ""} name={c.displayName} className="[&>span]:whitespace-normal [&>span]:break-words" />
                      : c.displayName}
                    {c.active === false && (
                      <span
                        data-testid={`${provider}-import-archived-${c.id}`}
                        className="ml-2 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] uppercase text-gray-600"
                      >
                        {t("accountingCustomerImport.archived")}
                      </span>
                    )}
                  </td>
                  <td className="py-1.5 pr-4 text-gray-500 [overflow-wrap:anywhere]">{c.email ?? "—"}</td>
                  <td className="py-1.5">
                    {c.alreadyImported && (
                      <span
                        data-testid={`${provider}-import-badge-${c.id}`}
                        className="rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-700"
                      >
                        {t("accountingCustomerImport.alreadyImported", { provider: providerName })}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>}
          {list.pager && <ListPager {...list.pager} />}

          {canImport && <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              type="button"
              data-testid={`${provider}-import-submit`}
              onClick={importSelected}
              disabled={importing || selected.size === 0}
              className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {importing
                ? t("accountingCustomerImport.importing", { provider: providerName })
                : t("accountingCustomerImport.importSelected", { provider: providerName,
                    count: selected.size,
                  })}
            </button>
            {selectedElsewhere > 0 && (
              <span className="text-xs text-gray-600" data-testid={`${provider}-import-selected-elsewhere`}>
                {t("accountingCustomerImport.selectedElsewhere", { count: selectedElsewhere })}
              </span>
            )}
          </div>}

          {failures.length > 0 && (
            <div
              className="mt-4 rounded-md border border-red-200 bg-red-50 p-3"
              data-testid={`${provider}-import-failures`}
            >
              <p className="text-sm font-medium text-red-800">
                {t("accountingCustomerImport.customerFailedCount", { provider: providerName,
                  count: failures.length,
                })}
              </p>
              <ul className="mt-2 space-y-1 text-xs text-red-700">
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
