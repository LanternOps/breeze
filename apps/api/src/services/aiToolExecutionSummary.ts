import { sql, type SQL } from 'drizzle-orm';
import { aiToolExecutions } from '../db/schema/ai';
import { actionIntents, type ActionIntentStatus } from '../db/schema/actionIntents';
import { intentTerminalReason, isTerminalIntentStatus } from './aiToolHandoff';

type ToolExecutionStatus = (typeof aiToolExecutions.$inferSelect)['status'];

/**
 * The status to show for a tool call. A chat that stops waiting leaves its row
 * `pending`, and nothing updates it when the request is settled later: then the
 * request says how it ended. The query must join `action_intents`.
 */
export const shownExecutionStatus: SQL<ToolExecutionStatus | ActionIntentStatus> = sql`CASE
  WHEN ${aiToolExecutions.status} IN ('pending', 'approved') AND ${actionIntents.status} IS NOT NULL AND ${actionIntents.status} <> 'pending_approval'
    THEN ${actionIntents.status}::text
  ELSE ${aiToolExecutions.status}::text END`;

/** Why a request ended without completing, in the words of the assistant; null while it is open or when it completed. */
export function requestEndReason(request: { status: ActionIntentStatus; errorCode: string | null; result: Record<string, unknown> | null }): string | null {
  const { status } = request;
  return isTerminalIntentStatus(status) && status !== 'completed' ? intentTerminalReason({ ...request, status }) : null;
}

/**
 * What `shownExecutionError` needs of the request, null unless the status shown
 * comes from it. Of `result` only the error text is read: the rest can hold
 * secrets. The query must join `action_intents`.
 */
export const shownRequestEnd = sql<{ status: ActionIntentStatus; errorCode: string | null; error: string | null } | null>`CASE
  WHEN ${aiToolExecutions.status} IN ('pending', 'approved') AND ${actionIntents.status} IS NOT NULL AND ${actionIntents.status} <> 'pending_approval'
    THEN jsonb_build_object('status', ${actionIntents.status}, 'errorCode', ${actionIntents.errorCode},
      'error', CASE WHEN jsonb_typeof(${actionIntents.result} -> 'error') = 'string' THEN ${actionIntents.result} ->> 'error' END) END`;

/** The error text beside `shownExecutionStatus`: from the request when the status is, else the call's own. */
export function shownExecutionError(
  ownError: string | null,
  end: { status: ActionIntentStatus; errorCode: string | null; error: string | null } | null | undefined,
): string | null {
  return (end ? requestEndReason({ status: end.status, errorCode: end.errorCode, result: end.error === null ? null : { error: end.error } }) : null) ?? ownError;
}

/** One group of `ai_tool_executions`: a tool, a status and a day. Postgres sends the sums as strings. */
export interface ToolExecutionGroup {
  toolName: string;
  status: string;
  date: string;
  count: number | string;
  durationMsSum: number | string | null;
  durationMsCount: number | string;
}

const SERIES = ['completed', 'failed', 'rejected', 'refused'] as const;
type SeriesPoint = { date: string } & Record<(typeof SERIES)[number], number>;

/** The figures of the AI risk dashboard, added up from the groups of one read. */
export function summarizeToolExecutions(groups: readonly ToolExecutionGroup[]) {
  let total = 0;
  const byStatus: Record<string, number> = {};
  const tools = new Map<string, { count: number; completed: number; durationSum: number; durationCount: number }>();
  const days = new Map<string, SeriesPoint>();
  for (const group of groups) {
    const n = Number(group.count);
    total += n;
    byStatus[group.status] = (byStatus[group.status] ?? 0) + n;

    const tool = tools.get(group.toolName) ?? { count: 0, completed: 0, durationSum: 0, durationCount: 0 };
    tool.count += n;
    if (group.status === 'completed') tool.completed += n;
    tool.durationSum += Number(group.durationMsSum ?? 0);
    tool.durationCount += Number(group.durationMsCount);
    tools.set(group.toolName, tool);

    // #10411: platform refusals (guardrail, RBAC, rate limit, validation) are
    // their own series; `rejected` stays the approval outcome.
    const day = days.get(group.date) ?? { date: group.date, completed: 0, failed: 0, rejected: 0, refused: 0 };
    const series = SERIES.find((status) => status === group.status);
    if (series) day[series] += n;
    days.set(group.date, day);
  }
  return {
    total,
    byStatus,
    byTool: [...tools]
      .map(([toolName, tool]) => ({
        toolName,
        count: tool.count,
        avgDurationMs: tool.durationCount > 0 ? Math.round(tool.durationSum / tool.durationCount) : null,
        successRate: tool.completed / tool.count,
      }))
      .sort((a, b) => b.count - a.count || a.toolName.localeCompare(b.toolName)),
    timeSeries: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}
