/**
 * #16113 — "Where the spend went" on `/ai-agents/impact`: agent spend by kind
 * of work, runs that recorded nothing, and what Wisp's assessments led to.
 *
 * A live read, no roll-up table, under the CALLER's request DB context (RLS)
 * plus `auth.orgCondition(...)` on every table, like `impactHelpdesk.ts`. This
 * file never reaches for a system context (a test reads the source).
 *
 * Agreement with the page's spend figure: both sum `ai_agent_runs.cost_cents`
 * over every profile and status by `queued_at`, and this read ends on the
 * newest day the roll-up has built, not on yesterday, which the nightly pass
 * only reaches in the evening (UTC).
 *
 * "Recorded nothing" = a completed assessment whose outcome has no
 * `assessment` key: the run loop creates it on the first concern, update,
 * nudge, proposal or specialist request.
 *
 * Every bound is an explicit UTC day; the `::timestamp` is load-bearing (see
 * the header of `impactRollup.ts`).
 */
import { inArray, sql, type AnyColumn, type SQL } from 'drizzle-orm';

import {
  AI_AGENT_IMPACT_WINDOWS,
  type AiAgentImpactSpendDto,
  type AiAgentImpactWindow,
  type AiAgentSpendRow,
  type AiAgentSpendWork,
} from '@breeze/shared';

import { db } from '../../db';
import { aiAgentImpactDaily } from '../../db/schema/aiAgentImpactDaily';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import { wispConcerns } from '../../db/schema/wispConcerns';
import { wispThreadPosts } from '../../db/schema/wispThreadPosts';
import type { AuthContext } from '../../middleware/auth';
import { NO_CHANGES_ERROR_CODE } from '../wisp/assessment';
import { lastCompleteUtcDay, shiftUtcDay } from './impactRollup';

export class ImpactSpendOrgAccessDeniedError extends Error {
  constructor() {
    super('Access to this organization denied');
    this.name = 'ImpactSpendOrgAccessDeniedError';
  }
}

export interface ImpactSpendInput {
  window: AiAgentImpactWindow;
  orgId?: string;
}

/** A value that does not parse is an anomaly, never a zero (same rule as `impactHelpdesk.ts`). */
function toNumber(value: unknown, column: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (value === null || value === undefined || !Number.isFinite(n)) {
    throw new Error(`[impactSpend] non-numeric value for "${column}" (${typeof value}) — refusing to substitute 0`);
  }
  return n;
}

/** Work with nothing but skipped runs gets no row; its skips are still counted. */
export function foldSpendRows(raw: Array<Record<string, unknown>>): { rows: AiAgentSpendRow[]; unchangedSkips: number } {
  const rows: AiAgentSpendRow[] = [];
  let unchangedSkips = 0;
  for (const r of raw) {
    const work = String(r.work) as AiAgentSpendWork;
    const runs = toNumber(r.runs, 'runs');
    const costCents = toNumber(r.cost_cents, 'cost_cents');
    unchangedSkips += toNumber(r.unchanged_skips, 'unchanged_skips');
    if (runs === 0 && costCents === 0) continue;
    const recordsResults = work === 'assessment';
    rows.push({
      work,
      runs,
      costCents,
      noResultRuns: recordsResults ? toNumber(r.no_result_runs, 'no_result_runs') : null,
      noResultCostCents: recordsResults ? toNumber(r.no_result_cost_cents, 'no_result_cost_cents') : null,
    });
  }
  return { rows, unchangedSkips };
}

async function executeRows(fragment: SQL): Promise<Record<string, unknown>[]> {
  const rows = (await db.execute(fragment)) as unknown;
  if (!Array.isArray(rows)) {
    throw new Error(`[impactSpend] query returned a non-array result (${typeof rows}) — refusing to report it as "no data"`);
  }
  return rows as Record<string, unknown>[];
}

