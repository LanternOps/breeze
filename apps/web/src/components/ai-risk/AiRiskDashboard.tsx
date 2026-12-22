import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useState, useMemo } from "react";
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
import { AccessDenied, ErrorState, OrgRequiredState, ReadRegion, StateRegion, readBody, useRead, type Read } from "../shared/states";
import { TierOverviewMatrix } from "./TierOverviewMatrix";
import { ToolExecutionAnalytics } from "./ToolExecutionAnalytics";
import { ApprovalHistoryFeed, ApprovalHistoryHeader, type ApprovalStatusFilter } from "./ApprovalHistoryFeed";
import { RateLimitStatus } from "./RateLimitStatus";
import { RejectionDenialLog, type DenialStatusFilter } from "./RejectionDenialLog";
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
  /** The list holds only the newest of what the period has. */
  truncated?: boolean;
  /** No organization is chosen, so nothing was read. */
  organizationRequired?: boolean;
}
interface SecurityEventsData {
  data?: SecurityEvent[];
  truncated?: boolean;
  organizationRequired?: boolean;
}
interface ScriptMetricsData {
  scriptProposals?: ScriptProposalsMetrics | null;
  organizationRequired?: boolean;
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
const APPROVAL_STATUSES: Record<ApprovalStatusFilter, string> = {
  all: "",
  pending: "&status=pending",
  approved: "&status=approved,completed",
  rejected: "&status=rejected",
};
const DENIAL_STATUSES: Record<Exclude<DenialStatusFilter, "denied">, string> = {
  all: "failed,rejected,refused",
  failed: "failed",
  rejected: "rejected",
  refused: "refused",
};
const read = async <T,>(url: string, signal: AbortSignal): Promise<T> => readBody<T>(await fetchWithAuth(url, { signal }));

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
  const [approvalStatus, setApprovalStatus] = useState<ApprovalStatusFilter>("all");
  const [denialStatus, setDenialStatus] = useState<DenialStatusFilter>("all");
  // Bumped by Refresh, so that every read moves to a fresh window.
  const [refreshCount, setRefreshCount] = useState(0);
  const since = useMemo(() => getSinceDate(timeRange), [timeRange, refreshCount]);
  const needsData = activeTab !== "guardrails" && activeTab !== "rate-limits";
  // The discovery tab loads its own report (ToolDiscoveryPanel).
  const usesDashboardReads = needsData && activeTab !== "discovery";

  // Each tab reads what it shows, filtered on the server, while it is open.
  // A failure (or a missing permission) is then said in the tab it belongs to.
  const executionsUrl = `/ai/admin/tool-executions?since=${since}`;
  const analytics = useRead<ToolExecData>(activeTab === "analytics" ? `${executionsUrl}&limit=1` : null, read);
  const approvals = useRead<ToolExecData>(
    activeTab === "approvals"
      ? `${executionsUrl}&limit=200&needsApproval=true${APPROVAL_STATUSES[approvalStatus]}`
      : null,
    read,
  );
  const denials = useRead<ToolExecData>(
    activeTab === "denials" && denialStatus !== "denied"
      ? `${executionsUrl}&limit=200&status=${DENIAL_STATUSES[denialStatus]}`
      : null,
    read,
  );
  const blocked = useRead<SecurityEventsData>(
    activeTab === "denials" && (denialStatus === "all" || denialStatus === "denied")
      ? `/ai/admin/security-events?since=${since}&limit=100&denied=true`
      : null,
    read,
  );
  const proposals = useRead<ScriptMetricsData>(
    activeTab === "proposals" ? `/ai/admin/script-proposals-metrics?since=${since}` : null,
    read,
  );

  const shown: Read<unknown>[] =
    activeTab === "analytics" ? [analytics]
    : activeTab === "approvals" ? [approvals]
    : activeTab === "denials" ? (denialStatus === "all" ? [denials, blocked] : denialStatus === "denied" ? [blocked] : [denials])
    : activeTab === "proposals" ? [proposals]
    : [];
  const loading = shown.some((r) => r.loading);
  const lastUpdated = shown.length > 0 && shown.every((r) => r.loadedAt) ? shown[0].loadedAt : null;

