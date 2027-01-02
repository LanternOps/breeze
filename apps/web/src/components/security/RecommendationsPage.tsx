import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { usePageHistory } from "@/lib/usePageHistory";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Lightbulb,
  Sparkles,
  X,
} from "lucide-react";
import { cn, formatNumber } from "@/lib/utils";
import { fetchWithAuth } from "@/stores/auth";
import { useOrgStore } from "@/stores/orgStore";
import { runAction, handleActionError } from "@/lib/runAction";
import { FilterBar } from "../shared/filter/FilterBar";
import { UnreadableFilterState } from "../shared/filter/UnreadableFilterState";
import { useListFilterHash } from "../shared/filter/useListFilterHash";
import { ListPager } from "../shared/list";
import { useListFocus } from "../shared/list/useListFocus";
import ReadFailed from "../shared/ReadFailed";
import { useFocusAfterAction } from "../shared/record/useFocusAfterAction";
import {
  AccessDenied,
  EmptyState,
  LoadErrorState,
  LoadingState,
  NoMatchState,
  StateRegion,
  readBody,
  useRead,
} from "../shared/states";
import { claimSamePageHashClick } from "../../lib/samePageHashClick";
import { RECOMMENDATION_LINKS, categoryLinks, stepLink, type RecommendationLink } from "./recommendationLinks";
import { RECOMMENDATIONS_LINK, recommendationFilterFields, recommendationFilterSupports, recommendationParams, recommendationQuickFilters } from "./recommendationFilter";
import { securityPartPage } from "./securityPosture";
import { addressWithKeys, pageFrom, useAddressKeys } from "./useAddressKeys";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import { usePermissions } from "../../lib/permissions";
import { recommendationStatusLabel, severityLabel } from "./securityLabels";
import { useListPaging } from "./useListPaging";
import { useListRead } from "./useListRead";
import { SEVERITY_CHIP } from "../shared/chipTones";