export async function loadImpactSpend(auth: AuthContext, input: ImpactSpendInput): Promise<AiAgentImpactSpendDto> {
  if (!AI_AGENT_IMPACT_WINDOWS.includes(input.window)) {
    // The route's schema is the primary gate; this stops any other caller widening past 90 days.
    throw new Error(`loadImpactSpend: unsupported window ${String(input.window)}`);
  }
  if (input.orgId !== undefined) {
    if (!auth.canAccessOrg(input.orgId)) throw new ImpactSpendOrgAccessDeniedError();
  } else if (auth.scope === 'system') {
    throw new Error('loadImpactSpend: a system-scoped query requires input.orgId (the route enforces this as a 400)');
  }

  const yesterday = lastCompleteUtcDay();
  const from = shiftUtcDay(yesterday, -(input.window - 1));
  const empty: AiAgentImpactSpendDto = {
    schemaVersion: 1,
    window: input.window,
    from,
    through: yesterday,
    omitted: null,
    rows: [],
    wisp: { concernsRaised: 0, nudgesSent: 0, unchangedSkips: 0 },
  };

  // Every row aggregates across an organization, and a caller limited to some
  // sites may only see part of it: the same rule as the other live sections.
  if (auth.allowedSiteIds !== undefined) return { ...empty, omitted: 'site_restricted' };

  const orgIds = input.orgId !== undefined ? [input.orgId] : (auth.accessibleOrgIds ?? []);
  if (orgIds.length === 0) return empty;

  const inOrgs = (column: AnyColumn): SQL => {
    const accessible = auth.orgCondition(column as never);
    return accessible ? sql`${inArray(column, orgIds)} AND ${accessible}` : sql`${inArray(column, orgIds)}`;
  };

  // Sequential, not Promise.all: these share the request's one connection.
  const [built] = await executeRows(sql`
    SELECT max(${aiAgentImpactDaily.day})::text AS day
      FROM ${aiAgentImpactDaily}
     WHERE ${inOrgs(aiAgentImpactDaily.orgId)}
       AND ${aiAgentImpactDaily.day} BETWEEN ${from}::date AND ${yesterday}::date`);
  const through = typeof built?.day === 'string' ? built.day : yesterday;

  const inWindow = (column: AnyColumn): SQL => sql`
           ${column} >= (${from}::date)::timestamp AT TIME ZONE 'UTC'
       AND ${column} < (${through}::date + 1)::timestamp AT TIME ZONE 'UTC'`;
  const noResult = sql`${aiAgentRuns.profile} = 'assessment' AND ${aiAgentRuns.status} = 'completed' AND NOT (${aiAgentRuns.outcome} ? 'assessment')`;

  const { rows, unchangedSkips } = foldSpendRows(await executeRows(sql`
    SELECT CASE WHEN ${aiAgentRuns.profile} = 'full' AND ${aiAgentRuns.triggerKind} = 'alert'
                THEN 'alert_investigation' ELSE ${aiAgentRuns.profile} END AS work,
           count(*) FILTER (WHERE ${aiAgentRuns.status} <> 'skipped') AS runs,
           COALESCE(sum(${aiAgentRuns.costCents}), 0) AS cost_cents,
           count(*) FILTER (WHERE ${noResult}) AS no_result_runs,
           COALESCE(sum(${aiAgentRuns.costCents}) FILTER (WHERE ${noResult}), 0) AS no_result_cost_cents,
           count(*) FILTER (WHERE ${aiAgentRuns.profile} = 'assessment' AND ${aiAgentRuns.status} = 'skipped'
                              AND ${aiAgentRuns.errorCode} = ${NO_CHANGES_ERROR_CODE}) AS unchanged_skips
      FROM ${aiAgentRuns}
     WHERE ${inOrgs(aiAgentRuns.orgId)} AND ${inWindow(aiAgentRuns.queuedAt)}
     GROUP BY 1
     ORDER BY 3 DESC, 1`));

  const [wisp] = await executeRows(sql`
    SELECT (SELECT count(*) FROM ${wispConcerns}
             WHERE ${inOrgs(wispConcerns.orgId)} AND ${wispConcerns.subjectKind} <> 'readiness'
               AND ${inWindow(wispConcerns.createdAt)}) AS concerns_raised,
           (SELECT count(*) FROM ${wispThreadPosts}
             WHERE ${inOrgs(wispThreadPosts.orgId)} AND ${wispThreadPosts.kind} = 'nudge'
               AND ${inWindow(wispThreadPosts.createdAt)}) AS nudges_sent`);

  return {
    ...empty,
    through,
    rows,
    wisp: {
      concernsRaised: toNumber(wisp?.concerns_raised, 'concerns_raised'),
      nudgesSent: toNumber(wisp?.nudges_sent, 'nudges_sent'),
      unchangedSkips,
    },
  };
}
