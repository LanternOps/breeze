/**
 * AI-run helpdesk loop W05 (#4176, sub-issue #12388): the approvals inbox's
 * link from a diagnosis card to its ticket.
 *
 * A card raised by a `ticket_work` run is a device-scoped intent; its ticket
 * is reached through `requesting_agent_run_id` -> `ai_agent_runs.ticket_id`.
 * ONE query per page (no N+1), placed beside the inbox's other batched
 * lookups. Pinned twice: the ticket must be in the run's org, and the run
 * must be in the intent's own org. `number` is `tickets.internal_number`, the
 * number technicians use.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import { tickets } from '../../db/schema';
import { TICKET_WORK_PROFILE } from './ticketWorkRunCounts';

export type TicketWorkTicketRef = { id: string; number: string | null };

/**
 * `rows` are one entry per inbox row: its key, and its linked intent's
 * requesting run and org (null when the row has no agent intent). Returns
 * key -> ticket for the rows whose run is a `ticket_work` run in the intent's
 * org with a ticket in that same org; every other row is absent.
 */
export async function lookupTicketWorkRefs(
  rows: ReadonlyArray<{ key: string; runId: string | null; orgId: string | null }>,
): Promise<Map<string, TicketWorkTicketRef>> {
  const wanted = rows.filter((r): r is { key: string; runId: string; orgId: string } => !!r.runId && !!r.orgId);
  const runIds = [...new Set(wanted.map((r) => r.runId))];
  if (runIds.length === 0) return new Map();

  const found = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({ runId: aiAgentRuns.id, runOrgId: aiAgentRuns.orgId, ticketId: tickets.id, number: tickets.internalNumber })
    .from(aiAgentRuns)
    .innerJoin(tickets, and(eq(tickets.id, aiAgentRuns.ticketId), eq(tickets.orgId, aiAgentRuns.orgId)))
    .where(and(inArray(aiAgentRuns.id, runIds), eq(aiAgentRuns.profile, TICKET_WORK_PROFILE)))));

  const byRun = new Map(found.map((f) => [f.runId, f]));
  const out = new Map<string, TicketWorkTicketRef>();
  for (const row of wanted) {
    const hit = byRun.get(row.runId);
    if (!hit || hit.runOrgId !== row.orgId) continue;
    out.set(row.key, { id: hit.ticketId, number: hit.number ?? null });
  }
  return out;
}
