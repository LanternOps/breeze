import { useTranslation } from "react-i18next";
import { usePageHistory } from "@/lib/usePageHistory";
import "@/lib/i18n";
import { useEffect, useRef, useState, useMemo, type ReactNode } from "react";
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
import { fetchAndApplyPreferences, fetchWithAuth } from "../../stores/auth";
import { permissionLabel } from "../settings/permissionLabels";
import { AccessDenied, ErrorState, LoadingState, OrgRequiredState, ReadRegion, StateRegion, readBody, useRead, type Read } from "../shared/states";
import { TierOverviewMatrix } from "./TierOverviewMatrix";
import { ToolExecutionAnalytics } from "./ToolExecutionAnalytics";
import { ApprovalHistoryFeed, ApprovalHistoryHeader, type ApprovalStatusFilter } from "./ApprovalHistoryFeed";
import { RateLimitStatus } from "./RateLimitStatus";
import { RejectionDenialLog, sessionOfEvent, type DenialStatusFilter } from "./RejectionDenialLog";
import { ScriptProposalsPanel } from "./ScriptProposalsPanel";
import type { ScriptProposalsMetrics } from "./ScriptProposalsPanel";
import { ToolDiscoveryPanel } from "./ToolDiscoveryPanel";
import { useConversations } from "./useConversations";
import { useTempPasswordReveal } from "./TempPasswordWindow";
import { parseHashGrammar } from "@/lib/hashParams";
import { useHashState } from "@/lib/useHashState";
import { formatTime } from "@/lib/dateTimeFormat";
import { approvalEntryHref } from "./approvalEntryLink";
import { keepHashAcrossOrgSwitch } from "../../lib/orgSwitch";
import { usePermissions } from "@/lib/permissions";
import { permittedTabs } from "../shared/record/recordTabHash";
import type { RecordTab } from "../shared/record/types";
import { OverflowTabs, overflowPanelId, overflowTabId } from "../shared/OverflowTabs";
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
  /** The API left out the arguments and the error; absent from an API that predates it. */
  contentWithheld?: boolean;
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
/** An action request that the tool executions do not list: it waits, or never ran in a session. */
export interface ActionRequest {
  id: string;
  toolName: string;
  status: string;
  /** The title of the request on the Approvals page. */
  actionLabel: string;
  errorMessage: string | null;
  createdAt: string;
  decidedAt: string | null;
}
interface ActionRequestsData {
  data?: ActionRequest[];
  truncated?: boolean;
  /** Set when the list was cut: the time of the oldest request read. */
  completeSince?: string | null;
  organizationRequired?: boolean;
}
interface ScriptMetricsData {
  scriptProposals?: ScriptProposalsMetrics | null;
  organizationRequired?: boolean;
}
type Tab = "guardrails" | "analytics" | "approvals" | "rate-limits" | "denials" | "proposals" | "discovery";
/** Every read of a tab with it asks for this, which technicians and viewers do not have. */
const AI_AUDIT: RecordTab<never>["permission"] = [{ resource: "ai_sessions", action: "read_all" }];
const TABS: Array<{
  id: Tab;
  labelKey: string;
  icon: typeof Shield;
  /** What the reads of the tab ask for; none where it reads nothing. */
  permission?: RecordTab<never>["permission"];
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
    permission: AI_AUDIT,
  },
  {
    id: "approvals",
    labelKey: "aiRiskAiRiskDashboard.approvals",
    icon: CheckCircle2,
    permission: AI_AUDIT,
  },
  {
    id: "rate-limits",
    labelKey: "aiRiskAiRiskDashboard.rateLimits",
    icon: Gauge,
    permission: [{ resource: "ai_sessions", action: "use" }],
  },
  {
    id: "denials",
    labelKey: "aiRiskAiRiskDashboard.denials",
    icon: AlertTriangle,
    permission: AI_AUDIT,
  },
  {
    id: "proposals",
    labelKey: "aiRiskAiRiskDashboard.proposals",
    icon: BrainCircuit,
    permission: [{ resource: "organizations", action: "read" }],
  },
  {
    id: "discovery",
    labelKey: "aiRiskAiRiskDashboard.discovery",
    icon: Search,
    permission: AI_AUDIT,
  },
];
const TAB_IDS: readonly Tab[] = TABS.map((tab) => tab.id);
const FIRST_TAB: Tab = "guardrails";
const TAB_PREFIX = "ai-risk-tab-";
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
  approved: "&status=approved,executing,completed",
  rejected: "&status=rejected",
};
const DENIAL_STATUSES: Record<Exclude<DenialStatusFilter, "denied">, string> = {
  all: "failed,rejected,refused",
  failed: "failed",
  rejected: "rejected",
  refused: "refused",
};
/** Which action requests a denials filter shows; the platform refuses or blocks a call before it becomes one. */
const DENIAL_REQUEST_STATUSES: Record<DenialStatusFilter, string | null> = {
  all: "failed,rejected",
  failed: "failed",
  rejected: "rejected",
  refused: null,
  denied: null,
};
/** One of the reads that make up a tab: its error, and where it was cut. */
interface TabSource {
  read: Read<{ organizationRequired?: boolean }>;
  errorTitle: string;
  testId: string;
  /** Before this time (ms) the source may leave entries out. */
  cutAt: number | null;
}
const cutOf = (cut: boolean | undefined, times: Array<string | null | undefined>): number | null => {
  const known = times.flatMap((time) => (time ? [Date.parse(time)] : []));
  return cut && known.length > 0 ? Math.min(...known) : null;
};
const read = async <T,>(url: string, signal: AbortSignal): Promise<T> => readBody<T>(await fetchWithAuth(url, { signal }));

