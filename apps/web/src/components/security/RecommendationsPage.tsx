import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Lightbulb,
  Loader2,
  Sparkles,
  X,
} from "lucide-react";
import { cn, formatNumber, friendlyFetchError } from "@/lib/utils";
import { errorKindOf, throwIfNotOk, type LoadErrorKind } from "@/lib/httpError";
import { fetchWithAuth } from "@/stores/auth";
import { useOrgStore } from "@/stores/orgStore";
import { runAction, handleActionError } from "@/lib/runAction";
import AccessDenied from "../shared/AccessDenied";
import { FilterSelect } from "../shared/FilterSelect";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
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
  critical: "bg-red-500/15 text-red-700 border-red-500/30",
  high: "bg-orange-500/15 text-orange-700 border-orange-500/30",
  medium: "bg-yellow-500/15 text-yellow-800 border-yellow-500/30",
  low: "bg-blue-500/15 text-blue-700 border-blue-500/30",
};
const statusBadge: Record<string, string> = {
  open: "bg-blue-500/15 text-blue-700 border-blue-500/30",
  completed: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30",
  dismissed: "bg-slate-500/15 text-slate-700 border-slate-500/30",
};
const impactColor: Record<string, string> = {
  high: "text-red-600",
  medium: "text-amber-600",
  low: "text-blue-600",
};
export default function RecommendationsPage() {
  const { t } = useTranslation("security");
  const [recs, setRecs] = useState<Recommendation[]>([]);
  const [summary, setSummary] = useState<Summary>({
    total: 0,
    open: 0,
    completed: 0,
    dismissed: 0,
    criticalAndHigh: 0,
  });
  const [pagination, setPagination] = useState<Pagination>({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [errorKind, setErrorKind] = useState<LoadErrorKind>("none");
  const [priorityFilter, setPriorityFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const abortRef = useRef<AbortController | null>(null);
  const categoryLabels: Record<string, string> = {
    antivirus: t("securityRecommendationsPage.antivirus"),
    firewall: t("securityRecommendationsPage.firewall"),
    encryption: t("securityRecommendationsPage.encryption"),
    password_policy: t("securityRecommendationsPage.passwordPolicy"),
    admin_accounts: t("securityRecommendationsPage.adminAccounts"),
    patch_compliance: t("securityRecommendationsPage.patchCompliance"),
    vulnerability_management: t("securityRecommendationsPage.vulnMgmt"),
  };
  // Refetch when the header switcher changes org (#9642); fetchWithAuth reads
  // the selected org at call time.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const fetchData = useCallback(
    async (page = 1) => {
      setError(undefined);
      setErrorKind("none");
      setLoading(true);
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const params = new URLSearchParams({ page: String(page), limit: "50" });
        if (priorityFilter) params.set("priority", priorityFilter);
        if (categoryFilter) params.set("category", categoryFilter);
        if (statusFilter) params.set("status", statusFilter);
        const res = await fetchWithAuth(`/security/recommendations?${params}`, {
          signal: controller.signal,
        });
        // HttpError (not a bare Error) so a 403 survives the throw and the render
        // can tell "you may not see this" from "this broke, try again" (#2472).
        throwIfNotOk(res);
        const json = await res.json();
        if (!Array.isArray(json.data))
          throw new Error(
            t("securityRecommendationsPage.invalidResponseFromServer"),
          );
        setRecs(json.data);
        if (json.pagination) setPagination(json.pagination);
        if (json.summary) setSummary(json.summary);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        console.error("[RecommendationsPage] fetch error:", err);
        const kind = errorKindOf(err);
        setErrorKind(kind);
        // 'denied' renders AccessDenied, which supplies its own copy.
        if (kind === "other") setError(friendlyFetchError(err));
      } finally {
        setLoading(false);
      }
    },
    [priorityFilter, categoryFilter, statusFilter, currentOrgId],
  );
  useEffect(() => {
    fetchData();
    return () => abortRef.current?.abort();
  }, [fetchData]);
  const organizations = useOrgStore((s) => s.organizations);
  const orgName = (orgId: string) =>
    organizations.find((o) => o.id === orgId)?.name ?? orgId.slice(0, 8);

  // Always acts on ONE explicit org — the row's — never "all orgs". In the
  // All-organizations view there is no ambient org, so the API 400s without it.
  const handleAction = async (
    id: string,
    orgId: string,
    action: "complete" | "dismiss" | "reopen",
  ) => {
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/security/recommendations/${id}/${action}`, {
            method: "POST",
            orgIdOverride: orgId,
          }),
        errorFallback: t("securityRecommendationsPage.actionFailed"),
      });
    } catch (err) {
      // runAction already toasted the failure (#2472: it must be visible even
      // though the refetch below clears `error`); 401 is the auth redirect's.
      handleActionError(err, t("securityRecommendationsPage.actionFailed"));
      console.error(`[RecommendationsPage] ${action} error:`, err);
    }
    fetchData(pagination.page);
  };
  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  if (loading && recs.length === 0) {
    return (
      <div className="space-y-6">
        <SecurityPageHeader
          title={t("securityRecommendationsPage.securityRecommendations")}
          subtitle={t(
            "securityRecommendationsPage.prioritizedRemediationGuidance",
          )}
        />
        <div className="flex items-center justify-center py-20">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </div>
    );
  }
  // A 403 is terminal for this user — a retry hits the same permission gate. Stop
  // before the summary tiles: falling through would paint the zeroed `summary`
  // default and tell someone who may not see the data that 0 recommendations
  // are open. Fabricated zeros are worse than an error. (#2472)
  if (errorKind === "denied") {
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
  // On a 500/network failure (errorKind "other") the summary is still the zeroed
  // initial state — show an em dash instead of fabricated zeros. A genuinely
  // empty 200 tenant keeps its real 0s. Mirrors AntivirusPage (#2485).
  const hasData = errorKind !== "other";
  const stat = (value: number) => (hasData ? formatNumber(value) : "—");
  return (
    <div className="space-y-6" data-testid="recommendations-page">
      <SecurityPageHeader
        title={t("securityRecommendationsPage.securityRecommendations")}
        subtitle={t(
          "securityRecommendationsPage.prioritizedRemediationGuidance",
        )}
        loading={loading}
        onRefresh={() => fetchData(pagination.page)}
      />

      <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-5">
        <SecurityStatCard
          icon={Sparkles}
          label={t("securityRecommendationsPage.total")}
          value={stat(summary.total)}
        />
        <SecurityStatCard
          icon={Lightbulb}
          label={t("securityRecommendationsPage.open")}
          value={stat(summary.open)}
          variant={hasData ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={Sparkles}
          label={t("securityRecommendationsPage.criticalHigh")}
          value={stat(summary.criticalAndHigh)}
          variant={hasData ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={Check}
          label={t("securityRecommendationsPage.completed")}
          value={stat(summary.completed)}
          variant={hasData ? "success" : "default"}
        />
        <SecurityStatCard
          icon={CircleDashed}
          label={t("securityRecommendationsPage.noDataDevices")}
          testId="recommendations-stat-no-data"
          value={summary.noDataDevices == null ? "—" : stat(summary.noDataDevices)}
        />
      </div>

      {hasData && (summary.noData ?? []).length > 0 && (
        <p className="text-sm text-muted-foreground" data-testid="recommendations-no-data">
          {t("securityRecommendationsPage.noDataByCategory", {
            list: summary.noData!
              .map(({ category, devices }) => `${categoryLabels[category] ?? category}: ${formatNumber(devices)}`)
              .join(", "),
          })}
        </p>
      )}

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-center">
          <p className="text-sm text-destructive">{error}</p>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <FilterSelect
          label={t("securityRecommendationsPage.priorityFilterLabel")}
          value={priorityFilter}
          onChange={(e) => setPriorityFilter(e.target.value)}
          className="h-10"
        >
          <option value="">
            {t("securityRecommendationsPage.allPriorities")}
          </option>
          <option value="critical">
            {t("securityRecommendationsPage.critical")}
          </option>
          <option value="high">{t("securityRecommendationsPage.high")}</option>
          <option value="medium">
            {t("securityRecommendationsPage.medium")}
          </option>
          <option value="low">{t("securityRecommendationsPage.low")}</option>
        </FilterSelect>
        <FilterSelect
          label={t("securityRecommendationsPage.categoryFilterLabel")}
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="h-10"
        >
          <option value="">
            {t("securityRecommendationsPage.allCategories")}
          </option>
          <option value="antivirus">
            {t("securityRecommendationsPage.antivirus")}
          </option>
          <option value="firewall">
            {t("securityRecommendationsPage.firewall")}
          </option>
          <option value="encryption">
            {t("securityRecommendationsPage.encryption")}
          </option>
          <option value="password_policy">
            {t("securityRecommendationsPage.passwordPolicy")}
          </option>
          <option value="admin_accounts">
            {t("securityRecommendationsPage.adminAccounts")}
          </option>
          <option value="patch_compliance">
            {t("securityRecommendationsPage.patchCompliance")}
          </option>
          <option value="vulnerability_management">
            {t("securityRecommendationsPage.vulnMgmt")}
          </option>
        </FilterSelect>
        <FilterSelect
          label={t("securityRecommendationsPage.statusFilterLabel")}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="h-10"
        >
          <option value="">
            {t("securityRecommendationsPage.allStatuses")}
          </option>
          <option value="open">{t("securityRecommendationsPage.open")}</option>
          <option value="completed">
            {t("securityRecommendationsPage.completed")}
          </option>
          <option value="dismissed">
            {t("securityRecommendationsPage.dismissed")}
          </option>
        </FilterSelect>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {recs.length === 0 ? (
          <div className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground lg:col-span-2">
            {t("securityRecommendationsPage.noRecommendationsMatchYourFilters")}
          </div>
        ) : (
          recs.map((rec) => {
            const isExpanded = expandedIds.has(rec.id);
            return (
              <div
                key={rec.id}
                data-testid={`recommendation-card-${rec.id}`}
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
                        {rec.priority}
                      </span>
                      <span
                        className={cn(
                          "inline-flex rounded-full border px-2 py-0.5 chart-legend-xs font-semibold",
                          statusBadge[rec.status],
                        )}
                      >
                        {rec.status}
                      </span>
                      <span className="rounded-full bg-muted px-2 py-0.5 chart-legend-xs font-medium text-muted-foreground">
                        {categoryLabels[rec.category] ?? rec.category}
                      </span>
                    </div>
                    <p className="text-sm font-medium">{rec.title}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {rec.description}
                    </p>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
                  <span
                    className={cn("capitalize", impactColor[rec.impact])}
                  >
                    {t("securityRecommendationsPage.impact", {
                      value: rec.impact,
                    })}
                  </span>
                  <span className="capitalize">
                    {t("securityRecommendationsPage.effort", {
                      value: rec.effort,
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
                        {rec.steps.map((step, i) => (
                          <li key={i}>{step}</li>
                        ))}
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
                {(rec.orgs ?? []).map((o) => (
                  <div
                    key={o.orgId}
                    className="mt-2 flex flex-wrap items-center gap-2"
                  >
                    {(rec.orgs ?? []).length > 1 && (
                      <span className="text-xs font-medium">
                        {orgName(o.orgId)} · {t(/* i18n-dynamic */ `securityRecommendationsPage.${o.status}`)}
                      </span>
                    )}
                    {o.status !== "open" ? (
                      <button
                        type="button"
                        onClick={() => handleAction(rec.id, o.orgId, "reopen")}
                        className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted"
                      >
                        {t("securityRecommendationsPage.reopen")}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => handleAction(rec.id, o.orgId, "complete")}
                          className="inline-flex items-center gap-1 rounded-md border bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-500/20"
                        >
                          <Check className="h-3 w-3" />
                          {t("securityRecommendationsPage.markComplete")}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleAction(rec.id, o.orgId, "dismiss")}
                          className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted"
                        >
                          <X className="h-3 w-3" />
                          {t("securityRecommendationsPage.dismiss")}
                        </button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            );
          })
        )}
      </div>

      {pagination.totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t("securityRecommendationsPage.pageOf", {
              page: pagination.page,
              totalPages: pagination.totalPages,
            })}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={pagination.page <= 1}
              onClick={() => fetchData(pagination.page - 1)}
              className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {t("securityRecommendationsPage.previous")}
            </button>
            <button
              type="button"
              disabled={pagination.page >= pagination.totalPages}
              onClick={() => fetchData(pagination.page + 1)}
              className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {t("securityRecommendationsPage.next")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
