import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CONFIG_FEATURE_TYPES } from "@breeze/shared";
import {
  DEFAULT_LIST_STATE, LIST_PAGE_SIZE, LIST_PAGE_SIZE_CHOICES, POLICY_SORT_KEYS, serializeListHash,
  type FeatureFilter, type PolicyListPageSize, type PolicyListSort, type PolicySortKey, type StatusFilter,
} from "./policyListQuery";
import { Pencil, Trash2, Copy } from "lucide-react";
import { ActionMenu } from "../shared/ActionMenu";
import { FilterSelect } from "../shared/FilterSelect";
import { SearchBox } from "../shared/filter/SearchBox";
import { EmptyState } from "../shared/EmptyState";
import HashLink from "../shared/HashLink";
import { ListPager } from "../shared/list";
import { ListCards } from "../shared/list/ListCards";
import { ListTable } from "../shared/list/ListTable";
import PolicyRowStateMenu from "./page/PolicyRowStateMenu";
import ReadFailed from "../shared/ReadFailed";
import { LoadingState, NoMatchState, StateRegion, loadErrorFromThrown, type LoadError } from "../shared/states";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { appliesToState, parseAppliesTo } from "./appliesToSummary";
import { fetchReach, type ConfigPolicyReach } from "./appliesTo/appliesToApi";
import { configFeatureLabel } from "./configPolicyLabels";
import { policyListColumns } from "./policyListColumns";
export type ConfigPolicyStatus = "active" | "inactive" | "archived";
export type ConfigPolicy = {
  id: string;
  name: string;
  description?: string;
  status: ConfigPolicyStatus;
  // null = partner-wide ("All organizations") policy (#1724)
  orgId: string | null;
  partnerId?: string | null;
  // Present when this policy inherits from a baseline (#5080).
  parentPolicyId?: string | null;
  // Owning org's name, joined in by the list API for org-owned policies.
  orgName?: string | null;
  // Still sent by the API; no longer read. The Applies to column below shows
  // where a policy applies from `appliesTo` instead (#12306).
  hasPartnerWideAssignment?: boolean;
  // Where the policy applies (#12306), parsed per row with parseAppliesTo.
  // Absent when the API is a release behind: the row then claims nothing.
  appliesTo?: unknown;
  // Whether the viewer may change it, and why not: `{ canEdit, reason }`, as on
  // the policy's own page. Absent when the API is a release behind.
  access?: unknown;
  createdAt?: string;
  updatedAt?: string;
  featureLinks?: {
    id: string;
    featureType: string;
  }[];
};
// What the filter row shows. `org` is the select's value: "all" or an org id.
export type ListViewFilters = {
  search: string;
  status: StatusFilter;
  notApplied: boolean;
  org: string;
  feature: FeatureFilter;
};
const DEFAULT_VIEW_FILTERS: ListViewFilters = {
  search: "",
  status: "all",
  notApplied: false,
  org: "all",
  feature: "all",
};
type ConfigPolicyListProps = {
  // The rows of the current server page.
  policies: ConfigPolicy[];
  // The server's total for the current filters (not the rows held here).
  total?: number;
  page?: number;
  pageSize?: PolicyListPageSize;
  filters?: ListViewFilters;
  // The organization select shows only with more than one org to choose from.
  orgOptions?: { id: string; name: string }[];
  onFiltersChange?: (patch: Partial<ListViewFilters>) => void;
  /** null = the order of the server: the last change, newest first. */
  sort?: PolicyListSort | null;
  /** Omitted = no column offers an order. */
  onSortChange?: (sort: PolicyListSort | null) => void;
  /** The same policies are on their way in another order: the rows stay, dimmed, until they come. */
  reordering?: boolean;
  onPageChange?: (page: number) => void;
  onPageSizeChange?: (size: PolicyListPageSize) => void;
  /** Puts every filter back to rest. Absent = the filters shown here, one by one. */
  onClearFilters?: () => void;
  /** No rows are known yet: the list says that it loads, never that it is empty. */
  loading?: boolean;
  /** While it loads: only another page of the same list, so its pager stays and waits. */
  turningPage?: boolean;
  /** Why the rows could not be read, drawn in the place of the list. */
  failure?: ReactNode;
  /**
   * The filters are at rest: nothing the user chose narrows the list. An org
   * filter that only follows the org switcher is at rest. Absent = judged from
   * `filters`.
   */
  filtersAtRest?: boolean;
  onEdit?: (policy: ConfigPolicy) => void;
  onDelete?: (policy: ConfigPolicy) => void;
  /** Opens Copy for a row (#12309). Omitted = no Copy control. */
  onCopy?: (policy: ConfigPolicy) => void;
  /** Offers Activate, Deactivate, Archive and Restore on a row, and hears of each change. Omitted = none of them. */
  onStatusChanged?: () => void;
  /** False for a row this person may only read: no Edit, Delete or status action on it. */
  canChange?: (policy: ConfigPolicy) => boolean;
  /** Why `canChange` is false for a row; null = not known, and then the row says nothing. */
  readOnlyReason?: (policy: ConfigPolicy) => string | null;
  /** False: the user may not create a policy, so the empty list does not offer it. */
  canCreate?: boolean;
};
const rowId = (policy: ConfigPolicy) => policy.id;
/** The columns with an order, by their ids, and what the server calls it. */
const SORT_KEY_OF_COLUMN: Record<string, PolicySortKey> = { name: "name", status: "status", managedBy: "owner", updated: "updatedAt" };

