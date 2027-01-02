import { useState, useEffect, useCallback, useRef } from "react";
import { Plus, Layers } from "lucide-react";
import ConfigPolicyList, {
  type ConfigPolicy,
  type ListViewFilters,
} from "./ConfigPolicyList";
import {
  DEFAULT_LIST_STATE,
  buildPolicyListQuery,
  parseListHash,
  parsePolicyListResponse,
  serializeListHash,
  type ListHashState,
} from "./policyListQuery";
import { useHashState } from "@/lib/useHashState";
import { usePageHistory } from "@/lib/usePageHistory";
import { fetchWithAuth, useAuthStore } from "../../stores/auth";
import { useJwtClaims } from "@/lib/authScope";
import { hasPermission } from "@/lib/permissions";
import CopyPolicyDialog from "./page/CopyPolicyDialog";
import { creatorKind } from "./page/policyOwner";
import { useOrgStore } from "../../stores/orgStore";
import { navigateTo } from "@/lib/navigation";
import HashLink from "../shared/HashLink";
import { PageHeader } from "../shared/PageHeader";
import DeletePolicyDialog from "./page/DeletePolicyDialog";
import { parsePolicyAccess, resolveViewerAccess } from "./page/viewerAccess";
import { useCloseWhenSiteLimited, useSiteLimit } from "@/lib/siteLimit";
import { LoadErrorState, loadErrorFromThrown, readBody, type LoadError } from "../shared/states";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
// The list reads pass `skipOrgIdInjection`: the list scopes itself with
// `appliesToOrgId` (W03d C4). fetchWithAuth would otherwise add the switcher's
// org as `orgId`, which the API ANDs with it: "All organizations" would show
// one org's policies, and another org's own policies would vanish.
// A count that is still loading reads as an ellipsis; one whose read failed as
// a dash. Neither is ever shown as 0.
const formatCount = (count: number | null | undefined) =>
  count === undefined ? "\u2026" : count === null ? "\u2014" : count;
