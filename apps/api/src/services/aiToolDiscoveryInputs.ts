/**
 * The rows and the registry view the tool-discovery report is built from
 * (#12421). One definition of the reads, used by two callers that differ only
 * in the DB context they hold:
 *
 *   - the `ai:discovery-report` CLI (W01), which wraps the call in
 *     `withSystemDbAccessContext` and may read across orgs;
 *   - `GET /ai/admin/tool-discovery` (W04), which calls it on the request
 *     path, under the caller's own request context, so RLS applies as the
 *     caller. The route never passes `'all'`.
 *
 * This module opens no context of its own. Every read is bounded by the
 * window and, unless the caller passes `'all'`, by the sessions of one org
 * (plus an optional extra condition on `ai_sessions`, such as the topology
 * site filter).
 */
import { and, eq, getTableColumns, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { aiMessages, aiSessions, aiToolExecutions, aiToolSearchEvents } from '../db/schema/ai';
import { isMcpInputValidationErrorText } from './aiSessionAutoFlag';
import type { DiscoveryReportInput } from './aiToolDiscoveryReport';

/** The rows the report needs; the caller adds mode, window, registry and the tier predicate. */
export type DiscoveryRows = Pick<
  DiscoveryReportInput,
  'searchEvents' | 'executions' | 'droppedResults' | 'turnRows' | 'userTurns' | 'sessions'
>;

/** Which sessions the reads cover: one org's (optionally narrowed further), or every session the context can see. */
export type DiscoverySessionScope = {
  orgId: string;
  condition?: SQL;
  /** Which of those sessions' search words the caller may read (`aiSessionContentAccess.ts`); absent = all. */
  contentVisible?: SQL<boolean>;
} | 'all';

const SESSION_CHUNK = 500;

/**
 * Test-only seam: when set, runs first inside `readDiscoveryRows`, on the
 * caller's connection, so an integration test can make the reads slow (for
 * example with `pg_sleep`) and prove the request path's time bound. Never set
 * outside tests.
 */
export const discoveryReadTestSeam: { beforeReads: (() => Promise<unknown>) | null } = { beforeReads: null };

export async function readDiscoveryRows(opts: {
  sessions: DiscoverySessionScope;
  since: Date;
  until: Date;
}): Promise<DiscoveryRows> {
  if (discoveryReadTestSeam.beforeReads) await discoveryReadTestSeam.beforeReads();
  const { since, until } = opts;
  const scopedSessions = opts.sessions === 'all'
    ? null
    : db
      .select({ id: aiSessions.id })
      .from(aiSessions)
      .where(and(eq(aiSessions.orgId, opts.sessions.orgId), opts.sessions.condition));

  const searchEvents = await db
    .select(opts.sessions === 'all' || !opts.sessions.contentVisible ? getTableColumns(aiToolSearchEvents) : {
      ...getTableColumns(aiToolSearchEvents),
      // The words of a session whose text the caller may not read; its counts stay.
      query: sql<string | null>`CASE WHEN EXISTS (
        SELECT 1 FROM "ai_sessions" WHERE "ai_sessions"."id" = "ai_tool_search_events"."session_id" AND ${opts.sessions.contentVisible}
      ) THEN "ai_tool_search_events"."query" END`,
    })
    .from(aiToolSearchEvents)
    .where(and(
      gte(aiToolSearchEvents.createdAt, since),
      lte(aiToolSearchEvents.createdAt, until),
      scopedSessions ? inArray(aiToolSearchEvents.sessionId, scopedSessions) : undefined,
    ));

  const executions = await db
    .select({
      id: aiToolExecutions.id,
      sessionId: aiToolExecutions.sessionId,
      toolName: aiToolExecutions.toolName,
      status: aiToolExecutions.status,
      errorMessage: aiToolExecutions.errorMessage,
      discovery: aiToolExecutions.discovery,
      toolUseId: aiToolExecutions.toolUseId,
      toolInput: aiToolExecutions.toolInput,
      createdAt: aiToolExecutions.createdAt,
    })
    .from(aiToolExecutions)
    .where(and(
      gte(aiToolExecutions.createdAt, since),
      lte(aiToolExecutions.createdAt, until),
      scopedSessions ? inArray(aiToolExecutions.sessionId, scopedSessions) : undefined,
    ));

  const userTurns = await db
    .select({ sessionId: aiMessages.sessionId, messageId: aiMessages.id, createdAt: aiMessages.createdAt })
    .from(aiMessages)
    .where(and(
      eq(aiMessages.role, 'user'),
      gte(aiMessages.createdAt, since),
      lte(aiMessages.createdAt, until),
      scopedSessions ? inArray(aiMessages.sessionId, scopedSessions) : undefined,
    ));

  const dropRows = await db
    .select({
      sessionId: aiMessages.sessionId,
      toolName: aiMessages.toolName,
      toolUseId: aiMessages.toolUseId,
      createdAt: aiMessages.createdAt,
      discovery: sql<string | null>`${aiMessages.toolOutput}->>'discovery'`,
      error: sql<string | null>`${aiMessages.toolOutput}->>'error'`,
    })
    .from(aiMessages)
    .where(and(
      eq(aiMessages.role, 'tool_result'),
      sql`${aiMessages.toolOutput}->>'droppedBeforeExecution' = 'true'`,
      sql`${aiMessages.toolOutput}->'unknownTool' IS NULL`,
      gte(aiMessages.createdAt, since),
      lte(aiMessages.createdAt, until),
      scopedSessions ? inArray(aiMessages.sessionId, scopedSessions) : undefined,
    ));
  const droppedResults = dropRows.map((r) => ({
    sessionId: r.sessionId,
    toolName: r.toolName ?? 'unknown',
    toolUseId: r.toolUseId,
    discovery: r.discovery,
    createdAt: r.createdAt,
    inputValidation: isMcpInputValidationErrorText(r.error ?? ''),
  }));

  const sessionIds = [...new Set([
    ...searchEvents.map((e) => e.sessionId),
    ...executions.map((e) => e.sessionId),
    ...userTurns.map((u) => u.sessionId),
    ...droppedResults.map((d) => d.sessionId),
  ])];
  const sessions: Array<{ id: string; orgId: string }> = [];
  for (let i = 0; i < sessionIds.length; i += SESSION_CHUNK) {
    sessions.push(...await db
      .select({ id: aiSessions.id, orgId: aiSessions.orgId })
      .from(aiSessions)
      .where(inArray(aiSessions.id, sessionIds.slice(i, i + SESSION_CHUNK))));
  }

  return {
    searchEvents,
    executions,
    droppedResults,
    turnRows: searchEvents.filter((e) => e.kind === 'turn'),
    userTurns,
    sessions,
  };
}

export interface DiscoveryRegistryView {
  registry: DiscoveryReportInput['registry'];
  isEscalatedCall: DiscoveryReportInput['isEscalatedCall'];
  actionInputKey: NonNullable<DiscoveryReportInput['actionInputKey']>;
}

/**
 * The tool registry as the report sees it, and the tier predicate. Loaded
 * lazily: the registry pulls in every tool domain module, which neither the
 * CLI's tests nor the AI route's unit tests should load on import.
 */
export async function loadDiscoveryRegistry(): Promise<DiscoveryRegistryView> {
  const [{ aiTools }, { isEscalatedCall }, { TOOL_ACTION_INPUT_KEYS }, { isToolMaturityHidden }] = await Promise.all([
    import('./aiToolNames'),
    import('./aiToolDiscoveryEscalation'),
    import('./aiGuardrails'),
    import('./aiToolEnvGates'),
  ]);
  // A maturity-hidden feature's tools are left out (so never listed as `neverDiscovered`): the
  // report must not reveal that they exist (no existence oracle).
  const visible = [...aiTools].filter(([name]) => !isToolMaturityHidden(name));
  return {
    registry: {
      allToolNames: visible.map(([name]) => name),
      searchHints: new Map(visible.map(([name, tool]) => [name, tool.searchHint])),
      alwaysLoad: new Set(visible.filter(([, tool]) => tool.alwaysLoad === true).map(([name]) => name)),
    },
    isEscalatedCall,
    actionInputKey: (tool) => TOOL_ACTION_INPUT_KEYS[tool] ?? 'action',
  };
}
