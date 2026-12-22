import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useState, useEffect, useCallback, useMemo } from "react";
import {
  RefreshCw,
  Loader2,
  BrainCircuit,
  Shield,
  BarChart3,
  CheckCircle2,
  Gauge,
  AlertTriangle,
  Search,
} from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import AccessDenied from "../shared/AccessDenied";
import { TierOverviewMatrix } from "./TierOverviewMatrix";
import { ToolExecutionAnalytics } from "./ToolExecutionAnalytics";
import { ApprovalHistoryFeed } from "./ApprovalHistoryFeed";
import { RateLimitStatus } from "./RateLimitStatus";
import { RejectionDenialLog } from "./RejectionDenialLog";
import { ScriptProposalsPanel } from "./ScriptProposalsPanel";
import type { ScriptProposalsMetrics } from "./ScriptProposalsPanel";
import { ToolDiscoveryPanel } from "./ToolDiscoveryPanel";
import { useHashTab } from "@/lib/useHashState";
import { formatTime } from "@/lib/dateTimeFormat";
type TimeRange = "24h" | "7d" | "30d";
interface ToolExecSummary {
  total: number;
  byStatus: Record<string, number>;
  byTool: Array<{
    toolName: string;
    count: number;
    avgDurationMs: number | null;
    successRate: number;
  }>;
}
interface TimeSeriesPoint {
  date: string;
  completed: number;
  failed: number;
  rejected: number;
  /** Platform refusals (#10411); absent from an API that predates it. */
  refused?: number;
}
export interface ToolExecution {
  id: string;
  sessionId: string;
  toolName: string;
  status: string;
  toolInput: unknown;
  approvedBy: string | null;
  approvedAt: string | null;
  durationMs: number | null;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
  intentId: string | null;
  tempPasswordState: "available" | "revealed" | "expired" | null;
}
export interface SecurityEvent {
  id: string;
  timestamp: string;
  actorType: string;
  actorEmail: string | null;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  result: string | null;
  errorMessage: string | null;
  details: unknown;
}
export interface ToolExecData {
  summary: ToolExecSummary;
  timeSeries: TimeSeriesPoint[];
  executions: ToolExecution[];
}
type Tab = "guardrails" | "analytics" | "approvals" | "rate-limits" | "denials" | "proposals" | "discovery";
const TABS: Array<{
  id: Tab;
  labelKey: string;
  icon: typeof Shield;
}> = [
  {
    id: "guardrails",
    labelKey: "aiRiskAiRiskDashboard.guardrails",
    icon: Shield,
  },
  {
    id: "analytics",
    labelKey: "aiRiskAiRiskDashboard.analytics",
    icon: BarChart3,
  },
  {
    id: "approvals",
    labelKey: "aiRiskAiRiskDashboard.approvals",
    icon: CheckCircle2,
  },
  {
    id: "rate-limits",
    labelKey: "aiRiskAiRiskDashboard.rateLimits",
    icon: Gauge,
  },
  {
    id: "denials",
    labelKey: "aiRiskAiRiskDashboard.denials",
    icon: AlertTriangle,
  },
  {
    id: "proposals",
    labelKey: "aiRiskAiRiskDashboard.proposals",
    icon: BrainCircuit,
  },
  {
    id: "discovery",
    labelKey: "aiRiskAiRiskDashboard.discovery",
    icon: Search,
  },
];
const TAB_IDS: readonly Tab[] = TABS.map((tab) => tab.id);
const TIME_RANGES: {
  labelKey: string;
  value: TimeRange;
}[] = [
  { labelKey: "aiRiskAiRiskDashboard.value24h", value: "24h" },
  { labelKey: "aiRiskAiRiskDashboard.value7d", value: "7d" },
  { labelKey: "aiRiskAiRiskDashboard.value30d", value: "30d" },
];
function getSinceDate(range: TimeRange): string {
  const ms = { "24h": 86400000, "7d": 604800000, "30d": 2592000000 }[range];
  return new Date(Date.now() - ms).toISOString();
}
export default function AiRiskDashboard() {
  const { t } = useTranslation("security");
  // The selected tab lives in the URL hash (`#discovery`, ...); an empty or
  // unknown hash keeps the guardrails default.
  const [activeTab, setActiveTab] = useHashTab<Tab>(TAB_IDS, "guardrails");
  const selectTab = (tab: Tab) => {
    window.location.hash = tab;
    setActiveTab(tab);
  };
  const [timeRange, setTimeRange] = useState<TimeRange>("7d");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [execData, setExecData] = useState<ToolExecData | null>(null);
  const [securityEvents, setSecurityEvents] = useState<SecurityEvent[]>([]);
  const [scriptMetrics, setScriptMetrics] = useState<ScriptProposalsMetrics | null>(null);
  // #6498 (G4-7): every admin read below requires organizations:read. A 403 is
  // a permission answer, not a transient failure, so it gets its own state
  // instead of empty tables plus a "data may be incomplete" retry banner.
  const [accessDenied, setAccessDenied] = useState(false);
  const needsData = activeTab !== "guardrails" && activeTab !== "rate-limits";
  // The discovery tab loads its own report (ToolDiscoveryPanel) and shows its
  // own loading, error and access states. The dashboard-wide reads below still
  // run on mount (they preload the other tabs), but their results, errors,
  // spinner and "Updated" time are not shown on it, and its Refresh reloads
  // only the panel.
  const usesDashboardReads = needsData && activeTab !== "discovery";
  // Bumped by Refresh so the discovery panel reloads with a fresh window.
  const [refreshCount, setRefreshCount] = useState(0);
  const discoverySince = useMemo(() => getSinceDate(timeRange), [timeRange, refreshCount]);
  const refresh = () => {
    if (!usesDashboardReads) {
      setRefreshCount((n) => n + 1);
      return;
    }
    void fetchData();
  };
  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const since = getSinceDate(timeRange);
      const [execResult, secResult, scriptResult] = await Promise.allSettled([
        fetchWithAuth(`/ai/admin/tool-executions?since=${since}&limit=200`),
        fetchWithAuth(`/ai/admin/security-events?since=${since}&limit=100`),
        fetchWithAuth(`/ai/admin/script-proposals-metrics?since=${since}`),
      ]);
      // All three reads carry the same organizations:read gate, so a 403 on any
      // of them is the permission answer for the whole dashboard. Only claim
      // that when NOTHING ELSE failed, though: a 403 here next to a 500 or a
      // rejected fetch there would otherwise render "you lack permission" over
      // a real server/network fault and send whoever debugs it to RBAC.
      const results = [execResult, secResult, scriptResult];
      for (const r of results) {
        if (r.status === "rejected") console.error("[ai-risk] admin read failed", r.reason);
      }
      const failures = results.filter((r) => r.status !== "fulfilled" || !r.value.ok);
      const forbidden =
        failures.length > 0 &&
        failures.every((r) => r.status === "fulfilled" && r.value.status === 403);
      if (forbidden) {
        setAccessDenied(true);
        setExecData(null);
        setSecurityEvents([]);
        setScriptMetrics(null);
        return;
      }
      // A mixed outcome (some 403, some 5xx/rejected) falls through to the
      // ordinary error handling below, which surfaces a load failure rather
      // than a permission claim.
      setAccessDenied(false);
      if (execResult.status === "fulfilled" && execResult.value.ok) {
        setExecData(await execResult.value.json());
      } else {
        throw new Error(t("aiRiskAiRiskDashboard.failedToLoadToolExecutions"));
      }
      if (secResult.status === "fulfilled" && secResult.value.ok) {
        const secJson = await secResult.value.json();
        setSecurityEvents(secJson.data ?? []);
      } else {
        setSecurityEvents([]);
        setError(
          t("aiRiskAiRiskDashboard.securityEventsCouldNotBeLoadedDenialData"),
        );
      }
      if (scriptResult.status === "fulfilled" && scriptResult.value.ok) {
        const scriptJson = await scriptResult.value.json();
        setScriptMetrics(scriptJson.scriptProposals ?? null);
      } else {
        setScriptMetrics(null);
      }
      setLastUpdated(new Date());
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t("aiRiskAiRiskDashboard.failedToLoadData"),
      );
    } finally {
      setLoading(false);
    }
  }, [timeRange]);
  useEffect(() => {
    fetchData();
  }, [fetchData]);
  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <div className="rounded-lg border bg-primary/10 p-2">
            <BrainCircuit className="h-6 w-6 text-primary" />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">
              {t("aiRiskAiRiskDashboard.aiRiskEngine")}
            </h1>
            <p className="text-sm text-muted-foreground">
              {t(
                "aiRiskAiRiskDashboard.toolExecutionGuardrailsApprovalHistoryAndAnalytics",
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Time range — only show on data-driven tabs */}
          {needsData && (
            <div className="flex rounded-lg border bg-card">
              {TIME_RANGES.map((r) => (
                <button
                  key={r.value}
                  onClick={() => setTimeRange(r.value)}
                  className={`px-3 py-1.5 text-sm font-medium transition-colors ${
                    timeRange === r.value
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  } ${r.value === "24h" ? "rounded-l-lg" : ""} ${r.value === "30d" ? "rounded-r-lg" : ""}`}
                >
                  {t(/* i18n-dynamic */ r.labelKey)}
                </button>
              ))}
            </div>
          )}

          {needsData && (
            <button
              onClick={refresh}
              disabled={usesDashboardReads && loading}
              className="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              {usesDashboardReads && loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              {t("aiRiskAiRiskDashboard.refresh")}
            </button>
          )}

          {usesDashboardReads && lastUpdated && (
            <span className="text-xs text-muted-foreground">
              {t("aiRiskAiRiskDashboard.updated", {
                time: formatTime(lastUpdated),
              })}
            </span>
          )}
        </div>
      </div>

      {/* Tabs */}
      <div className="border-b">
        <nav
          className="-mb-px flex gap-1 overflow-x-auto"
          aria-label={t("aiRiskAiRiskDashboard.tabs")}
        >
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => selectTab(tab.id)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${
                  isActive
                    ? "border-primary text-primary"
                    : "border-transparent text-muted-foreground hover:border-muted-foreground/30 hover:text-foreground"
                }`}
              >
                <Icon className="h-4 w-4" />
                {t(/* i18n-dynamic */ tab.labelKey)}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Error state */}
      {error && usesDashboardReads && !accessDenied && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* Tab content. The guardrails and rate-limit tabs are static reference
          data and stay available to anyone who can open the page; only the
          tabs backed by the 403'd admin reads are replaced. */}
      {activeTab === "guardrails" && <TierOverviewMatrix />}

      {activeTab === "rate-limits" && <RateLimitStatus />}

      {usesDashboardReads && accessDenied && (
        <AccessDenied testId="ai-risk-access-denied" />
      )}

      {!accessDenied && (
        <>
          {activeTab === "analytics" && (
            <ToolExecutionAnalytics data={execData} loading={loading} />
          )}

          {activeTab === "approvals" && (
            <ApprovalHistoryFeed
              executions={execData?.executions ?? []}
              loading={loading}
            />
          )}

          {activeTab === "denials" && (
            <RejectionDenialLog
              executions={execData?.executions ?? []}
              securityEvents={securityEvents}
              loading={loading}
            />
          )}

          {activeTab === "proposals" && <ScriptProposalsPanel data={scriptMetrics} loading={loading} />}
        </>
      )}

      {activeTab === "discovery" && <ToolDiscoveryPanel since={discoverySince} />}
    </div>
  );
}
