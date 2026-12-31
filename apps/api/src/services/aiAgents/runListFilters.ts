// apps/api/src/services/aiAgents/runListFilters.ts
/**
 * The optional filters of `GET /ai/agents/runs`: their query parameters and
 * the conditions they add. The route applies its access conditions itself;
 * these only narrow what those let through.
 */
import {
  AI_AGENT_COUNTED_RUNS,
  AI_AGENT_COUNTED_RUNS_MAX_DAYS,
  AI_AGENT_RUN_NO_VERDICT,
  AI_AGENT_RUN_VERDICT_FILTERS,
  AI_AGENT_TRIGGER_KINDS,
} from '@breeze/shared';
import { and, eq, gte, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { aiAgentRuns, devices } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { countedRunCondition } from './countedRuns';
import { runVerdictSql } from './runVerdict';

const commaList = (value: string) => value.split(',');
// Postgres takes no year 0 and no offset of 16 hours or more; both pass as an ISO time here.
const isoTime = z.string().datetime({ offset: true })
  .refine((time) => time >= '0001' && !/[+-](1[6-9]|2\d):?\d\d$/.test(time), 'Invalid time');
// A real calendar day. Year 0 passes as a date here and not in Postgres.
const utcDay = z.string().date().refine((day) => day >= '0001-01-01', 'Invalid date');

export const runListFilterShape = {
  triggerKind: z.string().transform(commaList).pipe(z.array(z.enum(AI_AGENT_TRIGGER_KINDS))).optional(),
  verdict: z.string().transform(commaList).pipe(z.array(z.enum(AI_AGENT_RUN_VERDICT_FILTERS))).optional(),
  deviceId: z.string().guid().optional(),
  /** When the run was queued: from inclusive, to exclusive. */
  queuedFrom: isoTime.optional(),
  queuedTo: isoTime.optional(),
  /** The runs an impact counter counted on the UTC days fromDay..toDay, both included. */
  counted: z.enum(AI_AGENT_COUNTED_RUNS).optional(),
  fromDay: utcDay.optional(),
  toDay: utcDay.optional(),
};

const runListFilterSchema = z.object(runListFilterShape);
export type RunListFilters = z.infer<typeof runListFilterSchema>;

const MS_PER_DAY = 86_400_000;

/** The rules between two parameters, for `superRefine` on the route's schema. */
export function checkRunListFilters(query: RunListFilters, ctx: z.RefinementCtx): void {
  const refuse = (parameter: keyof RunListFilters, message: string) =>
    ctx.addIssue({ code: 'custom', path: [parameter], message });

  if (query.queuedFrom && query.queuedTo && Date.parse(query.queuedTo) < Date.parse(query.queuedFrom)) {
    refuse('queuedTo', 'Must not be before queuedFrom');
  }

  if (!query.counted) {
    if (query.fromDay || query.toDay) refuse('counted', 'Required with fromDay and toDay');
    return;
  }
  if (!query.fromDay) refuse('fromDay', 'Required with counted');
  if (!query.toDay) refuse('toDay', 'Required with counted');
  if (!query.fromDay || !query.toDay) return;
  const days = (Date.parse(query.toDay) - Date.parse(query.fromDay)) / MS_PER_DAY + 1;
  if (days < 1) refuse('toDay', 'Must not be before fromDay');
  else if (days > AI_AGENT_COUNTED_RUNS_MAX_DAYS) {
    refuse('toDay', `Must be at most ${AI_AGENT_COUNTED_RUNS_MAX_DAYS} days from fromDay`);
  }
}

/** One condition per filter that is given; the caller joins them with AND. */
export function runListFilterConditions(
  auth: Pick<AuthContext, 'orgCondition'>,
  query: RunListFilters & { orgId?: string },
): (SQL | undefined)[] {
  const { triggerKind, verdict, deviceId, queuedFrom, queuedTo, counted, fromDay, toDay } = query;
  const conditions: (SQL | undefined)[] = [];

  if (triggerKind) conditions.push(inArray(aiAgentRuns.triggerKind, triggerKind));
  if (verdict) {
    // The expression the list selects, so a row is never found by another
    // verdict than the one it shows.
    const shown = runVerdictSql(aiAgentRuns.outcome, aiAgentRuns.status);
    const named = verdict.filter((value) => value !== AI_AGENT_RUN_NO_VERDICT);
    conditions.push(or(
      named.length > 0 ? inArray(shown, named) : undefined,
      verdict.includes(AI_AGENT_RUN_NO_VERDICT) ? sql`${shown} IS NULL` : undefined,
    ));
  }
  if (deviceId) {
    // The device itself has to be one the caller can open, in the organization
    // asked for. Anything else is the empty list of a device that does not exist.
    const device = and(
      eq(devices.id, deviceId),
      auth.orgCondition(devices.orgId),
      query.orgId ? eq(devices.orgId, query.orgId) : undefined,
    );
    conditions.push(eq(aiAgentRuns.deviceId, deviceId), sql`EXISTS (SELECT 1 FROM ${devices} WHERE ${device})`);
  }
  // Bound as text: a JS Date would cut the microseconds the column holds.
  if (queuedFrom) conditions.push(gte(aiAgentRuns.queuedAt, sql`${queuedFrom}::timestamptz`));
  if (queuedTo) conditions.push(lt(aiAgentRuns.queuedAt, sql`${queuedTo}::timestamptz`));
  if (counted && fromDay && toDay) conditions.push(countedRunCondition(counted, aiAgentRuns, fromDay, toDay));

  return conditions;
}