type Recommendation = {
  id: string;
  title: string;
  description: string;
  priority: "critical" | "high" | "medium" | "low";
  category: string;
  status: "open" | "dismissed" | "completed";
  impact: string;
  effort: string;
  affectedDevices: number;
  /** Devices without the reading this category needs: neither affected nor clean. */
  noDataDevices?: number;
  steps: string[];
  /** Each org where the problem is present, with that org's own status (#9714). */
  orgs?: RecommendationOrg[];
};
type RecommendationOrg = {
  orgId: string;
  status: "open" | "dismissed" | "completed";
  affectedDevices: number;
};
type Summary = {
  total: number;
  open: number;
  completed: number;
  dismissed: number;
  criticalAndHigh: number;
  /** `null`: no device has a posture reading at all. */
  noDataDevices?: number | null;
  /** Per category, also for one with nothing to recommend. */
  noData?: Array<{ category: string; devices: number }>;
};
type Pagination = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
};
const priorityBadge: Record<string, string> = {
  critical: SEVERITY_CHIP.critical,
  high: SEVERITY_CHIP.high,
  medium: SEVERITY_CHIP.medium,
  low: SEVERITY_CHIP.low,
};
const statusBadge: Record<string, string> = {
  open: "bg-primary/15 text-primary-ink border-primary/30",
  completed: "bg-success/15 text-success-ink border-success/30",
  dismissed: "bg-muted text-foreground/70 dark:text-muted-foreground border-border",
};
const impactColor: Record<string, string> = {
  high: "text-destructive-ink",
  medium: "text-warning-ink",
  low: "text-primary-ink",
};
const ADDRESS_KEYS = ["page"] as const;
const PAGE_SIZE = 50;
const PAGE_SIZES = [PAGE_SIZE] as const;
const ACTION_DONE = { complete: "completeDone", dismiss: "dismissDone", reopen: "reopenDone" } as const;
type RecommendationsAnswer = { listKey: string; page: number; recs: Recommendation[]; pagination: Pagination | null; summary: Summary | null };
export default function RecommendationsPage() {
  usePageHistory();
  const { t } = useTranslation("security");
  const [address, setAddress] = useAddressKeys(ADDRESS_KEYS);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const categoryLabels: Record<string, string> = {
    antivirus: t("securityRecommendationsPage.antivirus"),
    firewall: t("securityRecommendationsPage.firewall"),
    encryption: t("securityRecommendationsPage.encryption"),
    password_policy: t("securityRecommendationsPage.passwordPolicy"),
    admin_accounts: t("securityRecommendationsPage.adminAccounts"),
    patch_compliance: t("securityRecommendationsPage.patchCompliance"),
    vulnerability_management: t("securityRecommendationsPage.vulnMgmt"),
  };
  const supports = useMemo(() => recommendationFilterSupports(t), [t]);
  const filterFields = useMemo(() => recommendationFilterFields(t), [t]);
  const quickFilters = useMemo(() => recommendationQuickFilters(t), [t]);
  const filterState = useListFilterHash({ ...RECOMMENDATIONS_LINK, supports });
  const { filter, held, ready } = filterState;
  // Another filter is another list, and it starts at page 1.
  const firstPage = <A extends unknown[]>(change: (...args: A) => void) => (...args: A) => {
    change(...args);
    setAddress({ page: "" });
  };
  const barState = {
    ...filterState,
    setFilter: firstPage(filterState.setFilter),
    clearFilters: firstPage(filterState.clearFilters),
  };
  const linkLabels: Record<RecommendationLink, string> = {
    unprotected: t("securityRecommendationsPage.links.unprotected"),
    activeThreats: t("securityRecommendationsPage.links.activeThreats"),
    firewallOff: t("securityRecommendationsPage.links.firewallOff"),
    unencrypted: t("securityRecommendationsPage.links.unencrypted"),
    partlyEncrypted: t("securityRecommendationsPage.links.partlyEncrypted"),
    passwordsNonCompliant: t("securityRecommendationsPage.links.passwordsNonCompliant"),
    manyAdmins: t("securityRecommendationsPage.links.manyAdmins"),
    adminAccounts: t("securityRecommendationsPage.links.adminAccounts"),
    defaultAccounts: t("securityRecommendationsPage.links.defaultAccounts"),
    criticalPatches: t("securityRecommendationsPage.links.criticalPatches"),
    configurationPolicies: t("pages:titles.configurationPolicies"),
  };
  const linkTo = (link: RecommendationLink) => (
    <a key={link} href={RECOMMENDATION_LINKS[link]} onClick={(event) => claimSamePageHashClick(event)} className="text-primary hover:underline">
      {linkLabels[link]}
    </a>
  );
  // Refetch when the header switcher changes org (#9642); fetchWithAuth reads
  // the selected org at call time.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const filters = recommendationParams(held ? null : filter);
  const filtered = filters.size > 0;
  const listKey = `${currentOrgId ?? ""}|${filters}`;
  const page = pageFrom(address.page);
  const goToPage = (next: number) => setAddress({ page: next > 1 ? String(next) : "" });
  // The summary counts the organization's whole list, so it stays while another filter is read.
  const lastSummary = useRef<{ orgId: string | null; summary: Summary | null }>({ orgId: null, summary: null });
  // Nothing is asked for before the address is read, nor for a filter that cannot be sent.
  const latest = useListRead(ready && !held ? `${listKey}|${page}` : null, async (_key, signal) => {
    const params = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
    filters.forEach((value, name) => params.set(name, value));
    const json = await readBody<{ data?: Recommendation[]; pagination?: Pagination; summary?: Summary }>(
      await fetchWithAuth(`/security/recommendations?${params}`, { signal }),
    );
    if (!Array.isArray(json.data))
      throw new Error("[RecommendationsPage] the answer holds no list");
    if (!signal.aborted) lastSummary.current = { orgId: currentOrgId, summary: json.summary ?? null };
    return { listKey, page, recs: json.data, pagination: json.pagination ?? null, summary: json.summary ?? null };
  }, { keepOnFailure: (data) => data.recs.length > 0 });
  // The rows of another page stay until the answer, so that the page keeps its height. Those of another filter or organization do not.
  // Reading the present page once more is no wait for other rows: the list and its pager stay as they are.
  const answer = latest.data !== null && (held || latest.data.listKey !== listKey)
    ? { ...latest, data: null, busy: false }
    : { ...latest, busy: latest.busy && latest.data?.page !== page };
  const { read, totalPages, known } = useListPaging(answer, {
    listKey,
    page,
    goToPage,
    rowsOf: (page: RecommendationsAnswer) => page.recs.length,
    pagesOf: (page: RecommendationsAnswer) => page.pagination?.totalPages ?? 1,
  });
  const { data, error, loading, reload: reloadList } = read;
  const total = known?.pagination?.total ?? null;
  // The answer's own count of critical and high holds completed and dismissed
  // ones too, so the open ones are counted from their list.
  const urgent = useRead(ready ? `${currentOrgId ?? ""}|open-urgent` : null, async (_key, signal) => {
    const json = await readBody<{ data?: Recommendation[] }>(
      await fetchWithAuth("/security/recommendations?status=open&limit=100", { signal }),
    );
    if (!Array.isArray(json.data)) throw new Error("[RecommendationsPage] the answer holds no list");
    return json.data.filter((rec) => rec.priority === "critical" || rec.priority === "high").length;
  });
  const reloadUrgent = urgent.reload;
  const reload = () => {
    reloadList();
    reloadUrgent();
  };
  const recs = data?.recs ?? [];
  const summary = data
    ? data.summary
    : (loading || held) && lastSummary.current.orgId === currentOrgId
      ? lastSummary.current.summary
      : null;
  // A card that leaves the list hands the focus to the one that took its place.
  const listRef = useRef<HTMLDivElement>(null);
  useListFocus(listRef, t("securityRecommendationsPage.securityRecommendations"));
  // The pager goes when the list shrinks to one page, pressed or not: the heading then takes its focus.
  const pageRef = useRef<HTMLDivElement>(null);
  const keepPagerFocus = useFocusAfterAction(pageRef);
  const { can } = usePermissions();
  // What POST /security/recommendations/:id/{complete,dismiss,reopen} asks for.
  const canAct = can("devices", "write");
  const organizations = useOrgStore((s) => s.organizations);
  const orgName = (orgId: string) =>
    organizations.find((o) => o.id === orgId)?.name ?? orgId.slice(0, 8);

  // The organization's row in a card takes one action at a time: until the answer, and
  // after it ("sent") until the list is read again and shows what was done.
  const [waiting, setWaiting] = useState<ReadonlyMap<string, "sending" | "sent">>(new Map());
  const waitKey = (id: string, orgId: string) => `${id}|${orgId}`;
  useEffect(() => {
    setWaiting((rows) => new Map([...rows].filter(([, state]) => state === "sending")));
  }, [data, error]);

  // Always acts on ONE explicit org — the row's — never "all orgs". In the
  // All-organizations view there is no ambient org, so the API 400s without it.
  const handleAction = async (
    { id, title }: Recommendation,
    orgId: string,
    action: "complete" | "dismiss" | "reopen",
  ) => {
    const key = waitKey(id, orgId);
    if (waiting.has(key)) return;
    setWaiting((rows) => new Map(rows).set(key, "sending"));
    let done = false;
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/security/recommendations/${id}/${action}`, {
            method: "POST",
            orgIdOverride: orgId,
          }),
        errorFallback: t("securityRecommendationsPage.actionFailed"),
        successMessage: t(/* i18n-dynamic */ `securityRecommendationsPage.${ACTION_DONE[action]}`, { title, org: orgName(orgId) }),
      });
      done = true;
    } catch (err) {
      // runAction already toasted the failure (#2472: it must be visible even
      // though the list is read again below); 401 is the auth redirect's.
      handleActionError(err, t("securityRecommendationsPage.actionFailed"));
      console.error(`[RecommendationsPage] ${action} error:`, err);
    }
    setWaiting((rows) => {
      const next = new Map(rows);
      if (done) next.set(key, "sent");
      else next.delete(key);
      return next;
    });
    reload();
  };
  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  // A 403 is terminal for this user — a retry hits the same permission gate. Stop
  // before the summary tiles, which have nothing to count. (#2472)
  if (error?.kind === "forbidden") {
    return (
      <div className="space-y-6">
        <SecurityPageHeader
          title={t("securityRecommendationsPage.securityRecommendations")}
          subtitle={t(
            "securityRecommendationsPage.prioritizedRemediationGuidance",
          )}
        />
        <AccessDenied testId="security-recommendations-denied" />
      </div>
    );
  }
  // `null`: no device has a posture reading, so zeros would say that all is well.
  const notMeasured = summary?.noDataDevices === null;
  const counts = notMeasured ? null : summary;
  const stat = (value: number | null | undefined) => (value == null ? "—" : formatNumber(value));
  const { clearFilters } = barState;
  /** The list under one status and no other filter: what a tile counts. */
  const listHref = (status: string) =>
    counts ? addressWithKeys("/security/recommendations", { priority: "", category: "", status, page: "" }) : undefined;
  return (
    <div ref={pageRef} className="space-y-6" data-testid="recommendations-page">
      <SecurityPageHeader
        title={t("securityRecommendationsPage.securityRecommendations")}
        subtitle={t(
          "securityRecommendationsPage.prioritizedRemediationGuidance",
        )}
        loading={loading}
        onRefresh={reload}
      />

      <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-5">
        <SecurityStatCard
          icon={Sparkles}
          label={t("securityRecommendationsPage.total")}
          value={stat(counts?.total)}
          href={listHref("")}
        />
        <SecurityStatCard
          icon={Lightbulb}
          label={t("securityRecommendationsPage.open")}
          value={stat(counts?.open)}
          href={listHref("open")}
          variant={counts ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={Sparkles}
          label={t("securityRecommendationsPage.criticalHigh")}
          value={stat(counts ? urgent.data : null)}
          variant={counts ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={Check}
          label={t("securityRecommendationsPage.completed")}
          value={stat(counts?.completed)}
          href={listHref("completed")}
          variant={counts ? "success" : "default"}
        />
        <SecurityStatCard
          icon={CircleDashed}
          label={t("securityRecommendationsPage.noDataDevices")}
          testId="recommendations-stat-no-data"
          value={stat(counts?.noDataDevices)}
        />
      </div>

      {(counts?.noData ?? []).length > 0 && (
        <p className="text-sm text-muted-foreground" data-testid="recommendations-no-data">
          {t("securityRecommendationsPage.noDataByCategory", {
            list: counts!.noData!
              .map(({ category, devices }) => `${categoryLabels[category] ?? category}: ${formatNumber(devices)}`)
              .join(", "),
          })}
        </p>
      )}

      <FilterBar
        state={barState}
        fields={filterFields}
        quickFilters={quickFilters}
        supports={supports}
        // The endpoint takes one flat list of conditions.
        advanced={false}
        testId="recommendations-filter"
      />

      <p className="text-sm text-muted-foreground">
        {t("securityRecommendationsPage.reopensOnReading")}
      </p>
      <p className="text-sm text-muted-foreground" data-testid="recommendations-links-differ">
        {t("securityRecommendationsPage.linksDiffer")}
      </p>

      <div ref={listRef}>
      <StateRegion label={t("securityRecommendationsPage.securityRecommendations")}>
        {data !== null && !error && urgent.error && (
          <ReadFailed
            message={t("securityRecommendationsPage.urgentCountFailed")}
            onRetry={reload}
            retrying={urgent.loading}
            testId="recommendations-urgent-error"
          />
        )}
        {data !== null && error && (
          <ReadFailed
            variant="warning"
            message={t("common:stateParts.error.refreshFailed")}
            onRetry={reload}
            retrying={loading}
            testId="recommendations-stale"
            retryTestId="recommendations-stale-retry"
          />
        )}
        {held ? (
          <UnreadableFilterState onClear={clearFilters} testId="recommendations-held" />
        ) : data === null && error ? (
          <LoadErrorState
            error={error}
            onRetry={reload}
            title={t("securityRecommendationsPage.loadFailed")}
            testId="recommendations-error"
          />
        ) : data === null ? (
          <LoadingState layout="cards" testId="recommendations-loading" />
        ) : notMeasured ? (
          <EmptyState
            title={t("securityRecommendationsPage.notMeasuredTitle")}
            description={t("securityRecommendationsPage.notMeasuredDescription")}
            testId="recommendations-not-measured"
          />
        ) : recs.length === 0 && filtered ? (
          <NoMatchState object={t('common:stateParts.objects.recommendations')} onClearFilters={clearFilters} testId="recommendations-no-match" />
        ) : recs.length === 0 ? (
          <EmptyState
            title={t("securityRecommendationsPage.nothingToFixTitle")}
            description={t("securityRecommendationsPage.nothingToFixDescription")}
            testId="recommendations-none"
          />
        ) : (
          <div
            className={cn("grid gap-4 transition-opacity lg:grid-cols-2", read.busy && "opacity-60")}
            data-testid="recommendations-list"
            aria-busy={read.busy || undefined}
          >
        {
          recs.map((rec) => {
            const isExpanded = expandedIds.has(rec.id);
            return (
              <div
                key={rec.id}
                data-testid={`recommendation-card-${rec.id}`}
                data-focus-row={rec.id}
                className="rounded-lg border bg-card p-4 shadow-xs"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 mb-1">
                      <span
                        className={cn(
                          "inline-flex rounded-full border px-2 py-0.5 chart-legend-xs font-semibold uppercase",
                          priorityBadge[rec.priority],
                        )}
                      >
                        {severityLabel(rec.priority, t)}
                      </span>
                      <span
                        className={cn(
                          "inline-flex rounded-full border px-2 py-0.5 chart-legend-xs font-semibold",
                          statusBadge[rec.status],
                        )}
                      >
                        {recommendationStatusLabel(rec.status, t)}
                      </span>
                      <span className="rounded-full bg-muted px-2 py-0.5 chart-legend-xs font-medium text-muted-foreground">
                        {categoryLabels[rec.category] ?? rec.category}
                      </span>
                    </div>
                    {/* Takes the focus for its card: on a button, one more Enter would act on the next recommendation. */}
                    <p className="text-sm font-medium" tabIndex={-1} data-focus-first="">{rec.title}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {rec.description}
                    </p>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
                  <span
                    className={impactColor[rec.impact]}
                  >
                    {t("securityRecommendationsPage.impact", {
                      value: severityLabel(rec.impact, t),
                    })}
                  </span>
                  <span>
                    {t("securityRecommendationsPage.effort", {
                      value: severityLabel(rec.effort, t),
                    })}
                  </span>
                  <span>
                    {t("securityRecommendationsPage.devices", {
                      value: rec.affectedDevices,
                    })}
                  </span>
                  {(rec.noDataDevices ?? 0) > 0 && (
                    <span data-testid={`recommendation-no-data-${rec.id}`}>
                      {t("securityRecommendationsPage.noData", {
                        value: rec.noDataDevices,
                      })}
                    </span>
                  )}
                </div>

                {rec.category === "vulnerability_management" && (
                  <p className="mt-2 text-xs text-muted-foreground">{t("securityRecommendationsPage.mixedCauses")}</p>
                )}

                <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs" data-testid={`recommendation-links-${rec.id}`}>
                  {categoryLinks(rec.category).map(linkTo)}
                  {securityPartPage(rec.category) && (
                    <a href={securityPartPage(rec.category)} onClick={(event) => claimSamePageHashClick(event)} className="text-primary hover:underline">
                      {t("securityRecommendationsPage.openPage", { page: categoryLabels[rec.category] ?? rec.category })}
                    </a>
                  )}
                </div>

                {rec.steps.length > 0 && (
                  <div className="mt-3">
                    <button
                      type="button"
                      onClick={() => toggleExpand(rec.id)}
                      className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                    >
                      {isExpanded ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                      {isExpanded
                        ? t("securityRecommendationsPage.hideSteps")
                        : t("securityRecommendationsPage.remediationSteps", {
                            count: rec.steps.length,
                          })}
                    </button>
                    {isExpanded && (
                      <ol className="mt-2 ml-4 list-decimal space-y-1 text-xs text-muted-foreground">
                        {rec.steps.map((step, i) => {
                          const link = stepLink(rec.id, i);
                          return <li key={i}>{step}{link && <> {linkTo(link)}</>}</li>;
                        })}
                      </ol>
                    )}
                  </div>
                )}

                {(rec.orgs ?? []).length > 1 && (
                  <p className="mt-3 text-xs text-muted-foreground">
                    {t("securityRecommendationsPage.affectsOrgs", {
                      count: rec.orgs!.length,
                    })}
                  </p>
                )}
                {(rec.orgs ?? []).map((o) => {
                  const showsOrg = (rec.orgs ?? []).length > 1 || !currentOrgId;
                  const named = (action: string) =>
                    showsOrg
                      ? t("securityRecommendationsPage.actionNamedOrg", { action, title: rec.title, org: orgName(o.orgId) })
                      : t("securityRecommendationsPage.actionNamed", { action, title: rec.title });
                  const busy = waiting.has(waitKey(rec.id, o.orgId)) || undefined;
                  return (
                  <div
                    key={o.orgId}
                    className="mt-2 flex flex-wrap items-center gap-2"
                  >
                    {showsOrg && (
                      <span className="text-xs font-medium">
                        {orgName(o.orgId)} · {recommendationStatusLabel(o.status, t)}
                      </span>
                    )}
                    {!canAct ? null : o.status !== "open" ? (
                      <button
                        type="button"
                        onClick={() => handleAction(rec, o.orgId, "reopen")}
                        // Not `disabled`: the button keeps its focus.
                        aria-disabled={busy}
                        aria-label={named(t("securityRecommendationsPage.reopen"))}
                        className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                      >
                        {t("securityRecommendationsPage.reopen")}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => handleAction(rec, o.orgId, "complete")}
                          // Not `disabled`: the button keeps its focus.
                          aria-disabled={busy}
                          aria-label={named(t("securityRecommendationsPage.markComplete"))}
                          className="inline-flex items-center gap-1 rounded-md border bg-success/10 px-2.5 py-1 text-xs font-medium text-success-ink hover:bg-success/20 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                        >
                          <Check className="h-3 w-3" />
                          {t("securityRecommendationsPage.markComplete")}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleAction(rec, o.orgId, "dismiss")}
                          // Not `disabled`: the button keeps its focus.
                          aria-disabled={busy}
                          aria-label={named(t("securityRecommendationsPage.dismiss"))}
                          className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                        >
                          <X className="h-3 w-3" />
                          {t("securityRecommendationsPage.dismiss")}
                        </button>
                      </>
                    )}
                  </div>
                  );
                })}
              </div>
            );
          })
        }
      </div>
        )}
      </StateRegion>
      </div>

      {totalPages > 1 && total !== null && (
        // The click as well: a press ends the watch, and a button that has the focus gets none.
        <div onFocus={keepPagerFocus} onClick={keepPagerFocus}>
        <ListPager
          page={page}
          pageSize={PAGE_SIZE}
          total={total}
          pageRowCount={recs.length}
          // As in every list, the range is the one of the page asked for; one that could not be read has none.
          rowsShown={data !== null || loading}
          onPageChange={goToPage}
          onPageSizeChange={() => {}}
          pageSizes={PAGE_SIZES}
          busy={read.busy || (data === null && loading)}
          testId="recommendations-pager"
        />
        </div>
      )}
    </div>
  );
}