export default function ConfigPolicyList({
  policies,
  total = policies.length,
  page = 1,
  pageSize = LIST_PAGE_SIZE,
  filters = DEFAULT_VIEW_FILTERS,
  orgOptions = [],
  onFiltersChange,
  sort = null,
  onSortChange,
  reordering = false,
  onPageChange,
  onPageSizeChange,
  onClearFilters,
  loading = false,
  turningPage = false,
  failure,
  filtersAtRest,
  onEdit,
  onDelete,
  onCopy,
  onStatusChanged,
  canChange = () => true,
  readOnlyReason,
  canCreate = true,
}: ConfigPolicyListProps) {
  useTranslation("policies");
  // Accessible names for the icon-only controls (#2950). The row buttons append
  // the policy name so a screen-reader user can tell one row's Edit from
  // another's, which a bare "Edit" cannot.
  const editLabel = i18n.t("common:actions.edit");
  const deleteLabel = i18n.t("common:actions.delete");
  const copyLabel = i18n.t("policies:configurationPolicies.copyPolicy.action");
  // Paging, search and the filters all run on the server: this component only
  // renders the rows it is handed and reports what the user changed.
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(page, 1), totalPages);
  const hasActiveFilters =
    filters.search.trim().length > 0 ||
    filters.status !== "all" ||
    filters.notApplied ||
    filters.org !== "all" ||
    filters.feature !== "all";
  // "No results" and "nothing exists yet" are different states and need
  // different copy. The server's total is 0 AND nothing narrows the list. This
  // does not claim the tenant is new: it only says the list is empty with the
  // filters at rest.
  const hasNoPoliciesAtAll = total === 0 && (filtersAtRest ?? !hasActiveFilters);
  // With one organization the list holds only what applies to it. Whether other
  // policies exist is not known here, so the empty list speaks for the organization.
  const emptyOrg = hasNoPoliciesAtAll && filters.org !== "all";
  const emptyOrgName = orgOptions.find((org) => org.id === filters.org)?.name;
  const firstShown = total === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const lastShown = Math.min(total, (safePage - 1) * pageSize + policies.length);

  const clearFilters = () => {
    if (onClearFilters) onClearFilters();
    else onFiltersChange?.(DEFAULT_VIEW_FILTERS);
  };

  // Device counts for the rows shown, one reach read per page (#12467).
  // A failed read is said above the rows and in each of them; the list stays
  // usable. An id absent from the answer is unknown, never 0.
  const pageIdsKey = policies.map((p) => p.id).join(",");
  const [reachById, setReachById] = useState<Record<string, ConfigPolicyReach>>({});
  const [reachFailure, setReachFailure] = useState<{ key: string; error: LoadError | null } | null>(null);
  const reachSeq = useRef(0);
  const readReach = useCallback(async () => {
    const seq = ++reachSeq.current;
    if (!pageIdsKey) return;
    const ids = pageIdsKey.split(",");
    // The newest read owns this page's counts: an id it leaves out, or a read
    // that fails, shows no count rather than an older one.
    const replacePage = (reach: Record<string, ConfigPolicyReach>) =>
      setReachById((prev) => {
        const next = { ...prev };
        for (const id of ids) delete next[id];
        return Object.assign(next, reach);
      });
    try {
      const reach = await fetchReach(ids);
      if (seq !== reachSeq.current) return;
      replacePage(reach);
      setReachFailure(null);
    } catch (err) {
      if (seq !== reachSeq.current) return;
      replacePage({});
      setReachFailure({ key: pageIdsKey, error: loadErrorFromThrown(err) });
    }
  }, [pageIdsKey]);
  useEffect(() => {
    void readReach();
    return () => {
      reachSeq.current += 1;
    };
  }, [readReach]);
  const reachError = reachFailure?.key === pageIdsKey ? reachFailure.error : null;
  const columns = policyListColumns({ reachById, reachFailed: reachError !== null }).map((column) => {
    const sortKey = onSortChange && SORT_KEY_OF_COLUMN[column.id];
    return sortKey ? { ...column, sortKey } : column;
  });
  const chooseSort = (next: { key: string; dir: "asc" | "desc" } | null) => {
    const key = POLICY_SORT_KEYS.find((k) => k === next?.key);
    onSortChange?.(next && key ? { key, dir: next.dir } : null);
  };
  const turnSort = (key: string) => chooseSort({ key, dir: sort?.key === key && sort.dir === "asc" ? "desc" : "asc" });
  const features = CONFIG_FEATURE_TYPES.map((type) => ({ type, label: configFeatureLabel(type) })).sort((a, b) => a.label.localeCompare(b.label));
  // null for a row with nothing to offer: its card then has no action bar.
  const rowActions = (policy: ConfigPolicy) => {
    const mayChange = canChange(policy);
    const changes = !!(onEdit || onDelete || onStatusChanged);
    const viewOnly = changes && !mayChange ? (readOnlyReason?.(policy) ?? null) : null;
    if (!onCopy && !(changes && mayChange) && !viewOnly) return null;
    const appliesTo = parseAppliesTo(policy.appliesTo);
    return (
      <div className="flex items-center justify-end gap-2">
        {onEdit && mayChange && (
          <button
            type="button"
            onClick={() => onEdit(policy)}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted"
            title={editLabel}
            aria-label={`${editLabel}: ${policy.name}`}
            data-testid="config-policy-edit-button"
          >
            <Pencil className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        {onCopy && (
          <button
            type="button"
            onClick={() => onCopy(policy)}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted"
            title={copyLabel}
            aria-label={`${copyLabel}: ${policy.name}`}
            data-testid="config-policy-copy-button"
          >
            <Copy className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        {onDelete && mayChange && (
          <button
            type="button"
            onClick={() => onDelete(policy)}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border text-destructive hover:bg-destructive/10"
            title={deleteLabel}
            aria-label={`${deleteLabel}: ${policy.name}`}
            data-testid="config-policy-delete-button"
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        {onStatusChanged && mayChange && (
          <PolicyRowStateMenu
            policy={policy}
            reach={reachById[policy.id] ?? null}
            childPolicyCount={appliesTo?.childPolicyCount ?? 0}
            needsTarget={appliesTo !== null && appliesToState(appliesTo) === "not_applied"}
            onChanged={onStatusChanged}
          />
        )}
        {viewOnly && (
          <ActionMenu
            label={i18n.t("policies:configurationPolicies.configPolicyList.moreActionsFor", { name: policy.name })}
            items={[
              ...(onEdit ? [{ id: "edit", label: editLabel }] : []),
              ...(onStatusChanged
                ? [policy.status === "active"
                    ? { id: "deactivate", label: i18n.t("policies:configurationPolicies.policyStateActions.deactivateAction") }
                    : { id: "activate", label: i18n.t("policies:configurationPolicies.policyStateActions.activateAction") }]
                : []),
              ...(onDelete ? [{ id: "delete", label: deleteLabel }] : []),
            ].map((item) => ({ ...item, hint: viewOnly, disabled: true, testId: `config-policy-view-only-${item.id}` }))}
            testId="config-policy-view-only"
            triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted"
          />
        )}
      </div>
    );
  };
  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">
            {i18n.t(
              "policies:configurationPolicies.configPolicyList.configurationPolicies",
            )}
          </h2>
          {/*
            One interpolated string, not four adjacent JSX expressions. The
            #2340 extraction codemod split "N of M policies" into
            {count}{t.of}{count}{t.policies}, and JSX inserts no whitespace
            between expression containers, so this rendered as "0of0policies".
            Interpolating also keeps word order translatable, which glueing the
            fragments back together with spaces would not.
          */}
          {!loading && !failure && (
            <p
              className="text-sm text-muted-foreground"
              data-testid="config-policy-range-summary"
            >
              {i18n.t("policies:configurationPolicies.configPolicyList.rangeSummary", {
                from: firstShown,
                to: lastShown,
                total,
              })}
            </p>
          )}
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center flex-wrap">
          <SearchBox
            value={filters.search}
            onChange={(search) => onFiltersChange?.({ search })}
            scope={i18n.t("policies:configurationPolicies.configPolicyList.searchPolicies")}
            testId="config-policy-search"
            framed
          />
          <FilterSelect
            label={i18n.t(
              "policies:configurationPolicies.configPolicyList.statusFilterLabel",
            )}
            value={filters.status}
            onChange={(event) =>
              onFiltersChange?.({ status: event.target.value as StatusFilter })
            }
            className="w-full sm:w-36"
            data-testid="config-policy-status-filter"
          >
            <option value="all">
              {i18n.t(
                "policies:configurationPolicies.configPolicyList.allStatus",
              )}
            </option>
            <option value="active">{i18n.t("common:states.active")}</option>
            <option value="inactive">{i18n.t("common:states.inactive")}</option>
            <option value="archived">
              {i18n.t(
                "policies:configurationPolicies.configPolicyList.archived2",
              )}
            </option>
          </FilterSelect>
          <FilterSelect
            label={i18n.t("policies:configurationPolicies.configPolicyList.featureFilterLabel")}
            value={filters.feature}
            onChange={(event) => onFiltersChange?.({ feature: event.target.value as FeatureFilter })}
            className="w-full sm:w-44"
            data-testid="config-policy-feature-filter"
          >
            <option value="all">{i18n.t("policies:configurationPolicies.configPolicyList.allFeatures")}</option>
            {features.map(({ type, label }) => (
              <option key={type} value={type}>
                {label}
              </option>
            ))}
          </FilterSelect>
          {orgOptions.length > 1 && (
            <FilterSelect
              label={i18n.t(
                "policies:configurationPolicies.configPolicyList.organizationFilterLabel",
              )}
              value={filters.org}
              onChange={(event) => onFiltersChange?.({ org: event.target.value })}
              className="w-full sm:w-48"
              data-testid="config-policy-org-filter"
            >
              <option value="all">
                {i18n.t(
                  "policies:configurationPolicies.configPolicyList.allOrganizations",
                )}
              </option>
              {orgOptions.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </FilterSelect>
          )}
          <label className="inline-flex h-10 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={filters.notApplied}
              onChange={(event) =>
                onFiltersChange?.({ notApplied: event.target.checked })
              }
              className="h-4 w-4 rounded border"
              data-testid="config-policy-not-applied-filter"
            />
            {i18n.t(
              "policies:configurationPolicies.configPolicyList.notAppliedFilterLabel",
            )}
          </label>
        </div>
      </div>

      {filters.feature !== "all" && (
        <p className="mt-2 text-sm text-muted-foreground" data-testid="config-policy-feature-hint">
          {i18n.t("policies:configurationPolicies.configPolicyList.featureFilterHint")}
        </p>
      )}

      <StateRegion
        label={i18n.t("policies:configurationPolicies.configPolicyList.configurationPolicies")}
        className="mt-6 space-y-3"
      >
      {failure ? (
        failure
      ) : loading ? (
        <LoadingState
          layout="rows"
          label={i18n.t("policies:configurationPolicies.configurationPoliciesPage.loadingConfigurationPolicies")}
          testId="config-policies-loading"
        />
      ) : policies.length === 0 ? (
        hasNoPoliciesAtAll ? (
          // Nothing to adjust: the list is empty and the filters are at rest.
          <EmptyState
            title={!emptyOrg
              ? i18n.t("policies:configurationPolicies.configPolicyList.noPoliciesYet")
              : emptyOrgName
                ? i18n.t("policies:configurationPolicies.configPolicyList.noPolicyAppliesToOrg", { organization: emptyOrgName })
                : i18n.t("policies:configurationPolicies.configPolicyList.noPolicyAppliesToThisOrg")}
            description={emptyOrg ? i18n.t("policies:configurationPolicies.configPolicyList.noPolicyAppliesHint") : undefined}
            action={canCreate &&
              <a
                href="/configuration-policies/new"
                className="inline-flex items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                {i18n.t("policies:configurationPolicies.configurationPoliciesPage.newPolicy")}
              </a>
            }
            secondary={emptyOrg &&
              <HashLink
                hash={serializeListHash({ ...DEFAULT_LIST_STATE, org: "all", pageSize, sort })}
                className="text-primary hover:underline"
                data-testid="config-policies-empty-show-all"
              >
                {i18n.t("policies:configurationPolicies.configPolicyList.showAllPolicies")}
              </HashLink>
            }
            testId="config-policies-empty"
          />
        ) : (
          <NoMatchState object={i18n.t('common:stateParts.objects.configurationPolicies')} onClearFilters={clearFilters} testId="config-policies-no-match" />
        )
      ) : (
      <>
      {reachError?.kind === "forbidden" ? (
        <p role="alert" className="text-sm text-muted-foreground" data-testid="config-policies-reach-denied">
          {i18n.t("policies:configurationPolicies.configPolicyList.deviceCountsFailed")}{" "}
          {i18n.t("common:shared.accessDenied.message")}
        </p>
      ) : reachError ? (
        <ReadFailed
          variant="warning"
          message={i18n.t("policies:configurationPolicies.configPolicyList.deviceCountsFailed")}
          onRetry={readReach}
          testId="config-policies-reach-failed"
        />
      ) : null}
      <ListTable
        label={i18n.t("policies:configurationPolicies.configPolicyList.configurationPolicies")}
        columns={columns}
        rows={policies}
        getRowId={rowId}
        sort={sort}
        onSort={turnSort}
        busy={reordering}
        total={total}
        offset={(safePage - 1) * pageSize}
        renderRowActions={rowActions}
        cards={
          <div aria-busy={reordering || undefined} className={reordering ? "opacity-60" : undefined}>
            <ListCards
              columns={columns}
              rows={policies}
              getRowId={rowId}
              sort={sort}
              onSortChange={chooseSort}
              renderRowActions={rowActions}
              testId="config-policies-cards"
            />
          </div>
        }
        variant="flat"
        testId="config-policies-table"
      />
      </>
      )}
      </StateRegion>

      {(!loading || turningPage) && !failure && total > LIST_PAGE_SIZE_CHOICES[0] && (
        <div className="mt-4">
          <ListPager
            page={safePage}
            pageSize={pageSize}
            total={total}
            pageRowCount={policies.length}
            onPageChange={(next) => onPageChange?.(next)}
            onPageSizeChange={(size) => onPageSizeChange?.(size as PolicyListPageSize)}
            pageSizes={LIST_PAGE_SIZE_CHOICES}
            busy={turningPage || reordering || undefined}
            testId="config-policy-pager"
          />
        </div>
      )}
    </div>
  );
}
