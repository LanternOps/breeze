import { and, asc, eq, gte, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { envFlag } from '../config/env';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { aiAgentRuns } from '../db/schema';
import { reapStalledAgentRuns, STALLED_RUN_AFTER_SECONDS } from '../services/aiAgents/runService';
import { captureException } from '../services/sentry';
import { enqueueAgentRunJob, isAgentRunJobLive } from './aiAgentEnqueuer';

/**
 * The pass over agent runs that no job will finish, in the sweep scheduler's
 * five-minute tick. Read from the run rows; the queue is only asked whether a
 * job is still live.
 *
 *  - `queued` for 5 to 45 minutes with no live job: queued again. Safe to
 *    repeat: the job id is fixed, the run starts by a compare-and-set out of
 *    `queued`, and the start gate checks policy and scope again.
 *  - past 45 minutes, `queued` without a live job or `running`:
 *    `reapStalledAgentRuns` fails it, which frees the agent and wakes a task
 *    that waits for the run. A running one is never started again, because it
 *    may already have called tools.
 *
 * A run older than a day is closed without billing its compute reservation.
 */
const REQUEUE_AFTER_MS = 5 * 60 * 1000;
const STALLED_AFTER_MS = STALLED_RUN_AFTER_SECONDS * 1000;
const PAGE_SIZE = 200;
const LOG = '[AiAgentRunRecovery]';

export interface AgentRunRecoveryResult {
  requeued: number;
  reaped: number;
}

function system<T>(fn: () => Promise<T>, label: string): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

function report(message: string, error: unknown, extra: Record<string, string>): void {
  console.error(`${LOG} ${message}`, { ...extra, error });
  captureException(error, undefined, extra, { fingerprint: ['ai-agent-run-recovery', message] });
}

type OpenRun = { id: string; agentId: string; orgId: string; status: string; pageAt: string };

/**
 * Every open run that matches, a page at a time. All of them, because a run
 * with a live job stays in the result: behind a long queue such runs would
 * fill a single page and hide the lost ones.
 */
async function forEachOpenRun(where: SQL | undefined, label: string, handle: (run: OpenRun) => Promise<void>): Promise<void> {
  let after: OpenRun | null = null;
  for (;;) {
    const cursor: OpenRun | null = after;
    // By `(queued_at, id)`, the order of ai_agent_runs_open_queued_idx, whose
    // predicate the literal status list repeats. By id alone the planner walks
    // the primary key, which is every run there ever was.
    const page: OpenRun[] = await system(() => db
      .select({
        id: aiAgentRuns.id, agentId: aiAgentRuns.agentId, orgId: aiAgentRuns.orgId, status: aiAgentRuns.status,
        pageAt: sql<string>`${aiAgentRuns.queuedAt}::text`,
      })
      .from(aiAgentRuns)
      .where(and(
        sql`${aiAgentRuns.status} IN ('queued', 'running')`,
        where,
        cursor === null ? undefined : sql`(${aiAgentRuns.queuedAt}, ${aiAgentRuns.id}) > (${cursor.pageAt}::timestamptz, ${cursor.id}::uuid)`,
      ))
      .orderBy(asc(aiAgentRuns.queuedAt), asc(aiAgentRuns.id))
      .limit(PAGE_SIZE), label);
    for (const run of page) {
      try {
        await handle(run);
      } catch (error) {
        report('could not handle a run', error, { runId: run.id });
      }
    }
    if (page.length < PAGE_SIZE) return;
    after = page[page.length - 1]!;
  }
}

async function requeueLost(now: number): Promise<number> {
  let requeued = 0;
  await forEachOpenRun(and(
    eq(aiAgentRuns.status, 'queued'),
    isNull(aiAgentRuns.startedAt),
    lt(aiAgentRuns.queuedAt, new Date(now - REQUEUE_AFTER_MS)),
    gte(aiAgentRuns.queuedAt, new Date(now - STALLED_AFTER_MS)),
  ), 'aiAgentRunRecovery.queued', async ({ id }) => {
    if (await isAgentRunJobLive(id)) return;
    if ((await enqueueAgentRunJob(id)).enqueued) requeued += 1;
  });
  return requeued;
}

async function reapStalled(now: number): Promise<number> {
  const cutoff = new Date(now - STALLED_AFTER_MS);
  const dead = new Map<string, { agentId: string; orgId: string; runIds: string[] }>();
  await forEachOpenRun(and(
    or(
      lt(aiAgentRuns.startedAt, cutoff),
      and(isNull(aiAgentRuns.startedAt), lt(aiAgentRuns.queuedAt, cutoff)),
    ),
  ), 'aiAgentRunRecovery.stalled', async (run) => {
    // Behind a long queue a run can wait longer than this and still start.
    if (run.status === 'queued' && await isAgentRunJobLive(run.id)) return;
    const key = `${run.agentId}|${run.orgId}`;
    const scope = dead.get(key) ?? { agentId: run.agentId, orgId: run.orgId, runIds: [] };
    scope.runIds.push(run.id);
    dead.set(key, scope);
  });
  let reaped = 0;
  for (const { agentId, orgId, runIds } of dead.values()) {
    try {
      reaped += (await reapStalledAgentRuns({ agentId, orgId }, { onlyRunIds: runIds })).length;
    } catch (error) {
      report('could not close the stalled runs of an agent', error, { agentId, orgId });
    }
  }
  return reaped;
}

/** One half of the pass: its failure is reported and leaves the other half to run. */
async function half(name: string, work: () => Promise<number>): Promise<number> {
  try {
    return await work();
  } catch (error) {
    report(`the pass over ${name} runs failed`, error, {});
    return 0;
  }
}

export async function recoverAgentRuns(now: Date = new Date()): Promise<AgentRunRecoveryResult> {
  // With agents switched off nothing is started, but what is stuck still ends.
  const requeued = envFlag('BREEZE_AI_AGENTS_ENABLED', false) ? await half('queued', () => requeueLost(now.getTime())) : 0;
  const reaped = await half('stalled', () => reapStalled(now.getTime()));
  if (requeued > 0 || reaped > 0) console.warn(`${LOG} pass`, { requeued, reaped });
  return { requeued, reaped };
}
