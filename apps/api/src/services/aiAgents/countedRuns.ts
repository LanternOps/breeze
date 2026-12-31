// apps/api/src/services/aiAgents/countedRuns.ts
import type { AiAgentCountedRuns } from '@breeze/shared';
import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

/**
 * Which runs an impact counter counts. The one place that says so: the rollup
 * (`impactRollup.ts`) counts with these conditions, and the runs list
 * (`runListFilters.ts`) shows the rows with them, so a figure and the list it
 * opens cannot come to describe different runs.
 */
export interface CountedRunColumns {
  profile: AnyColumn | SQL;
  status: AnyColumn | SQL;
  errorCode: AnyColumn | SQL;
  outcome: AnyColumn | SQL;
  reportRunId: AnyColumn | SQL;
  finishedAt: AnyColumn | SQL;
}

const COUNTED: Record<AiAgentCountedRuns, (run: CountedRunColumns) => SQL> = {
  ticketsTriaged: (run) => sql`${run.profile} = 'triage'
        AND ${run.status} IN ('completed', 'awaiting_approval')
        AND ${run.errorCode} IS NULL
        AND ${run.outcome} ? 'ticketProposal'`,
  narrativesDelivered: (run) => sql`${run.profile} = 'narrative'
        AND ${run.status} = 'completed'
        AND ${run.reportRunId} IS NOT NULL`,
  // W05 (#5655): the Fleet Design sibling of narratives, a completed design run
  // that produced a report (report_run_id set by persistFleetDesignReport).
  // Drift-only reruns count too: they are a delivered design like any other.
  fleetDesignsDelivered: (run) => sql`${run.profile} = 'design'
        AND ${run.status} = 'completed'
        AND ${run.reportRunId} IS NOT NULL`,
};

/**
 * The runs `counter` counts on the UTC days `fromDay`..`toDay`, both included.
 * A run belongs to the day it FINISHED. The `::timestamp` in the bounds is
 * load-bearing; the header of `impactRollup.ts` says why.
 */
export function countedRunCondition(
  counter: AiAgentCountedRuns,
  run: CountedRunColumns,
  fromDay: string,
  toDay: string,
): SQL {
  return sql`${COUNTED[counter](run)}
        AND ${run.finishedAt} >= (${fromDay}::date)::timestamp AT TIME ZONE 'UTC'
        AND ${run.finishedAt} <  (${toDay}::date + 1)::timestamp AT TIME ZONE 'UTC'`;
}
