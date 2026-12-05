/**
 * AI-run helpdesk loop W05 (#4176, sub-issue #12388): the ticket page's reads
 * of its diagnosis runs (routes/tickets/aiWork.ts). Gated by the route on
 * `tickets:read` and the scoped ticket, not `ai_agents:read`: a technician who
 * can read the ticket can see and decide its cards.
 *
 * Read under the CALLER's request context (RLS stays on). Every read is pinned
 * to the ticket's own org, the ticket and the `ticket_work` profile, so a run
 * id of another ticket or another org reads as nothing.
 *
 * The route's ticket gate checks the caller's site axis against the ticket's
 * CURRENT device, which can since have been relinked or cleared. So each read
 * also applies the caller's site and exact-device axes to the RUN's own
 * device, with the predicate `GET /ai/agents/runs` uses: a device-less run, or
 * one whose device left the caller's sites, reads as nothing to a restricted
 * caller (Strix r4813639379).
 */
import type { AiAgentRunStatus, TicketWorkSource, TicketWorkTriggerGround } from '@breeze/shared';
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import type { AuthContext } from '../../middleware/auth';
import { runSiteScopeCondition } from '../aiAgentRunSiteScope';
import { readRunProgress, type RunProgressEntry } from './runProgress';
import { selectRunIntentsForCaller } from './runIntentsForCaller';
import { projectRunTraceIntents } from './runTrace';
import { MAX_TICKET_WORK_RUNS_PER_TICKET, TICKET_WORK_PROFILE } from './ticketWorkRunCounts';

export type TicketWorkRunListItem = {
  id: string;
  status: AiAgentRunStatus;
  source: TicketWorkSource | null;
  ground: TicketWorkTriggerGround | null;
  deviceId: string | null;
  chain: number;
  queuedAt: string;
  finishedAt: string | null;
};

const SOURCES: ReadonlySet<string> = new Set<TicketWorkSource>(['triage', 'technician', 'requester_reply']);
const GROUNDS: ReadonlySet<string> = new Set<TicketWorkTriggerGround>(['alert', 'technician_attestation', 'requester_single_device']);

function oneOf<T extends string>(set: ReadonlySet<string>, value: unknown): T | null {
  return typeof value === 'string' && set.has(value) ? (value as T) : null;
}

function chainOf(triggerRef: unknown): number {
  const chain = ((triggerRef ?? null) as { continuation?: { chain?: unknown } | null } | null)?.continuation?.chain;
  return typeof chain === 'number' && Number.isInteger(chain) && chain > 0 ? chain : 0;
}

/** The caller's sub-org axes (AuthContext); both undefined = unrestricted. */
export type TicketWorkReadCaller = Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds'>;

/**
 * The caller's site and exact-device axes on the run's OWN device. The two are
 * independent (siteScope.ts `deviceInSiteScope`): a site-restricted person
 * carries only the first, a device-bound agent run only the second. An empty
 * device allowlist reads nothing; a NULL run device never matches either.
 */
function runDeviceScope(caller: TicketWorkReadCaller): SQL | undefined {
  const devices = caller.allowedDeviceIds;
  const deviceAxis = devices === undefined
    ? undefined
    : devices.length === 0 ? sql`false` : inArray(aiAgentRuns.deviceId, [...devices]);
  return and(runSiteScopeCondition(caller), deviceAxis);
}

const ticketWorkRunOf = (orgId: string, ticketId: string, caller: TicketWorkReadCaller) => and(
  eq(aiAgentRuns.orgId, orgId),
  eq(aiAgentRuns.ticketId, ticketId),
  eq(aiAgentRuns.profile, TICKET_WORK_PROFILE),
  runDeviceScope(caller),
);

/** Newest first; at most the per-ticket ceiling. The trigger ref's seed and goal never leave the server here. */
export async function listTicketWorkRuns(input: {
  orgId: string;
  ticketId: string;
  caller: TicketWorkReadCaller;
}): Promise<TicketWorkRunListItem[]> {
  const rows = await db
    .select({
      id: aiAgentRuns.id,
      status: aiAgentRuns.status,
      deviceId: aiAgentRuns.deviceId,
      queuedAt: aiAgentRuns.queuedAt,
      finishedAt: aiAgentRuns.finishedAt,
      triggerRef: aiAgentRuns.triggerRef,
    })
    .from(aiAgentRuns)
    .where(ticketWorkRunOf(input.orgId, input.ticketId, input.caller))
    .orderBy(desc(aiAgentRuns.queuedAt), desc(aiAgentRuns.id))
    .limit(MAX_TICKET_WORK_RUNS_PER_TICKET);
  return rows.map((row) => {
    const ref = (row.triggerRef ?? {}) as { source?: unknown; ground?: unknown };
    return {
      id: row.id,
      status: row.status,
      source: oneOf<TicketWorkSource>(SOURCES, ref.source),
      ground: oneOf<TicketWorkTriggerGround>(GROUNDS, ref.ground),
      deviceId: row.deviceId,
      chain: chainOf(row.triggerRef),
      queuedAt: row.queuedAt.toISOString(),
      finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    };
  });
}

/** The subset of `GET /ai/agents/runs/:id` the run card polls (web AiRunCard `PolledRun`). */
export type TicketWorkRunDto = {
  id: string;
  status: AiAgentRunStatus;
  summary: string | null;
  costCents: number;
  computeCents: number;
  artifacts: [];
  progress: RunProgressEntry[];
  intents: ReturnType<typeof projectRunTraceIntents>;
  profile: typeof TICKET_WORK_PROFILE;
};

/**
 * One run of this ticket, or null: the run must be this id AND on this ticket
 * AND in the ticket's org AND a `ticket_work` run. Each intent carries the
 * caller's own pending approval row, exactly as on the run page.
 */
export async function loadTicketWorkRunForTicket(input: {
  orgId: string;
  ticketId: string;
  runId: string;
  userId: string;
  /** The caller's org condition on action_intents.org_id (auth.orgCondition); undefined = none. */
  orgCondition: SQL | undefined;
  /** The caller's site and device axes, applied to the run's own device. */
  caller: TicketWorkReadCaller;
}): Promise<TicketWorkRunDto | null> {
  const [run] = await db
    .select({
      id: aiAgentRuns.id,
      orgId: aiAgentRuns.orgId,
      status: aiAgentRuns.status,
      summary: aiAgentRuns.summary,
      costCents: aiAgentRuns.costCents,
      computeCents: aiAgentRuns.computeCents,
    })
    .from(aiAgentRuns)
    .where(and(eq(aiAgentRuns.id, input.runId), ticketWorkRunOf(input.orgId, input.ticketId, input.caller)))
    .limit(1);
  if (!run) return null;
  const progress = await readRunProgress(run.id);
  const intentRows = await selectRunIntentsForCaller({
    runId: run.id,
    runOrgId: run.orgId,
    userId: input.userId,
    orgCondition: input.orgCondition,
  });
  return {
    id: run.id,
    status: run.status,
    summary: run.summary,
    costCents: Number(run.costCents) || 0,
    computeCents: Number(run.computeCents ?? 0) || 0,
    artifacts: [],
    progress,
    intents: projectRunTraceIntents(intentRows),
    profile: TICKET_WORK_PROFILE,
  };
}