/** The question without some of its parts; without the page and the order it is what the total belongs to. */
const without = (query: string, ...names: string[]) => {
  const params = new URLSearchParams(query);
  for (const name of names) params.delete(name);
  return params.toString();
};
export default function ConfigurationPoliciesPage() {
  useTranslation("policies");
  usePageHistory();
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  // The rows, and the question that they answer: they are shown for no other one.
  const [policies, setPolicies] = useState<ConfigPolicy[]>([]);
  const [answeredQuery, setAnsweredQuery] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  // undefined = still reading, null = the count read failed (shown as a dash).
  const [activeCount, setActiveCount] = useState<number | null | undefined>();
  const [inactiveCount, setInactiveCount] = useState<number | null | undefined>();
  const [orgFilterForbidden, setOrgFilterForbidden] = useState(false);
  // The last list read failed: the Total card shows a dash, never the
  // previous query's number.
  const [totalUnknown, setTotalUnknown] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  // Every policy the filters match, whatever its status; undefined and null as above.
  const [allStatusCount, setAllStatusCount] = useState<number | null | undefined>();
  // Copy (#12309): the row being copied, or null.
  const [copySource, setCopySource] = useState<ConfigPolicy | null>(null);
  const jwtClaims = useJwtClaims();
  const permissions = useAuthStore((s) => s.user?.permissions);
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  // A limit to some sites, as the rows say it: they are read anew, so what the last
  // one of an organization said is kept and comes first. Null while none has said it.
  const [limitOfRows, setLimitOfRows] = useState<"none" | "limited" | null>(null);
  const readSiteLimit = useSiteLimit();
  const siteLimit = limitOfRows ?? readSiteLimit;
  const siteLimited = siteLimit === "limited";
  // UX only; the create and copy routes re-check. An unknown permission list is left to the server.
  const mayWrite = !permissions || hasPermission(permissions, "devices", "write");
  // Nothing is offered before the first answer of the list. After it, a limit that is still
  // unknown, or cannot be read, hides nothing: the server decides.
  const canWrite = mayWrite && (siteLimit === "none" || (siteLimit === "unknown" && answeredQuery !== null));
  // The policy the delete question is about, or null.
  const [toDelete, setToDelete] = useState<ConfigPolicy | null>(null);
  useCloseWhenSiteLimited(siteLimited, toDelete !== null || copySource !== null, () => {
    setToDelete(null);
    setCopySource(null);
  });

  // Filters, search and the page live in the URL hash (default org = the org
  // switcher's). Writes go through updateState, which keeps the ref current so
  // the stable callback the list's debounce depends on never reads stale state.
  const [state, setState] = useHashState<ListHashState>(
    DEFAULT_LIST_STATE,
    parseListHash,
  );
  const stateRef = useRef(state);
  stateRef.current = state;
  const updateState = useCallback(
    (patch: Partial<ListHashState>) => {
      // Any filter change goes back to page 1; only an explicit page keeps it.
      const next = { ...stateRef.current, page: 1, ...patch };
      stateRef.current = next;
      setState(next);
      window.location.hash = serializeListHash(next);
    },
    [setState],
  );

  const orgValue = state.org ?? currentOrgId ?? "all";
  const appliesToOrgId = orgValue === "all" ? null : orgValue;
  const featureType = state.feature === "all" ? undefined : state.feature;
  const statusParam = state.status === "all" ? undefined : state.status;
  const listQuery = buildPolicyListQuery({
    page: state.page,
    limit: state.pageSize,
    search: state.search,
    status: statusParam,
    notApplied: state.notApplied,
    appliesToOrgId,
    featureType,
    sort: state.sort,
  });
  // The cards count the same policies: the filters without the status filter.
  // Active and Inactive are their own reads with one row asked for; Total is one
  // too while a status is chosen, and otherwise the list's own total.
  const countQuery = (status?: "active" | "inactive") =>
    buildPolicyListQuery({
      page: 1,
      limit: 1,
      search: state.search,
      status,
      notApplied: state.notApplied,
      appliesToOrgId,
      featureType,
    });
  const activeCountQuery = countQuery("active");
  const inactiveCountQuery = countQuery("inactive");
  const totalCountQuery = statusParam ? countQuery() : null;
  const hasActiveFilters =
    state.search.trim().length > 0 ||
    state.status !== "all" ||
    state.notApplied ||
    featureType !== undefined ||
    appliesToOrgId !== null;

  // Only the newest request may set state: a slow earlier answer must never
  // overwrite a newer one.
  const seqRef = useRef(0);
  // The hash is adopted post-mount; fetching before that would send the
  // default filters for a deep link.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);

  const readCount = useCallback(
    async (query: string): Promise<number | null> => {
      try {
        const response = await fetchWithAuth(`/configuration-policies?${query}`, { skipOrgIdInjection: true });
        if (!response.ok) return null;
        return parsePolicyListResponse(await response.json())?.total ?? null;
      } catch {
        return null;
      }
    },
    [],
  );

  // The counts are read for their own question, which another page or another order
  // does not change. Null: none were asked for, or one of them failed.
  const countSeqRef = useRef(0);
  const countedRef = useRef<string | null>(null);
  const readCounts = useCallback(() => {
    const seq = ++countSeqRef.current;
    countedRef.current = [totalCountQuery, activeCountQuery, inactiveCountQuery].join("|");
    const read = (query: string, set: (count: number | null | undefined) => void) => {
      set(undefined);
      void readCount(query).then((count) => {
        if (seq !== countSeqRef.current) return;
        set(count);
        if (count === null) countedRef.current = null;
      });
    };
    if (totalCountQuery) read(totalCountQuery, setAllStatusCount);
    else setAllStatusCount(undefined);
    read(activeCountQuery, setActiveCount);
    read(inactiveCountQuery, setInactiveCount);
  }, [totalCountQuery, activeCountQuery, inactiveCountQuery, readCount]);

  const fetchPolicies = useCallback(async () => {
    const seq = ++seqRef.current;
    const isNewest = () => seq === seqRef.current;
    setLoading(true);
    setError(null);
    setOrgFilterForbidden(false);
    try {
      const response = await fetchWithAuth(`/configuration-policies?${listQuery}`, { skipOrgIdInjection: true });
      if (!isNewest()) return;
      // Only the route's own org-access refusal is about the filter; any other
      // 403 (a permission, MFA) is a plain fetch failure below.
      // (A 403 is never a list, so its body is read here and nowhere else.)
      const forbiddenBody =
        response.status === 403 ? await response.json().catch(() => null) : null;
      if (
        forbiddenBody &&
        typeof forbiddenBody === "object" &&
        (forbiddenBody as { error?: unknown }).error === "Access to this organization denied" &&
        new URLSearchParams(listQuery).has("appliesToOrgId")
      ) {
        if (!isNewest()) return;
        // The org filter names an organization the caller cannot use. Say so
        // inline; the filter row stays so another organization can be chosen.
        setTotalUnknown(true);
        setOrgFilterForbidden(true);
        setPolicies([]);
        setTotal(0);
        setAnsweredQuery(listQuery);
        setLoading(false);
        return;
      }
      if (response.status === 403) throw Object.assign(new Error("configuration policies: 403"), { status: 403, body: forbiddenBody });
      const parsed = parsePolicyListResponse(await readBody(response));
      if (!isNewest()) return;
      if (!parsed) throw new Error("configuration policies: malformed response");
      setPolicies(parsed.data);
      const ofOrganization = parsed.data.find((policy) => policy.orgId !== null && policy.access !== undefined);
      const access = ofOrganization && parsePolicyAccess(ofOrganization.access);
      if (access?.reason === "site_restricted") setLimitOfRows("limited");
      else if (access?.canEdit) setLimitOfRows("none");
      setAnsweredQuery(listQuery);
      setTotal(parsed.total);
      setTotalUnknown(false);
      setLoading(false);
      // A delete (or a stale link) can leave the page past the last one: move
      // to the last page that still exists.
      const lastPage = Math.max(1, Math.ceil(parsed.total / stateRef.current.pageSize));
      if (stateRef.current.page > lastPage) updateState({ page: lastPage });
    } catch (err) {
      if (!isNewest()) return;
      setPolicies([]);
      setTotal(0);
      setTotalUnknown(true);
      const failure = loadErrorFromThrown(err);
      setError(failure);
      // Null: the session ended and the auth redirect takes over.
      if (failure) {
        setAnsweredQuery(listQuery);
        setLoading(false);
      }
    }
  }, [listQuery, updateState]);
  const readAll = useCallback(() => {
    readCounts();
    return fetchPolicies();
  }, [readCounts, fetchPolicies]);
  useEffect(() => {
    if (!hydrated) return;
    if (countedRef.current !== [totalCountQuery, activeCountQuery, inactiveCountQuery].join("|")) readCounts();
    void fetchPolicies();
  }, [hydrated, fetchPolicies, readCounts, totalCountQuery, activeCountQuery, inactiveCountQuery]);
  // For what ends later than it began (a status change, a delete): the filters
  // of now, not those of the moment it was clicked.
  const fetchRef = useRef(readAll);
  fetchRef.current = readAll;
  const rereadList = useCallback(() => fetchRef.current(), []);

  // Whether this person may change a row, and why not: what the list says of it, or
  // the rule of the policy's own page where it says nothing. Copy makes a policy of
  // their own, so it needs no more than canWrite.
  const accessOf = useCallback(
    (policy: ConfigPolicy) =>
      resolveViewerAccess({ access: policy.access, policyOrgId: policy.orgId, claims: jwtClaims, permissions, canManagePartnerWide }),
    [jwtClaims, permissions, canManagePartnerWide],
  );
  const canChange = useCallback((policy: ConfigPolicy) => accessOf(policy).canEdit, [accessOf]);
  const readOnlyReason = useCallback(
    (policy: ConfigPolicy) => {
      const { reason } = accessOf(policy);
      return reason && i18n.t(/* i18n-dynamic */ `policies:configurationPolicies.policyHeader.readOnly.${reason}.message`);
    },
    [accessOf],
  );

  const handleFiltersChange = useCallback(
    (patch: Partial<ListViewFilters>) => {
      const { org, ...rest } = patch;
      updateState({ ...rest, ...(org !== undefined ? { org } : {}) });
    },
    [updateState],
  );
  const organizations = useOrgStore((s) => s.organizations);
  const orgOptions = organizations.map((o) => ({ id: o.id, name: o.name }));

  const handleEdit = (policy: ConfigPolicy) => {
    void navigateTo(`/configuration-policies/${policy.id}`);
  };
  const outdated = answeredQuery !== listQuery;
  const turningPage = outdated && answeredQuery !== null && without(answeredQuery, "page") === without(listQuery, "page");
  // The same policies in another order: the rows on screen are still true, so they stay until the answer comes.
  const reordering =
    outdated && !turningPage && answeredQuery !== null && policies.length > 0 &&
    without(answeredQuery, "page", "sort", "order") === without(listQuery, "page", "sort", "order");
  // Each card opens the list its number counts.
  const cards = [
    {
      id: "total",
      status: "all" as const,
      label: i18n.t("policies:configurationPolicies.configurationPoliciesPage.totalPolicies"),
      count: orgFilterForbidden ? "\u2014" : formatCount(totalCountQuery ? allStatusCount : (loading || outdated) && !reordering ? undefined : totalUnknown ? null : total),
    },
    { id: "active", status: "active" as const, label: i18n.t("common:states.active"), count: formatCount(activeCount) },
    { id: "inactive", status: "inactive" as const, label: i18n.t("common:states.inactive"), count: formatCount(inactiveCount) },
  ];
  return (
    <div className="space-y-6">
      <PageHeader
        title={i18n.t("policies:configurationPolicies.configurationPoliciesPage.configurationPolicies")}
        description={i18n.t("policies:configurationPolicies.configurationPoliciesPage.bundleFeatureSettingsIntoReusablePoliciesAnd")}
        actions={
          <>
            <a
              href="/configuration-policies/defaults"
              className="inline-flex h-10 items-center gap-2 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted"
            >
              <Layers className="h-4 w-4" aria-hidden="true" />
              {i18n.t("policies:configurationPolicies.configurationPoliciesPage.breezeDefaults")}
            </a>
            {canWrite && (
              <a
                href="/configuration-policies/new"
                className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                {i18n.t("policies:configurationPolicies.configurationPoliciesPage.newPolicy")}
              </a>
            )}
          </>
        }
      />

      {(total > 0 || hasActiveFilters) && (
        <div className="grid gap-4 sm:grid-cols-3">
          {cards.map((card) => (
            <HashLink
              key={card.id}
              hash={serializeListHash({ ...state, status: card.status, page: 1 }) || "status=all"}
              onClick={(event) => {
                // A plain click filters in place; any other opens the address.
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                updateState({ status: card.status });
              }}
              aria-current={state.status === card.status ? "true" : undefined}
              data-testid={`config-policies-${card.id}-card`}
              className="rounded-lg border bg-card p-4 hover:bg-muted/40 aria-[current=true]:border-primary/50"
            >
              <span className="block text-sm text-muted-foreground">{card.label}</span>
              <span className="mt-2 block text-2xl font-bold tabular-nums" data-testid={`config-policies-${card.id}-count`}>
                {card.count}
              </span>
            </HashLink>
          ))}
        </div>
      )}

      {!mayWrite && (
        <p role="status" className="text-sm text-muted-foreground" data-testid="config-policies-view-only">
          {i18n.t("policies:configurationPolicies.policyHeader.readOnly.no_write_permission.message")}
        </p>
      )}
      {mayWrite && siteLimited && (
        <p role="status" className="text-sm text-muted-foreground" data-testid="config-policies-site-limited">
          {i18n.t("policies:configurationPolicies.configurationPoliciesPage.siteLimited")}
        </p>
      )}

      <ConfigPolicyList
        policies={policies}
        total={total}
        page={reordering ? Number(new URLSearchParams(answeredQuery).get("page")) : state.page}
        pageSize={state.pageSize}
        filters={{
          search: state.search,
          status: state.status,
          notApplied: state.notApplied,
          org: orgValue,
          feature: state.feature,
        }}
        sort={state.sort}
        onSortChange={(sort) => updateState({ sort })}
        reordering={reordering}
        orgOptions={orgOptions}
        onFiltersChange={handleFiltersChange}
        onPageChange={(next) => updateState({ page: next })}
        onPageSizeChange={(pageSize) => updateState({ pageSize })}
        onClearFilters={() => updateState({ search: "", status: "all", notApplied: false, org: undefined, feature: "all" })}
        loading={(outdated && !reordering) || (loading && policies.length === 0)}
        turningPage={turningPage}
        failure={
          outdated ? null : orgFilterForbidden ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              data-testid="config-policies-org-filter-error"
            >
              {i18n.t(
                "policies:configurationPolicies.configurationPoliciesPage.orgFilterForbidden",
              )}
            </div>
          ) : error ? (
            <LoadErrorState
              error={error}
              onRetry={() => void readAll()}
              title={i18n.t(
                "policies:configurationPolicies.configurationPoliciesPage.failedToFetchConfigurationPolicies",
              )}
              testId="config-policies-failed"
            />
          ) : null
        }
        filtersAtRest={
          state.search.trim().length === 0 &&
          state.status === "all" &&
          !state.notApplied &&
          state.feature === "all" &&
          (state.org === undefined || state.org === "all")
        }
        onEdit={canWrite ? handleEdit : undefined}
        onDelete={canWrite ? setToDelete : undefined}
        onStatusChanged={canWrite ? () => void rereadList() : undefined}
        canChange={canChange}
        readOnlyReason={readOnlyReason}
        canCreate={canWrite}
        onCopy={canWrite ? setCopySource : undefined}
      />

      {copySource && (
        <CopyPolicyDialog
          open
          onClose={() => setCopySource(null)}
          source={{
            id: copySource.id,
            name: copySource.name,
            orgId: copySource.orgId,
            parentPolicyId: copySource.parentPolicyId ?? null,
          }}
          organizations={organizations}
          currentOrgId={currentOrgId}
          creator={creatorKind(jwtClaims, canManagePartnerWide)}
        />
      )}

      {toDelete && (
        <DeletePolicyDialog
          policy={toDelete}
          onClose={() => setToDelete(null)}
          onDeleted={() => {
            setToDelete(null);
            return rereadList();
          }}
        />
      )}
    </div>
  );
}
