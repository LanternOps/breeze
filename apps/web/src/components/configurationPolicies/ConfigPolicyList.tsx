import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { DEFAULT_LIST_STATE, LIST_PAGE_SIZE, LIST_PAGE_SIZE_CHOICES, serializeListHash, type PolicyListPageSize, type StatusFilter } from "./policyListQuery";
import {
  Layers,
  Search,
  Pencil,
  Trash2,
  AlertTriangle,
  Copy,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { FilterSelect } from "../shared/FilterSelect";
import { EmptyState } from "../shared/EmptyState";
import { EntityLink } from "../shared/EntityLink";
import HashLink from "../shared/HashLink";
import { ListPager } from "../shared/list";
import { formatDate } from "@/lib/dateTimeFormat";
import PolicyRowStateMenu from "./page/PolicyRowStateMenu";
import ReadFailed from "../shared/ReadFailed";
import { LoadingState, MissingValue, NoMatchState, StateRegion, loadErrorFromThrown, type LoadError } from "../shared/states";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { FEATURE_META, type FeatureType } from "./featureTabs/types";
import {
  appliesToState,
  formatAppliesToTargets,
  notAppliedTone,
  parseAppliesTo,
} from "./appliesToSummary";
import { TargetLink } from "./TargetLink";
import ReachCount from "./appliesTo/ReachCount";
import { fetchReach, type ConfigPolicyReach } from "./appliesTo/appliesToApi";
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
};
const DEFAULT_VIEW_FILTERS: ListViewFilters = {
  search: "",
  status: "all",
  notApplied: false,
  org: "all",
};
const SEARCH_DEBOUNCE_MS = 300;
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
  onPageChange?: (page: number) => void;
  onPageSizeChange?: (size: PolicyListPageSize) => void;
  /** Puts every filter back to rest. Absent = the filters shown here, one by one. */
  onClearFilters?: () => void;
  /** No rows are known yet: the list says that it loads, never that it is empty. */
  loading?: boolean;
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
  /** False: the user may not create a policy, so the empty list does not offer it. */
  canCreate?: boolean;
};
const createStatusConfig = (): Record<
  ConfigPolicyStatus,
  {
    label: string;
    color: string;
  }
> => ({
  active: {
    label: i18n.t("common:states.active"),
    color: "bg-success/15 text-success border-success/30",
  },
  inactive: {
    label: i18n.t("common:states.inactive"),
    color: "bg-warning/15 text-warning border-warning/30",
  },
  archived: {
    label: i18n.t("policies:configurationPolicies.configPolicyList.archived"),
    color: "bg-muted text-muted-foreground border-border",
  },
});
// Feature badge labels come from FEATURE_META — the same registry the policy
// editor's feature tabs render — so the list can't drift from the tab names the
// user just clicked. The previous local map covered 8 of the 18 canonical
// feature types and silently fell through to raw enum values for the rest.
function featureTypeLabel(featureType: string): string {
  return FEATURE_META[featureType as FeatureType]?.label ?? featureType;
}
type AppliesTo = ReturnType<typeof parseAppliesTo>;

// The first targets and +N, from the API's unfiltered count (#12306). An absent
// or malformed summary is unknown: an em dash, never "Not applied". The device
// count follows when the page's reach read answered (#12467), and says that it is
// unknown when that read failed.
// `policyOrgId`: an organization's policy applies to groups of that organization only.
function AppliesToCell({ policyOrgId, summary, reach, reachFailed }: { policyOrgId: string | null; summary: AppliesTo; reach?: ConfigPolicyReach; reachFailed: boolean }) {
  const unknownCount = !reach && reachFailed && (
    <span className="text-xs" data-testid="config-policy-applies-to-reach-unknown">
      <MissingValue reason="unknown" hint={i18n.t("policies:configurationPolicies.configPolicyList.deviceCountsFailed")} />
    </span>
  );
  const state = summary ? appliesToState(summary) : null;
  if (!summary || state !== "applied") {
    return (
      <div className="flex flex-col gap-0.5">
        <span className="text-muted-foreground" aria-hidden="true">
          &mdash;
        </span>
        {reach && state === "in_use_through_children" && (
          <ReachCount reach={reach} count="throughChildren" testId="config-policy-applies-to-reach" />
        )}
        {state === "in_use_through_children" && unknownCount}
      </div>
    );
  }
  const { shown, more } = formatAppliesToTargets(summary);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-1">
        {shown.map((target) => (
          <span
            key={target.key}
            className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-xs text-foreground"
          >
            <TargetLink level={target.level} id={target.targetId} name={target.text} orgId={policyOrgId ?? undefined} />
          </span>
        ))}
        {more > 0 && (
          <span className="text-xs font-medium text-muted-foreground">+{more}</span>
        )}
      </div>
      {reach && <ReachCount reach={reach} count="direct" testId="config-policy-applies-to-reach" />}
      {unknownCount}
    </div>
  );
}

