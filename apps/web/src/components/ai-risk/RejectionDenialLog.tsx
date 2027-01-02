import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useState, useMemo } from "react";
import { XCircle, AlertTriangle } from "lucide-react";
import { formatRelativeTime, formatToolName } from "../../lib/utils";
import { CHIP_TONE } from "../shared/chipTones";
import { SearchBox } from "../shared/filter/SearchBox";
import type { ActionRequest, ToolExecution, SecurityEvent } from "./AiRiskDashboard";
import { ConversationName, type ConversationOf } from "./useConversations";
import { useExecutionErrorText } from "./useExecutionErrorText";
import { useToolName } from "./useToolName";
interface Props {
  executions: ToolExecution[];
  /** Action requests that no tool execution stands for. */
  requests?: ActionRequest[];
  securityEvents: SecurityEvent[];
  loading: boolean;
  /** A part of the log could not be read, so an empty list proves nothing. */
  incomplete?: boolean;
  /** Set when a source was cut: before this time (ms) entries may be missing, so none are shown. */
  completeSince?: number | null;
  /** The server is asked for this status. */
  filter: DenialStatusFilter;
  onFilterChange: (filter: DenialStatusFilter) => void;
  /** Name and opener of the conversation behind an entry. */
  conversationOf?: ConversationOf;
  /** Some titles are not known, so a search can miss an entry. */
  titlesIncomplete?: boolean;
}
interface LogEntry {
  id: string;
  timestamp: string;
  tool: string;
  status: "failed" | "rejected" | "refused" | "denied";
  errorMessage: string | null;
  sessionId: string | null;
  source: "execution" | "request" | "security";
}
/** The conversation a security event is about, or null when it names something else. */
export const sessionOfEvent = (evt: SecurityEvent): string | null =>
  evt.resourceType === "ai_session" ? evt.resourceId : null;
