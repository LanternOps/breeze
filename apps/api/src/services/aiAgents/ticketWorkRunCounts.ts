/**
 * `ticket_work` run counts per ticket (AI-run helpdesk loop, W00 C6/C7).
 *
 * Its own module so run admission (runService.ts, the binding in-lock check)
 * and W03's advisory pre-check (ticketWorkAdmission.ts, which re-exports
 * these names) count the same rows without runService importing the ticket
 * service.
 */
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { db } from '../../db';
import { aiAgentRuns } from '../../db/schema/aiAgents';

/** W00 C7: `ticket_work` runs per ticket, whatever their status. */
export const MAX_TICKET_WORK_RUNS_PER_TICKET = 3;
export const TICKET_WORK_PROFILE = 'ticket_work' as const;

/**
 * W00 C6: an active run is `queued` or `running` only. An awaiting_approval
 * run proposes nothing more and only device_troubleshooting runs are settled
 * out of it (runApprovalSettlement.ts), so counting it would block the
 * ticket for good.
 */
export const ACTIVE_TICKET_WORK_RUN_STATUSES = ['queued', 'running'] as const;

/**
 * Counts `ticket_work` runs on one ticket, excluding `runId` (a run
 * re-checking itself). `total` counts every status, like the triage ceiling.
 */
export function ticketWorkRunCountQuery(orgId: string, ticketId: string, runId?: string) {
  const conditions = [
    eq(aiAgentRuns.orgId, orgId),
    eq(aiAgentRuns.ticketId, ticketId),
    eq(aiAgentRuns.profile, TICKET_WORK_PROFILE),
  ];
  if (runId) conditions.push(ne(aiAgentRuns.id, runId));
  return db
    .select({
      total: sql<number>`count(*)::int`,
      active: sql<number>`count(*) FILTER (WHERE ${inArray(aiAgentRuns.status, [...ACTIVE_TICKET_WORK_RUN_STATUSES])})::int`,
    })
    .from(aiAgentRuns)
    .where(and(...conditions));
}