// One state chip beside the status: Not applied (a warning only when active)
// or In use through N policies for a parent with no rows of its own.
function AppliesToStateChip({
  status,
  summary,
}: {
  status: ConfigPolicyStatus;
  summary: AppliesTo;
}) {
  if (!summary) return null;
  const state = appliesToState(summary);
  if (state === "in_use_through_children") {
    return (
      <span
        className="inline-flex items-center rounded-full border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground"
        data-testid="config-policy-in-use-badge"
      >
        <Layers className="mr-1 h-3 w-3" aria-hidden="true" />
        {i18n.t("policies:configurationPolicies.configPolicyList.inUseChip", {
          count: summary.childPolicyCount,
        })}
      </span>
    );
  }
  const tone = notAppliedTone(status, state);
  if (!tone) return null;
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium",
        tone === "warning"
          ? "border-warning/30 bg-warning/15 text-warning"
          : "bg-muted/60 text-muted-foreground",
      )}
      data-testid="config-policy-not-applied-badge"
      data-tone={tone}
    >
      {tone === "warning" && <AlertTriangle className="mr-1 h-3 w-3" aria-hidden="true" />}
      {i18n.t("policies:configurationPolicies.configPolicyList.notAppliedChip")}
    </span>
  );
}
export default function ConfigPolicyList({
  policies,
  total = policies.length,
  page = 1,
  pageSize = LIST_PAGE_SIZE,
  filters = DEFAULT_VIEW_FILTERS,
  orgOptions = [],
  onFiltersChange,
  onPageChange,
  onPageSizeChange,
  onClearFilters,
  loading = false,
  failure,
  filtersAtRest,
  onEdit,
  onDelete,
  onCopy,
  onStatusChanged,
  canChange = () => true,
  canCreate = true,
}: ConfigPolicyListProps) {
  useTranslation("policies");
  const statusConfig = createStatusConfig();
  // Accessible names for the icon-only controls (#2950). The row buttons append
  // the policy name so a screen-reader user can tell one row's Edit from
  // another's, which a bare "Edit" cannot.
  const editLabel = i18n.t("common:actions.edit");
  const deleteLabel = i18n.t("common:actions.delete");
  const copyLabel = i18n.t("policies:configurationPolicies.copyPolicy.action");
  // Paging, search and the filters all run on the server: this component only
  // renders the rows it is handed and reports what the user changed.
  const paginatedPolicies = policies;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(page, 1), totalPages);
  const hasActiveFilters =
    filters.search.trim().length > 0 ||
    filters.status !== "all" ||
    filters.notApplied ||
    filters.org !== "all";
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

  // The search box types into a local draft; the parent hears about it once the
  // user pauses, so each keystroke is not a request. A search that changed from
  // outside (the hash, back/forward) replaces the draft.
  const [searchDraft, setSearchDraft] = useState(filters.search);
  const emittedSearch = useRef(filters.search);
  useEffect(() => {
    if (filters.search !== emittedSearch.current) {
      emittedSearch.current = filters.search;
      setSearchDraft(filters.search);
    }
  }, [filters.search]);
  useEffect(() => {
    if (searchDraft === emittedSearch.current) return;
    const timer = setTimeout(() => {
      emittedSearch.current = searchDraft;
      onFiltersChange?.({ search: searchDraft });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchDraft, onFiltersChange]);
  const clearFilters = () => {
    // Also a search that was typed but not sent yet.
    emittedSearch.current = "";
    setSearchDraft("");
    if (onClearFilters) onClearFilters();
    else onFiltersChange?.(DEFAULT_VIEW_FILTERS);
  };

  // Device counts for the rows shown, one reach read per page (#12467).
  // A failed read is said above the rows and in each of them; the list stays
  // usable. An id absent from the answer is unknown, never 0.
  const pageIdsKey = paginatedPolicies.map((p) => p.id).join(",");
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
          <div className="relative">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              placeholder={i18n.t(
                "policies:configurationPolicies.configPolicyList.searchPolicies",
              )}
              value={searchDraft}
              onChange={(event) => setSearchDraft(event.target.value)}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-48"
            />
          </div>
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
      ) : paginatedPolicies.length === 0 ? (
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
                hash={serializeListHash({ ...DEFAULT_LIST_STATE, org: "all", pageSize })}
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
      <div className="overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{i18n.t("common:labels.name")}</th>
              <th className="px-4 py-3">
                {i18n.t(
                  "policies:configurationPolicies.configPolicyList.appliesToHeader",
                )}
              </th>
              <th className="px-4 py-3">{i18n.t("common:labels.status")}</th>
              <th className="px-4 py-3">
                {i18n.t("policies:configurationPolicies.configPolicyList.managedByHeader")}
              </th>
              <th className="px-4 py-3">
                {i18n.t(
                  "policies:configurationPolicies.configPolicyList.features",
                )}
              </th>
              <th className="px-4 py-3">{i18n.t("common:labels.updatedAt")}</th>
              <th className="sticky right-0 bg-muted px-4 py-3 text-right">
                {i18n.t("common:labels.actions")}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {paginatedPolicies.map((policy) => {
                const appliesTo = parseAppliesTo(policy.appliesTo);
                return (
                <tr
                  key={policy.id}
                  className="text-sm"
                  data-testid="config-policy-row"
                  data-policy-id={policy.id}
                >
                  <td className="px-4 py-3 font-medium text-foreground">
                    {/* The way into a policy for everyone, also without the right to edit it. */}
                    <a href={`/configuration-policies/${policy.id}`} className="hover:underline">
                      {policy.name}
                    </a>
                  </td>
                  <td className="px-4 py-3" data-testid="config-policy-applies-to-cell">
                    <AppliesToCell policyOrgId={policy.orgId} summary={appliesTo} reach={reachById[policy.id]} reachFailed={reachError !== null} />
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium",
                          statusConfig[policy.status].color,
                        )}
                      >
                        {statusConfig[policy.status].label}
                      </span>
                      <AppliesToStateChip status={policy.status} summary={appliesTo} />
                      {policy.parentPolicyId && (
                        <span
                          className="inline-flex items-center rounded-full border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground"
                          data-testid="config-policy-inherits-badge"
                        >
                          {i18n.t(
                            "policies:configurationPolicies.configPolicyList.inheritsBadge",
                          )}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3" data-testid="config-policy-managed-by">
                    {policy.orgId === null ? (
                      <span className="text-muted-foreground">
                        {i18n.t("policies:configurationPolicies.configPolicyList.managedByYourMsp")}
                      </span>
                    ) : policy.orgName ? (
                      <EntityLink kind="org" id={policy.orgId} name={policy.orgName} tone="muted" />
                    ) : (
                      <MissingValue reason="unknown" />
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-1">
                      {policy.featureLinks && policy.featureLinks.length > 0 ? (
                        policy.featureLinks.map((link) => (
                          <span
                            key={link.id}
                            className="inline-flex items-center rounded-full border bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground"
                            data-testid="config-policy-feature-badge"
                            data-feature-type={link.featureType}
                          >
                            {featureTypeLabel(link.featureType)}
                          </span>
                        ))
                      ) : policy.featureLinks ? (
                        // Present-but-empty: the endpoint answered, and the
                        // answer is "no features". Safe to say so out loud.
                        <span
                          className="text-muted-foreground"
                          data-testid="config-policy-features-empty"
                        >
                          <span aria-hidden="true">&mdash;</span>
                          <span className="sr-only">
                            {i18n.t("common:labels.none")}
                          </span>
                        </span>
                      ) : (
                        // Field absent — a web bundle running ahead of an api
                        // that doesn't send featureLinks yet (version skew is
                        // real here; see the droplet rollout notes). We do NOT
                        // know there are no features, so render the neutral
                        // em-dash and assert nothing to assistive tech.
                        <span
                          className="text-muted-foreground"
                          aria-hidden="true"
                          data-testid="config-policy-features-unknown"
                        >
                          &mdash;
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {formatDate(policy.updatedAt)}
                  </td>
                  {/* Stays in sight when the table is wider than the window. */}
                  <td className="sticky right-0 bg-card px-4 py-3">
                    <div className="flex items-center justify-end gap-2">
                      {onEdit && canChange(policy) && (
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
                      {onDelete && canChange(policy) && (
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
                      {onStatusChanged && canChange(policy) && (
                        <PolicyRowStateMenu
                          policy={policy}
                          reach={reachById[policy.id] ?? null}
                          childPolicyCount={appliesTo?.childPolicyCount ?? 0}
                          needsTarget={appliesTo !== null && appliesToState(appliesTo) === "not_applied"}
                          onChanged={onStatusChanged}
                        />
                      )}
                    </div>
                  </td>
                </tr>
                );
              })}
          </tbody>
        </table>
      </div>
      </>
      )}
      </StateRegion>

      {!loading && !failure && total > LIST_PAGE_SIZE_CHOICES[0] && (
        <div className="mt-4">
          <ListPager
            page={safePage}
            pageSize={pageSize}
            total={total}
            pageRowCount={policies.length}
            onPageChange={(next) => onPageChange?.(next)}
            onPageSizeChange={(size) => onPageSizeChange?.(size as PolicyListPageSize)}
            pageSizes={LIST_PAGE_SIZE_CHOICES}
            testId="config-policy-pager"
          />
        </div>
      )}
    </div>
  );
}