  const orgRequired = <OrgRequiredState description={t("aiRiskAiRiskDashboard.chooseOrganization")} testId="ai-risk-org-required" />;
  // The two reads of the Denials tab fail apart: what was read is shown, under
  // the error of what was not.
  const denialReads = activeTab === "denials" ? shown : [];
  // Each source is cut by itself. Before the later cut one of them is missing,
  // so the list ends there instead of showing days that look quiet.
  const oldest = (cut: boolean | undefined, times: string[] | undefined) =>
    cut && times?.length ? [Math.min(...times.map((time) => Date.parse(time)))] : [];
  const cuts = [
    ...(denialReads.includes(denials) ? oldest(denials.data?.truncated, denials.data?.executions?.map((e) => e.createdAt)) : []),
    ...(denialReads.includes(blocked) ? oldest(blocked.data?.truncated, blocked.data?.data?.map((e) => e.timestamp)) : []),
  ];
  const denialsCompleteSince = cuts.length > 0 ? Math.max(...cuts) : null;
  const failedDenialReads = denialReads.filter((r) => r.error);
  const bothForbidden = failedDenialReads.length === denialReads.length && failedDenialReads.every((r) => r.error?.kind === "forbidden");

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
              onClick={() => setRefreshCount((n) => n + 1)}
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

      {/* The guardrails and rate-limit tabs are static reference data and stay
          available to anyone who can open the page. */}
      {activeTab === "guardrails" && <TierOverviewMatrix />}

      {activeTab === "rate-limits" && <RateLimitStatus />}

      {activeTab === "analytics" && (
        <ReadRegion
          read={analytics}
          label={t("aiRiskAiRiskDashboard.analytics")}
          errorTitle={t("aiRiskAiRiskDashboard.failedToLoadToolExecutions")}
          layout="cards"
          testId="ai-risk-analytics"
        >
          {(data) => (data.organizationRequired ? orgRequired : <ToolExecutionAnalytics data={data} loading={false} />)}
        </ReadRegion>
      )}

      {activeTab === "approvals" && (
        <div>
          <ApprovalHistoryHeader filter={approvalStatus} onFilterChange={setApprovalStatus} />
          <ReadRegion
            read={approvals}
            label={t("aiRiskAiRiskDashboard.approvals")}
            errorTitle={t("aiRiskAiRiskDashboard.failedToLoadToolExecutions")}
            layout="rows"
            testId="ai-risk-approvals"
          >
            {(data) =>
              data.organizationRequired ? orgRequired : <ApprovalHistoryFeed executions={data.executions} truncated={data.truncated} />
            }
          </ReadRegion>
        </div>
      )}

      {activeTab === "denials" && (
        <StateRegion label={t("aiRiskAiRiskDashboard.denials")} className="space-y-4">
          {bothForbidden ? (
            <AccessDenied testId="ai-risk-denials-denied" />
          ) : denialReads.some((r) => (r.data as { organizationRequired?: boolean } | null)?.organizationRequired) ? (
            orgRequired
          ) : (
            <>
              {failedDenialReads.map((r) => (
                <ErrorState
                  key={r === blocked ? "events" : "executions"}
                  title={
                    r === blocked
                      ? t("aiRiskAiRiskDashboard.securityEventsCouldNotBeLoadedDenialData")
                      : t("aiRiskAiRiskDashboard.failedToLoadToolExecutions")
                  }
                  message={r.error?.message}
                  onRetry={r.error?.retryable ? r.reload : undefined}
                  testId={r === blocked ? "ai-risk-denials-events-error" : "ai-risk-denials-executions-error"}
                />
              ))}
              <RejectionDenialLog
                executions={denialReads.includes(denials) ? (denials.data?.executions ?? []) : []}
                securityEvents={denialReads.includes(blocked) ? (blocked.data?.data ?? []) : []}
                loading={denialReads.some((r) => r.loading && r.data === null)}
                incomplete={failedDenialReads.length > 0}
                completeSince={denialsCompleteSince}
                filter={denialStatus}
                onFilterChange={setDenialStatus}
              />
            </>
          )}
        </StateRegion>
      )}

      {activeTab === "proposals" &&
        (proposals.error?.kind === "notFound" ? (
          <ScriptProposalsPanel data={null} loading={false} featureOff />
        ) : (
          <ReadRegion
            read={proposals}
            label={t("aiRiskAiRiskDashboard.proposals")}
            errorTitle={t("aiRiskScriptProposalsPanel.loadFailed")}
            layout="cards"
            testId="ai-risk-proposals"
          >
            {(data) =>
              data.organizationRequired ? orgRequired : <ScriptProposalsPanel data={data.scriptProposals ?? null} loading={false} />
            }
          </ReadRegion>
        ))}

      {activeTab === "discovery" && <ToolDiscoveryPanel since={since} />}
    </div>
  );
}