const STATUS_BADGE: Record<LogEntry["status"], string> = {
  failed: CHIP_TONE.danger,
  rejected: CHIP_TONE.warning,
  refused: CHIP_TONE.neutral,
  denied: CHIP_TONE.danger,
};
export type DenialStatusFilter = "all" | "failed" | "rejected" | "refused" | "denied";
export function RejectionDenialLog({
  executions,
  requests = [],
  securityEvents,
  loading,
  incomplete = false,
  completeSince = null,
  filter: statusFilter,
  onFilterChange,
  conversationOf,
  titlesIncomplete = false,
}: Props) {
  const { t } = useTranslation("security");
  const errorText = useExecutionErrorText();
  const toolName = useToolName();
  const [search, setSearch] = useState("");
  const entries = useMemo(() => {
    const result: LogEntry[] = [];
    // Failed/rejected/refused from tool executions. `refused` is the
    // platform refusing a call before it ran (guardrail, RBAC, rate limit,
    // validation; #10411), apart from an approval `rejected`.
    for (const exec of executions) {
      if (exec.status === "failed" || exec.status === "rejected" || exec.status === "refused") {
        result.push({
          id: exec.id,
          timestamp: exec.createdAt,
          tool: exec.toolName,
          status: exec.status,
          errorMessage: exec.errorMessage,
          sessionId: exec.sessionId,
          source: "execution",
        });
      }
    }
    for (const request of requests) {
      if (request.status === "failed" || request.status === "rejected") {
        result.push({
          id: request.id,
          timestamp: request.createdAt,
          tool: request.toolName,
          status: request.status,
          errorMessage: request.errorMessage,
          sessionId: null,
          source: "request",
        });
      }
    }
    // Denied events from security events
    for (const evt of securityEvents) {
      if (
        evt.action.includes("denied") ||
        evt.action.includes("blocked") ||
        evt.result === "denied"
      ) {
        result.push({
          id: evt.id,
          timestamp: evt.timestamp,
          tool: evt.action.replace("ai.tool.", "").replace("ai.security.", ""),
          status: "denied",
          errorMessage: evt.errorMessage,
          // Other events name a tool call or an agent here, not a conversation.
          sessionId: sessionOfEvent(evt),
          source: "security",
        });
      }
    }
    result.sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    );
    return completeSince === null ? result : result.filter((entry) => Date.parse(entry.timestamp) >= completeSince);
  }, [executions, requests, securityEvents, completeSince]);
  const filtered = useMemo(() => {
    let result = entries;
    if (statusFilter !== "all") {
      result = result.filter((e) => e.status === statusFilter);
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      result = result.filter(
        (e) =>
          e.tool.toLowerCase().includes(q) ||
          // The row shows the name in words.
          toolName(e.tool).toLowerCase().includes(q) ||
          // The name in words of the code, which the other tabs show.
          formatToolName(e.tool).toLowerCase().includes(q) ||
          e.errorMessage?.toLowerCase().includes(q) ||
          (e.errorMessage && errorText(e.errorMessage).toLowerCase().includes(q)) ||
          e.sessionId?.toLowerCase().includes(q) ||
          (e.sessionId && conversationOf?.(e.sessionId).title?.toLowerCase().includes(q)),
      );
    }
    return result;
  }, [entries, statusFilter, search, errorText, toolName, conversationOf]);
  // #10198: `rejected` is a person's Deny on an AI action (label "Denied");
  // `denied` is a guardrail or permission stop (label "Blocked").
  const statusLabel: Record<LogEntry["status"], string> = {
    failed: t("aiRiskRejectionDenialLog.failed"),
    rejected: t("aiRiskRejectionDenialLog.rejected"),
    refused: t("aiRiskRejectionDenialLog.stopped"),
    denied: t("aiRiskRejectionDenialLog.denied"),
  };
  const filters: {
    label: string;
    value: DenialStatusFilter;
  }[] = [
    { label: t("aiRiskRejectionDenialLog.all2"), value: "all" },
    { label: statusLabel.failed, value: "failed" },
    { label: statusLabel.rejected, value: "rejected" },
    { label: statusLabel.refused, value: "refused" },
    { label: statusLabel.denied, value: "denied" },
  ];
  return (
    <div>
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h2 className="text-lg font-semibold">
          {t("aiRiskRejectionDenialLog.rejectionsAndDenials")}
        </h2>
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
          <div className="flex min-h-10 w-full items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring [&>div]:w-full [&>div]:max-w-none sm:w-96">
            {/* The rows are here already: the list follows each key. */}
            <SearchBox
              value={search}
              onChange={setSearch}
              scope={completeSince === null ? t("aiRiskRejectionDenialLog.search") : t("aiRiskRejectionDenialLog.searchNewest")}
              wait={false}
              testId="ai-risk-denials-search"
            />
          </div>
          <div className="flex flex-wrap gap-1">
            {filters.map((f) => (
              <button
                key={f.value}
                onClick={() => onFilterChange(f.value)}
                aria-pressed={statusFilter === f.value}
                className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                  statusFilter === f.value
                    ? "border-primary bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:bg-muted"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {completeSince !== null && !loading && (
        <p className="mb-2 text-xs text-muted-foreground" data-testid="ai-risk-denials-truncated">
          {t("aiRiskAiRiskDashboard.newestOnly", { shown: entries.length })}
        </p>
      )}
      {loading ? (
        <div className="space-y-2">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-12 animate-pulse rounded-lg border bg-muted/30"
            />
          ))}
        </div>
      ) : filtered.length === 0 && search.trim() ? (
        <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground shadow-xs" data-testid="ai-risk-denials-no-match">
          {t("aiRiskRejectionDenialLog.noMatch")}
          {completeSince !== null && ` ${t("aiRiskRejectionDenialLog.newestSearched")}`}
          {titlesIncomplete && ` ${t("aiRiskRejectionDenialLog.titlesIncomplete")}`}
        </div>
      ) : filtered.length === 0 && (incomplete || completeSince !== null) ? null : filtered.length === 0 ? (
        <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground shadow-xs">
          {t("aiRiskRejectionDenialLog.noRejectionsOrDenialsFound")}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border shadow-xs" data-testid="ai-risk-denials-table">
          <table className="w-full text-sm">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-2.5">
                  {t("aiRiskRejectionDenialLog.timestamp")}
                </th>
                <th className="px-4 py-2.5">
                  {t("aiRiskRejectionDenialLog.tool")}
                </th>
                <th className="px-4 py-2.5">
                  {t("aiRiskRejectionDenialLog.status")}
                </th>
                <th className="px-4 py-2.5">
                  {t("aiRiskRejectionDenialLog.error")}
                </th>
                <th className="px-4 py-2.5">
                  {t("aiRiskRejectionDenialLog.session")}
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((entry) => (
                <tr
                  key={entry.id}
                  className="border-b last:border-b-0 hover:bg-muted/20"
                >
                  <td className="whitespace-nowrap px-4 py-2.5 text-xs text-muted-foreground">
                    {formatRelativeTime(new Date(entry.timestamp))}
                  </td>
                  <td className="px-4 py-2.5 text-xs font-medium">
                    {toolName(entry.tool)}
                  </td>
                  <td className="px-4 py-2.5">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_BADGE[entry.status]}`}
                    >
                      {entry.status === "failed" ? (
                        <XCircle className="h-3 w-3" />
                      ) : (
                        <AlertTriangle className="h-3 w-3" />
                      )}
                      {statusLabel[entry.status]}
                    </span>
                  </td>
                  {/* Narrower on a laptop, where the conversation would lie outside the frame. */}
                  <td
                    className="max-w-60 truncate px-4 py-2.5 text-xs text-muted-foreground xl:max-w-xs"
                    title={entry.errorMessage ? errorText(entry.errorMessage) : undefined}
                  >
                    {entry.errorMessage ? errorText(entry.errorMessage) : "—"}
                  </td>
                  <td className="max-w-[16rem] break-words px-4 py-2.5 text-xs text-muted-foreground">
                    {entry.source === "request" ? (
                      // bare-hash-anchor-exempt: this page is never /approvals
                      <a
                        href={`/approvals#intent-${entry.id}`}
                        className="text-primary hover:underline"
                        data-testid={`ai-risk-request-${entry.id}`}
                      >
                        {t("aiRiskAiRiskDashboard.openRequest")}
                      </a>
                    ) : entry.sessionId ? (
                      <ConversationName conversation={conversationOf?.(entry.sessionId)} testId={`ai-risk-conversation-${entry.id}`}>
                        {conversationOf?.(entry.sessionId).title ?? <span className="font-mono">{entry.sessionId.slice(0, 8)}</span>}
                      </ConversationName>
                    ) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
