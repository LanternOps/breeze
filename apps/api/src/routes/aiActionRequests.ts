import type { Hono } from 'hono';
import { and, desc, eq, exists, getTableColumns, gte, inArray, isNull, notExists, sql } from 'drizzle-orm';
import { db } from '../db';
import { aiSessions, aiToolExecutions } from '../db/schema';
import { actionIntents, type ActionIntentStatus } from '../db/schema/actionIntents';
import { approvalRequests } from '../db/schema/approvals';
import { requirePermission, requireScope } from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import { requestEndReason, shownExecutionStatus } from '../services/aiToolExecutionSummary';
import { resolveTopologySessionVisibility, topologySessionCondition } from '../services/topology/aiSessionAccess';

/**
 * `GET /ai/admin/action-requests`: the second source of the Approvals and
 * Denials tabs of the AI risk dashboard.
 *
 * `/admin/tool-executions` holds tool calls that ran in a session. An action
 * request (`action_intents`) of an agent run, a flow step or an MCP client has
 * no row there while it waits, or when it was denied or expired.
 *
 * Access is the `/admin/tool-executions` contract plus the read rule of the
 * Approvals page: the caller holds an approval row for the request, and
 * `isIntentRowVisibleToUser` still admits them. So it is not a list of every
 * request of the organization: the page says so. It reaches further back than
 * the newest settled ones that Approvals lists.
 *
 * A request whose execution `/admin/tool-executions` lists is left out: one
 * row per action. A request is titled as on the Approvals page, by the label of
 * the caller's own approval row. Its arguments are not returned, and neither is
 * `targetSummary`, which is made of them.
 */

const MAX_ROWS = 100;
/** How many requests are judged at the same time. */
const CHECKS_AT_ONCE = 5;
const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The request statuses, in the words of a tool execution: only the waiting one differs. */
const INTENT_STATUS: Record<string, ActionIntentStatus> = {
  pending: 'pending_approval',
  approved: 'approved',
  executing: 'executing',
  completed: 'completed',
  failed: 'failed',
  rejected: 'rejected',
  expired: 'expired',
  cancelled: 'cancelled',
};
type ExecutionStatus = (typeof aiToolExecutions.$inferSelect)['status'];
const shownStatus = (status: ActionIntentStatus): string => (status === 'pending_approval' ? 'pending' : status);

const requireAiSessionsReadAll = requirePermission(
  PERMISSIONS.AI_SESSIONS_READ_ALL.resource,
  PERMISSIONS.AI_SESSIONS_READ_ALL.action,
);

export function registerAiActionRequestsRoute(routes: Hono): void {
  routes.get(
    '/admin/action-requests',
    requireScope('organization', 'partner', 'system'),
    requireAiSessionsReadAll,
    async (c) => {
      const auth = c.get('auth');
      const orgId = c.req.query('orgId') || auth.orgId;
      if (!orgId) {
        return c.json({ data: [], truncated: false, completeSince: null, organizationRequired: true });
      }
      if (orgId !== auth.orgId && !auth.canAccessOrg(orgId)) {
        return c.json({ error: 'Access denied to this organization' }, 403);
      }

      const sinceParam = c.req.query('since');
      const since = sinceParam ? new Date(sinceParam) : new Date(Date.now() - DEFAULT_WINDOW_MS);
      if (Number.isNaN(since.getTime())) {
        return c.json({ error: `Invalid 'since' date: ${sinceParam}` }, 400);
      }
      const statuses = (c.req.query('status') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const unknownStatus = statuses.find((s) => !Object.hasOwn(INTENT_STATUS, s));
      if (unknownStatus !== undefined) {
        return c.json({ error: `Invalid 'status': ${unknownStatus}` }, 400);
      }
      const executionStatuses = statuses.filter((s): s is ExecutionStatus => s !== 'expired' && s !== 'cancelled');
      const requested = parseInt(c.req.query('limit') ?? '', 10);
      const limit = requested > 0 ? Math.min(requested, MAX_ROWS) : MAX_ROWS;

      const listedExecution = db
        .select({ id: aiToolExecutions.id })
        .from(aiToolExecutions)
        .innerJoin(aiSessions, eq(aiToolExecutions.sessionId, aiSessions.id))
        .where(and(
          eq(aiToolExecutions.intentId, actionIntents.id),
          eq(aiSessions.orgId, orgId),
          gte(aiToolExecutions.createdAt, since),
          topologySessionCondition(await resolveTopologySessionVisibility(auth)),
          // With a status, only what that list shows for it. A platform refusal
          // is always among the denials, so it stands for its request.
          executionStatuses.length > 0 ? inArray(shownExecutionStatus, [...executionStatuses, 'refused']) : undefined,
        ));
      const ownApprovalRow = db
        .select({ actionLabel: approvalRequests.actionLabel })
        .from(approvalRequests)
        .where(and(
          eq(approvalRequests.intentId, actionIntents.id),
          eq(approvalRequests.userId, auth.user.id),
          isNull(approvalRequests.targetRemovedAt),
        ))
        .orderBy(desc(approvalRequests.createdAt), desc(approvalRequests.id))
        .limit(1);

      const found = await db
        .select({ ...getTableColumns(actionIntents), actionLabel: sql<string>`(${ownApprovalRow})` })
        .from(actionIntents)
        .where(and(
          eq(actionIntents.orgId, orgId),
          gte(actionIntents.createdAt, since),
          statuses.length > 0 ? inArray(actionIntents.status, statuses.map((s) => INTENT_STATUS[s]!)) : undefined,
          exists(ownApprovalRow),
          notExists(listedExecution),
        ))
        .orderBy(desc(actionIntents.createdAt), desc(actionIntents.id))
        .limit(limit + 1);

      // Loaded here because it pulls in the whole tool registry.
      const { isIntentRowVisibleToUser, makeAgentDecideAuthorizer, makeOrgDecideAuthorizer } =
        await import('../services/approvals/liveAuthorization');
      const truncated = found.length > limit;
      const read = found.slice(0, limit);
      const orgDecideAuthorizer = makeOrgDecideAuthorizer(auth.user.id);
      const agentDecideAuthorizer = makeAgentDecideAuthorizer(auth.user.id);
      // In groups. The rule opens no transaction on the request's connection: each
      // of its reads is a plain query there or has a connection of its own.
      const visible: boolean[] = [];
      for (let i = 0; i < read.length; i += CHECKS_AT_ONCE) {
        visible.push(...await Promise.all(read.slice(i, i + CHECKS_AT_ONCE).map((intent) =>
          isIntentRowVisibleToUser(intent, auth.user.id, orgDecideAuthorizer, agentDecideAuthorizer))));
      }
      const data = read.filter((_, i) => visible[i]).map((intent) => ({
        id: intent.id,
        toolName: intent.actionName,
        actionLabel: intent.actionLabel,
        status: shownStatus(intent.status),
        source: intent.source,
        errorMessage: requestEndReason(intent),
        createdAt: intent.createdAt.toISOString(),
        decidedAt: intent.decidedAt?.toISOString() ?? null,
      }));
      return c.json({
        data,
        truncated,
        // The oldest request read, shown or not: before it the list says nothing.
        completeSince: truncated ? read[read.length - 1]!.createdAt.toISOString() : null,
      });
    },
  );
}
