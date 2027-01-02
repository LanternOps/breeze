import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle,
  XCircle,
  Clock,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Eye,
  Play,
} from "lucide-react";
import { scrollWithinNearest } from "../../lib/scrollWithin";
import { formatRelativeTime, formatToolName } from "../../lib/utils";
import type { ActionRequest, ToolExecution } from "./AiRiskDashboard";
import { ConversationName, type ConversationOf } from "./useConversations";
import { useTempPasswordOutcomeText, useTempPasswordReveal, type TempPasswordReveal } from "./TempPasswordWindow";
import { useExecutionErrorText } from "./useExecutionErrorText";
export type ApprovalStatusFilter = "all" | "pending" | "approved" | "rejected";
const STATUS_BADGE: Record<
  string,
  {
    icon: typeof CheckCircle;
    className: string;
  }
> = {
  approved: {
    icon: CheckCircle,
    className: "bg-green-500/15 text-green-700 border-green-500/30",
  },
  // Approved and running now: nothing waits for a person.
  executing: {
    icon: Play,
    className: "bg-info/15 text-foreground border-info/30",
  },
  completed: {
    icon: CheckCircle,
    className: "bg-green-500/15 text-green-700 border-green-500/30",
  },
  rejected: {
    icon: XCircle,
    className: "bg-red-500/15 text-red-700 border-red-500/30",
  },
  // #10411: the platform refused the call before it ran — never "pending".
  refused: {
    icon: XCircle,
    className: "bg-slate-500/15 text-slate-700 border-slate-500/30",
  },
  expired: {
    icon: XCircle,
    className: "bg-slate-500/15 text-slate-700 border-slate-500/30",
  },
  cancelled: {
    icon: XCircle,
    className: "bg-slate-500/15 text-slate-700 border-slate-500/30",
  },
  failed: {
    icon: XCircle,
    className: "bg-red-500/15 text-red-700 border-red-500/30",
  },
  pending: {
    icon: Clock,
    className: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  },
};
/** A status this build does not know: shown by its name, never as one that waits. */
const UNKNOWN_BADGE = {
  icon: CircleHelp,
  className: "bg-muted text-muted-foreground border-border",
};
/** The tab's title and its status filter, which the server applies. */
export function ApprovalHistoryHeader({
  filter,
  onFilterChange,
}: {
  filter: ApprovalStatusFilter;
  onFilterChange: (filter: ApprovalStatusFilter) => void;
}) {
  const { t } = useTranslation("security");
  const filters: {
    label: string;
    value: ApprovalStatusFilter;
  }[] = [
    { label: t("aiRiskApprovalHistoryFeed.all2"), value: "all" },
    { label: t("aiRiskApprovalHistoryFeed.pending"), value: "pending" },
    { label: t("aiRiskApprovalHistoryFeed.approved"), value: "approved" },
    { label: t("aiRiskApprovalHistoryFeed.rejected"), value: "rejected" },
  ];
  return (
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className="text-lg font-semibold">
          {t("aiRiskApprovalHistoryFeed.tier3ApprovalHistory")}
        </h2>
        <div className="flex flex-wrap gap-1">
          {filters.map((f) => (
            <button
              key={f.value}
              onClick={() => onFilterChange(f.value)}
              aria-pressed={filter === f.value}
              className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                filter === f.value
                  ? "border-primary bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>
  );
}
function StatusBadge({ status }: { status: string }) {
  const { t } = useTranslation("security");
  const badge = STATUS_BADGE[status] ?? UNKNOWN_BADGE;
  const BadgeIcon = badge.icon;
  return (
    <span
      data-testid="ai-risk-status"
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${badge.className}`}
    >
      <BadgeIcon className="h-3 w-3" />
      {t(/* i18n-dynamic */ `aiRiskApprovalHistoryFeed.status.${status}`, { defaultValue: status })}
    </span>
  );
}
/** A request that no tool execution stands for. */
function RequestRow({ request }: { request: ActionRequest }) {
  const { t } = useTranslation("security");
  const errorText = useExecutionErrorText();
  return (
    <div className="rounded-lg border bg-card p-4 pl-11 shadow-xs" data-entry={request.id} data-testid={`ai-risk-request-${request.id}`}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 break-words text-sm font-medium" data-testid="ai-risk-request-title">{request.actionLabel}</span>
        <StatusBadge status={request.status} />
      </div>
      <p className="mt-0.5 break-words text-xs text-muted-foreground">{formatToolName(request.toolName)}</p>
      {request.errorMessage && <p className="mt-0.5 break-words text-xs text-red-600">{errorText(request.errorMessage)}</p>}
      <div className="mt-0.5 flex items-center gap-3 text-xs text-muted-foreground">
        <span>{formatRelativeTime(new Date(request.createdAt))}</span>
        {/* bare-hash-anchor-exempt: this page is never /approvals */}
        <a href={`/approvals#intent-${request.id}`} className="text-primary hover:underline">
          {t("aiRiskAiRiskDashboard.openRequest")}
        </a>
      </div>
    </div>
  );
}
interface ApprovalHistoryFeedProps {
  executions: ToolExecution[];
  requests?: ActionRequest[];
  /** A part could not be read, so an empty list proves nothing. */
  incomplete?: boolean;
  /** Set when a source was cut: before this time (ms) entries may be missing, so none are shown. */
  completeSince?: number | null;
  /** Name and opener of the conversation behind an action. */
  conversationOf?: ConversationOf;
  /** The action request whose entry a link opens; null once it was. */
  linkedIntentId?: string | null;
  onLinkedOpened?: (intentId: string) => void;
  /** Held by a page that outlives this list, which then draws the window. Absent: the list does both. */
  tempPassword?: TempPasswordReveal;
}
/**
 * Actions that need approval, as the server chose them: tool calls
 * (`needsApproval=true`) and the action requests that none of them stands for.
 */
export function ApprovalHistoryFeed(props: ApprovalHistoryFeedProps) {
  const own = useTempPasswordReveal();
  return (
    <>
      <ApprovalList {...props} tempPassword={props.tempPassword ?? own} />
      {own.window}
    </>
  );
}
function ApprovalList({
  executions,
  requests = [],
  incomplete = false,
  completeSince = null,
  conversationOf,
  linkedIntentId = null,
  onLinkedOpened,
  tempPassword,
}: ApprovalHistoryFeedProps & { tempPassword: TempPasswordReveal }) {
  const { t } = useTranslation("security");
  const errorText = useExecutionErrorText();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const entries = useMemo(
    () =>
      [
        ...executions.map((exec) => ({ kind: "execution" as const, at: Date.parse(exec.createdAt), exec })),
        ...requests.map((request) => ({ kind: "request" as const, at: Date.parse(request.createdAt), request })),
      ]
        .filter((entry) => completeSince === null || entry.at >= completeSince)
        .sort((a, b) => b.at - a.at),
    [executions, requests, completeSince],
  );
  const linkedEntry = linkedIntentId === null ? undefined : entries.find((entry) =>
    entry.kind === "execution" ? entry.exec.intentId === linkedIntentId : entry.request.id === linkedIntentId);
  const linkedKey = linkedEntry && (linkedEntry.kind === "execution" ? linkedEntry.exec.id : linkedEntry.request.id);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!linkedKey || linkedIntentId === null) return;
    setExpandedId(linkedKey);
    const row = listRef.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(linkedKey)}"]`);
    if (row) scrollWithinNearest(row, { block: "start" });
    onLinkedOpened?.(linkedIntentId);
  }, [linkedKey, linkedIntentId, onLinkedOpened]);
  const linkedMissing = linkedIntentId !== null && !linkedEntry && !incomplete && (
    <p role="status" className="mb-2 rounded-md border bg-muted/40 px-3 py-2 text-sm" data-testid="ai-risk-linked-missing">
      {t("aiRiskApprovalHistoryFeed.linkedMissing")}
    </p>
  );
  const cutNote = completeSince !== null && (
    <p className="mb-2 text-xs text-muted-foreground" data-testid="ai-risk-approvals-truncated">
      {t("aiRiskAiRiskDashboard.newestOnly", { shown: entries.length })}
    </p>
  );
  // Cut or not read: that nothing is listed does not mean there was nothing.
  if (entries.length === 0 && (incomplete || cutNote)) return <>{linkedMissing}{cutNote}</>;
  if (entries.length === 0) {
    return (
      <>
        {linkedMissing}
        <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground shadow-xs">
          {t("aiRiskApprovalHistoryFeed.noTier3ToolExecutionsFound")}
        </div>
      </>
    );
  }
  return (
    <>
      {linkedMissing}
      {cutNote}
      <div className="space-y-2" ref={listRef}>
        {entries.map((entry) => {
          if (entry.kind === "request") return <RequestRow key={`request-${entry.request.id}`} request={entry.request} />;
          const { exec } = entry;
          const isExpanded = expandedId === exec.id;
          const waitMs =
            exec.approvedAt && exec.createdAt
              ? new Date(exec.approvedAt).getTime() -
                new Date(exec.createdAt).getTime()
              : null;
          return (
            <div
              key={exec.id}
              data-entry={exec.id}
              className="rounded-lg border bg-card shadow-xs"
            >
              <button
                type="button"
                aria-expanded={isExpanded}
                onClick={() => setExpandedId(isExpanded ? null : exec.id)}
                className="flex w-full items-center gap-3 p-4 text-left"
              >
                <div className="shrink-0">
                  {isExpanded ? (
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-muted-foreground" />
                  )}
                </div>
    
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">
                      {formatToolName(exec.toolName)}
                    </span>
                    <StatusBadge status={exec.status} />
                  </div>
                  <div className="mt-0.5 flex items-center gap-3 text-xs text-muted-foreground">
                    <span>
                      {formatRelativeTime(new Date(exec.createdAt))}
                    </span>
                    {waitMs !== null && (
                      <span>
                        {t("aiRiskApprovalHistoryFeed.wait", {
                          duration: formatDuration(waitMs),
                        })}
                      </span>
                    )}
                    {exec.durationMs !== null && (
                      <span>
                        {t("aiRiskApprovalHistoryFeed.exec", {
                          duration: exec.durationMs,
                        })}
                      </span>
                    )}
                  </div>
                </div>
              </button>
    
              {isExpanded && (
                <div className="border-t px-4 pb-4 pt-3">
                  <p className="mb-1 text-xs font-medium text-muted-foreground">
                    {t("aiRiskApprovalHistoryFeed.toolInput")}
                  </p>
                  {exec.contentWithheld ? (
                    <p className="text-xs text-muted-foreground" data-testid={`approval-history-withheld-${exec.id}`}>
                      {t("aiRiskApprovalHistoryFeed.contentWithheld")}
                    </p>
                  ) : (
                    <pre className="max-h-40 overflow-auto rounded bg-muted/30 p-2 text-xs">
                      {JSON.stringify(exec.toolInput, null, 2)}
                    </pre>
                  )}
                  {exec.intentId && exec.tempPasswordState && (
                    <TempPasswordSection
                      intentId={exec.intentId}
                      rowId={exec.id}
                      state={exec.tempPasswordState}
                      tempPassword={tempPassword}
                    />
                  )}
                  {exec.errorMessage && (
                    <div className="mt-2">
                      <p className="mb-1 text-xs font-medium text-red-600">
                        {t("aiRiskApprovalHistoryFeed.error")}
                      </p>
                      <p className="text-xs text-red-600">
                        {errorText(exec.errorMessage)}
                      </p>
                    </div>
                  )}
                  <p className="mt-2 break-words text-xs text-muted-foreground">
                    <ConversationName conversation={conversationOf?.(exec.sessionId)} testId={`approval-history-conversation-${exec.id}`}>
                      {t("aiRiskApprovalHistoryFeed.session", {
                        sessionId: conversationOf?.(exec.sessionId).title ?? exec.sessionId,
                      })}
                    </ConversationName>
                  </p>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}
function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}
function TempPasswordSection({
  intentId,
  rowId,
  state,
  tempPassword,
}: {
  intentId: string;
  rowId: string;
  state: "available" | "revealed" | "expired";
  tempPassword: TempPasswordReveal;
}) {
  const { t } = useTranslation("security");
  const outcomeText = useTempPasswordOutcomeText();
  const outcome = state === "available" ? tempPassword.outcomes[intentId] : state;
  if (outcome) {
    return (
      <p className="mt-2 text-xs text-muted-foreground">{outcomeText(outcome)}</p>
    );
  }
  return (
    <div className="mt-2">
      <p className="mb-1 text-xs font-medium text-muted-foreground">
        {t("aiRiskApprovalHistoryFeed.tempPasswordTitle")}
      </p>
      <button
        type="button"
        onClick={() => tempPassword.reveal(intentId, rowId)}
        className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted/40"
      >
        <Eye className="h-3 w-3" aria-hidden="true" />
        {t("aiRiskApprovalHistoryFeed.tempPasswordReveal")}
      </button>
    </div>
  );
}
export default ApprovalHistoryFeed;
