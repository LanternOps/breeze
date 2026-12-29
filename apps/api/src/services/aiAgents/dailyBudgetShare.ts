/**
 * #12950 — the daily-budget SHARES of an agent's `maxBudgetCentsPerDay`.
 *
 * Admission (runService.ts, step 7a) refuses an alert verdict, an
 * alert-started full triage run or a Wisp assessment with
 * `agent_profile_daily_budget_exceeded` once that shape has spent
 * `AI_AGENT_DAILY_BUDGET_SHARE_PERCENT` of the agent's effective daily cap in
 * the org since UTC midnight. Which runs each share counts is the shared
 * `AI_AGENT_DAILY_BUDGET_SHARE_SCOPES` table; this module turns it into SQL
 * for admission and into the per-share report the agents list shows, so the
 * two cannot disagree about which run belongs where.
 */
import { and, eq, gte, inArray, sum, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import {
  AI_AGENT_DAILY_BUDGET_SHARE_SCOPES,
  dailyBudgetShareBucket,
  type AiAgentDailyBudgetShareBucket,
  type AiAgentSpendTodayDto,
} from '@breeze/shared';
import { db } from '../../db';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import { organizations } from '../../db/schema/orgs';

/** Midnight UTC of the day `now` falls in: the window the daily spend rules sum over. */
export function startOfUtcDay(now: Date = new Date()): Date {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

/** The `ai_agent_runs` rows one share counts (profile, and trigger kind where the share names one). */
export function dailyBudgetShareScope(bucket: AiAgentDailyBudgetShareBucket): SQL {
  const scope = AI_AGENT_DAILY_BUDGET_SHARE_SCOPES[bucket];
  const byProfile = eq(aiAgentRuns.profile, scope.profile);
  return scope.triggerKind === null ? byProfile : and(byProfile, eq(aiAgentRuns.triggerKind, scope.triggerKind))!;
}

/**
 * Today's (UTC) spend of each agent in each org `orgCondition` admits, split
 * by share. One grouped read for the whole page, like `listOpenCircuits`.
 * Runs in the caller's DB context; orgs with nothing spent are left out.
 */
export async function loadAgentSpendToday(
  orgCondition: (column: PgColumn) => SQL | undefined,
  agentIds: string[],
  now: Date = new Date(),
): Promise<Map<string, AiAgentSpendTodayDto[]>> {
  const byAgent = new Map<string, AiAgentSpendTodayDto[]>();
  if (agentIds.length === 0) return byAgent;
  const rows = await db
    .select({
      agentId: aiAgentRuns.agentId,
      orgId: aiAgentRuns.orgId,
      orgName: organizations.name,
      profile: aiAgentRuns.profile,
      triggerKind: aiAgentRuns.triggerKind,
      costCents: sum(aiAgentRuns.costCents),
    })
    .from(aiAgentRuns)
    .innerJoin(organizations, eq(organizations.id, aiAgentRuns.orgId))
    .where(and(
      inArray(aiAgentRuns.agentId, agentIds),
      gte(aiAgentRuns.queuedAt, startOfUtcDay(now)),
      orgCondition(aiAgentRuns.orgId),
    ))
    .groupBy(aiAgentRuns.agentId, aiAgentRuns.orgId, organizations.name, aiAgentRuns.profile, aiAgentRuns.triggerKind);

  const entries = new Map<string, AiAgentSpendTodayDto & { agentId: string }>();
  for (const row of rows) {
    // `sum` is numeric: postgres.js returns it as a string.
    const cents = Number(row.costCents ?? 0) || 0;
    if (cents <= 0) continue;
    const key = `${row.agentId}:${row.orgId}`;
    let entry = entries.get(key);
    if (!entry) {
      entry = {
        agentId: row.agentId,
        orgId: row.orgId,
        orgName: row.orgName,
        totalCents: 0,
        byShare: { verdict: 0, alert_triage: 0, assessment: 0, other: 0 },
      };
      entries.set(key, entry);
    }
    entry.totalCents += cents;
    entry.byShare[dailyBudgetShareBucket(row.profile, row.triggerKind) ?? 'other'] += cents;
  }
  for (const { agentId, ...entry } of entries.values()) {
    const list = byAgent.get(agentId) ?? [];
    list.push(entry);
    byAgent.set(agentId, list);
  }
  return byAgent;
}