export default function AiRiskDashboard() {
  usePageHistory();
  const { t } = useTranslation("security");
  // The selected tab lives in the URL hash (`#discovery`, ...); an empty or
  // unknown hash keeps the guardrails default. An open conversation stands beside it.
  const [addressTab, setAddressTab] = useHashState<Tab>(FIRST_TAB, (hash) => (parseHashGrammar(hash, TAB_IDS).tab as Tab | null) ?? undefined);
  const selectTab = (tab: Tab) => {
    window.location.hash = tab;
    setAddressTab(tab);
  };
  // An address that names a tab the person cannot read shows the first one, and
  // says why. The address stays, so that it opens once the role allows it. While
  // the permissions are not known the named tab stays too: nothing jumps.
  const { permissions } = usePermissions();
  const permitted = permittedTabs(TABS, permissions);
  const refusedTab = permissions !== undefined && !permitted.some((tab) => tab.id === addressTab)
    ? TABS.find((tab) => tab.id === addressTab)
    : undefined;
  const activeTab = refusedTab ? FIRST_TAB : addressTab;
  // The stored permissions can be older than the role: ask once before the refusal stands.
  const refused = refusedTab !== undefined;
  useEffect(() => {
    if (refused) void fetchAndApplyPreferences();
  }, [refused]);
  const visibleTabs = TABS.filter((tab) => permitted.includes(tab) || tab.id === activeTab);
  // Choosing an organization keeps the tab, and leaves an open conversation behind.
  const addressTabRef = useRef(addressTab);
  addressTabRef.current = addressTab;
  // The approval entry that the address names (`approvalEntryHref`), until it was opened once.
  const [linkedIntentId] = useHashState<string | null>(null, (hash) => {
    const { tab, params } = parseHashGrammar(hash, TAB_IDS);
    return (tab === "approvals" && params.intent?.[0]) || null;
  });
  const [openedIntentId, setOpenedIntentId] = useState<string | null>(null);
  // Another organization can be the one that has it; once opened, a switch leaves it behind.
  const wantedIntent = useRef<string | null>(null);
  wantedIntent.current = linkedIntentId === openedIntentId ? null : linkedIntentId;
  useEffect(() => keepHashAcrossOrgSwitch(() =>
    wantedIntent.current ? approvalEntryHref(wantedIntent.current).split("#")[1]! : addressTabRef.current), []);
  const [timeRange, setTimeRange] = useState<TimeRange>("7d");
  const [approvalStatus, setApprovalStatus] = useState<ApprovalStatusFilter>("all");
  const [rangeFor, setRangeFor] = useState<string | null>(null);
  if (rangeFor !== linkedIntentId) {
    // The entry can be older than the usual period, and have any status.
    setRangeFor(linkedIntentId);
    if (linkedIntentId) {
      setTimeRange("30d");
      setApprovalStatus("all");
    }
  }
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
  const denialRequestStatus = DENIAL_REQUEST_STATUSES[denialStatus];
  const requests = useRead<ActionRequestsData>(
    activeTab === "approvals"
      ? `/ai/admin/action-requests?since=${since}${APPROVAL_STATUSES[approvalStatus]}`
      : activeTab === "denials" && denialRequestStatus
        ? `/ai/admin/action-requests?since=${since}&status=${denialRequestStatus}`
        : null,
    read,
  );
  const proposals = useRead<ScriptMetricsData>(
    activeTab === "proposals" ? `/ai/admin/script-proposals-metrics?since=${since}` : null,
    read,
  );

  // The conversations behind the actions listed now.
  const { conversationOf, drawer, notice, titlesIncomplete } = useConversations(
    activeTab === "approvals" ? (approvals.data?.executions ?? []).map((e) => e.sessionId)
    : activeTab === "denials" ? [
        ...(denials.data?.executions ?? []).map((e) => e.sessionId),
        ...(blocked.data?.data ?? []).flatMap((e) => sessionOfEvent(e) ?? []),
      ]
    : null,
    TAB_IDS,
  );

  // A password that is shown once: it stays when Back changes the tab.
  const tempPassword = useTempPasswordReveal();

  const executionSource = (execution: Read<ToolExecData>, testId: string): TabSource => ({
    read: execution,
    errorTitle: t("aiRiskAiRiskDashboard.failedToLoadToolExecutions"),
    testId,
    cutAt: cutOf(execution.data?.truncated, execution.data?.executions?.map((e) => e.createdAt) ?? []),
  });
  const requestSource = (testId: string): TabSource => ({
    read: requests,
    errorTitle: t("aiRiskAiRiskDashboard.failedToLoadRequests"),
    testId,
    cutAt: cutOf(requests.data?.truncated, [requests.data?.completeSince]),
  });
  const approvalSources = [
    executionSource(approvals, "ai-risk-approvals-error"),
    requestSource("ai-risk-approvals-requests-error"),
  ];
  const denialSources = [
    ...(denialStatus === "denied" ? [] : [executionSource(denials, "ai-risk-denials-executions-error")]),
    ...(denialRequestStatus ? [requestSource("ai-risk-denials-requests-error")] : []),
    ...(denialStatus === "all" || denialStatus === "denied"
      ? [{
          read: blocked,
          errorTitle: t("aiRiskAiRiskDashboard.securityEventsCouldNotBeLoadedDenialData"),
          testId: "ai-risk-denials-events-error",
          cutAt: cutOf(blocked.data?.truncated, blocked.data?.data?.map((e) => e.timestamp) ?? []),
        }]
      : []),
  ];

  const shown: Read<unknown>[] =
    activeTab === "analytics" ? [analytics]
    : activeTab === "approvals" ? approvalSources.map((source) => source.read)
    : activeTab === "denials" ? denialSources.map((source) => source.read)
    : activeTab === "proposals" ? [proposals]
    : [];
  const loading = shown.some((r) => r.loading);
  const lastUpdated = shown.length > 0 && shown.every((r) => r.loadedAt) ? shown[0].loadedAt : null;

  const orgRequired = <OrgRequiredState description={t("aiRiskAiRiskDashboard.chooseOrganization")} testId="ai-risk-org-required" />;

  /**
   * A list made of several reads. They fail apart: what was read is shown,
   * under the error of what was not. Each is cut by itself: before the latest
   * cut one of them is missing, so the list ends there (`completeSince`)
   * instead of showing days that look quiet.
   */
  const mergedList = (
    sources: TabSource[],
    label: string,
    deniedTestId: string,
    draw: (state: { pending: boolean; incomplete: boolean; completeSince: number | null }) => ReactNode,
  ) => {
    const failed = sources.filter((source) => source.read.error);
    const cuts = sources.flatMap((source) => source.cutAt ?? []);
    return (
      <StateRegion label={label} className="space-y-4">
        {failed.length === sources.length && failed.every((source) => source.read.error?.kind === "forbidden") ? (
          <AccessDenied testId={deniedTestId} />
        ) : sources.some((source) => source.read.data?.organizationRequired) ? (
          orgRequired
        ) : (
          <>
            {failed.map((source) => (
              <ErrorState
                key={source.testId}
                title={source.errorTitle}
                message={source.read.error?.message}
                onRetry={source.read.error?.retryable ? source.read.reload : undefined}
                testId={source.testId}
              />
            ))}
            {notice}
            {draw({
              pending: sources.some((source) => source.read.loading && source.read.data === null),
              incomplete: failed.length > 0,
              completeSince: cuts.length > 0 ? Math.max(...cuts) : null,
            })}
            {sources.some((source) => source.read === requests) && (
              <p className="text-xs text-muted-foreground" data-testid="ai-risk-requests-scope">
                {t("aiRiskAiRiskDashboard.requestsScope")}{" "}
                <a href="/approvals" className="text-primary hover:underline">
                  {t("aiRiskAiRiskDashboard.openApprovals")}
                </a>
              </p>
            )}
          </>
        )}
      </StateRegion>
    );
  };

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

        <div className="flex flex-wrap items-center gap-2">
          {/* Time range — only show on data-driven tabs */}
          {needsData && (
            <div className="flex rounded-lg border bg-card">
              {TIME_RANGES.map((r) => (
                <button
                  key={r.value}
                  data-print={timeRange === r.value ? "keep" : undefined}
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
      <OverflowTabs
        tabs={visibleTabs.map(({ id, labelKey, icon: Icon }) => ({
          id,
          label: t(/* i18n-dynamic */ labelKey),
          icon: <Icon className="h-4 w-4" aria-hidden="true" />,
        }))}
        activeTab={activeTab}
        onTabChange={(id) => selectTab(id as Tab)}
        testIdPrefix={TAB_PREFIX}
        ariaLabel={t("aiRiskAiRiskDashboard.tabs")}
        mobileMode="scroll"
      />

      {/* In the page before its text, so that a screen reader reads the line. */}
      <div role="status" className={refusedTab ? undefined : "sr-only"} data-testid="ai-risk-tab-refused-live">
        {refusedTab && (
          <p className="text-sm text-muted-foreground" data-testid="ai-risk-tab-refused">
            {refusedTab.permission === AI_AUDIT
              ? t("aiRiskAiRiskDashboard.tabRefused", { tab: t(/* i18n-dynamic */ refusedTab.labelKey) })
              : t("aiRiskAiRiskDashboard.tabRefusedPermission", {
                  tab: t(/* i18n-dynamic */ refusedTab.labelKey),
                  permission: refusedTab.permission?.map(permissionLabel).join(", "),
                })}
          </p>
        )}
      </div>

      <div role="tabpanel" id={overflowPanelId(activeTab, TAB_PREFIX)} aria-labelledby={overflowTabId(activeTab, TAB_PREFIX)}>
      {/* Static reference data, for anyone who can open the page. */}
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
          {mergedList(approvalSources, t("aiRiskAiRiskDashboard.approvals"), "ai-risk-approvals-denied", ({ pending, incomplete, completeSince }) =>
            pending ? (
              <LoadingState layout="rows" label={t("aiRiskAiRiskDashboard.approvals")} testId="ai-risk-approvals-loading" />
            ) : (
              <ApprovalHistoryFeed
                executions={approvals.data?.executions ?? []}
                requests={requests.data?.data ?? []}
                incomplete={incomplete}
                completeSince={completeSince}
                conversationOf={conversationOf}
                linkedIntentId={wantedIntent.current}
                onLinkedOpened={setOpenedIntentId}
                tempPassword={tempPassword}
              />
            ),
          )}
        </div>
      )}

      {activeTab === "denials" &&
        mergedList(denialSources, t("aiRiskAiRiskDashboard.denials"), "ai-risk-denials-denied", ({ pending, incomplete, completeSince }) => (
          <RejectionDenialLog
            executions={denials.data?.executions ?? []}
            requests={requests.data?.data ?? []}
            securityEvents={blocked.data?.data ?? []}
            loading={pending}
            incomplete={incomplete}
            completeSince={completeSince}
            filter={denialStatus}
            onFilterChange={setDenialStatus}
            conversationOf={conversationOf}
            titlesIncomplete={titlesIncomplete}
          />
        ))}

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
      {drawer}
      {tempPassword.window}
    </div>
  );
}
