/**
 * AI-run helpdesk loop W01 (#4176, #12384) — the helpdesk band on
 * `/ai-agents/impact`: how AI reply drafts ended (per org, agent and reply
 * class), and the approval cards ticket-linked runs asked people to decide.
 *
 * A live read, no roll-up table. Both queries run under the CALLER's request
 * DB context (RLS) and additionally carry `auth.orgCondition(...)` on every
 * tenant fact table, because partner scope means ACCESSIBLE orgs. This file
 * never reaches for a system context (a test reads the source and fails if it
 * does), the same rule as `impactMeasured.ts`.
 *
 * Definitions (spec §4.2 / §4.7; these are what later waves are judged on):
 * - Draft rates count reply drafts with a reply class only. Every reply draft
 *   written after W01 has one (default 'other'); rows from before W01 have
 *   none and so never enter a rate.
 * - Acceptance = sent unedited / (sent unedited + sent edited + discarded).
 *   Superseded and pending drafts were never decided by a person.
 * - A card is an intent a person was asked to decide: policy decision state
 *   `human_required`, and not decided by ticket autonomy, policy or the
 *   script reviewer (the same automated set as `wisp/trustReport.ts`).
 *   A `plan_approval` card was decided by the plan's human approver, so it
 *   counts as decided by a person, but it is decided at creation and is left
 *   out of the time-to-decision figures.
 * - A ticket-linked run is keyed on the run's trigger (`trigger_kind =
 *   'ticket'`), not on the intent's scope.
 * - Expired undecided = status `expired` with no decision time.
 *
 * Ordering and the window: every bound is an explicit UTC day,
 * `(<day>::date)::timestamp AT TIME ZONE 'UTC'`. The `::timestamp` is
 * load-bearing (see `impactRollup.ts`): without it the bound follows the
 * session time zone.
 */
import { inArray, sql, type SQL } from 'drizzle-orm';

import {
  AI_AGENT_HELPDESK_IMPACT_ROW_LIMIT,
  AI_AGENT_IMPACT_WINDOWS,
  isTicketReplyClass,
  type AiAgentApprovalMeasureRow,
  type AiAgentDraftOutcomeRow,
  type AiAgentImpactHelpdeskDto,
  type AiAgentImpactWindow,
} from '@breeze/shared';

import { db } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { ticketDrafts } from '../../db/schema/ticketDrafts';
import type { AuthContext } from '../../middleware/auth';
import { lastCompleteUtcDay, shiftUtcDay } from './impactRollup';

export class HelpdeskImpactOrgAccessDeniedError extends Error {
  constructor() {
    super('Access to this organization denied');
    this.name = 'HelpdeskImpactOrgAccessDeniedError';
  }
}

export interface HelpdeskImpactInput {
  window: AiAgentImpactWindow;
  orgId?: string;
}

/** decided_via values that are not a person's decision. */
const AUTOMATED_DECIDED_VIA = ['ticket_autonomy', 'policy', 'script_reviewer'] as const;

const dayStart = (day: string): SQL => sql`((${day}::date)::timestamp AT TIME ZONE 'UTC')`;
const dayEndExclusive = (day: string): SQL => sql`(((${day}::date + 1))::timestamp AT TIME ZONE 'UTC')`;
const andOrg = (condition: SQL | undefined): SQL => (condition ? sql`AND ${condition}` : sql``);

/**
 * postgres.js returns counts and numerics as strings. A value that does not
 * parse is an anomaly, never a zero (same fail-loud rule as
 * `impactMeasuredSignals.ts`).
 */
function toNumber(value: unknown, column: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (value === null || value === undefined || !Number.isFinite(n)) {
    throw new Error(`[impactHelpdesk] non-numeric value for "${column}" (${typeof value}) — refusing to substitute 0`);
  }
  return n;
}

function toNullableNumber(value: unknown, column: string): number | null {
  return value === null || value === undefined ? null : toNumber(value, column);
}

function toNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

const round = (n: number, places: number): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

const ratio = (num: number, den: number, places: number): number | null => (den > 0 ? round(num / den, places) : null);

function truncate<T>(rows: T[]): { rows: T[]; truncated: boolean } {
  return rows.length > AI_AGENT_HELPDESK_IMPACT_ROW_LIMIT
    ? { rows: rows.slice(0, AI_AGENT_HELPDESK_IMPACT_ROW_LIMIT), truncated: true }
    : { rows, truncated: false };
}

/** acceptanceRate is rounded to 3 decimals, null when no draft was decided. */
export function foldDraftOutcomeRows(raw: Array<Record<string, unknown>>): { rows: AiAgentDraftOutcomeRow[]; truncated: boolean } {
  const rows = raw.map((r): AiAgentDraftOutcomeRow => {
    const replyClass = r.reply_class;
    if (!isTicketReplyClass(replyClass)) {
      // The CHECK constraint makes this unreachable; a value outside the
      // closed list would be a schema drift worth a visible error.
      throw new Error(`[impactHelpdesk] unexpected reply class ${JSON.stringify(replyClass)}`);
    }
    const sentUnedited = toNumber(r.sent_unedited, 'sent_unedited');
    const sentEdited = toNumber(r.sent_edited, 'sent_edited');
    const discarded = toNumber(r.discarded, 'discarded');
    const median = toNullableNumber(r.median_edit_similarity, 'median_edit_similarity');
    return {
      orgId: String(r.org_id),
      agentId: toNullableString(r.agent_id),
      agentName: toNullableString(r.agent_name),
      replyClass,
      sentUnedited,
      sentEdited,
      discarded,
      superseded: toNumber(r.superseded, 'superseded'),
      pending: toNumber(r.pending, 'pending'),
      acceptanceRate: ratio(sentUnedited, sentUnedited + sentEdited + discarded, 3),
      medianEditSimilarity: median === null ? null : round(median, 3),
    };
  });
  return truncate(rows);
}

/** cardsPerRun / cardsPerTicket are rounded to 2 decimals and minutes to 1. */
export function foldApprovalRows(raw: Array<Record<string, unknown>>): { rows: AiAgentApprovalMeasureRow[]; truncated: boolean } {
  const rows = raw.map((r): AiAgentApprovalMeasureRow => {
    const runs = toNumber(r.ticket_linked_runs, 'ticket_linked_runs');
    const tickets = toNumber(r.tickets_with_runs, 'tickets_with_runs');
    const cards = toNumber(r.cards, 'cards');
    const median = toNullableNumber(r.median_minutes_to_decision, 'median_minutes_to_decision');
    const p90 = toNullableNumber(r.p90_minutes_to_decision, 'p90_minutes_to_decision');
    return {
      orgId: String(r.org_id),
      agentId: String(r.agent_id),
      agentName: toNullableString(r.agent_name),
      profile: String(r.profile),
      ticketLinkedRuns: runs,
      ticketsWithRuns: tickets,
      cards,
      cardsPerRun: ratio(cards, runs, 2),
      cardsPerTicket: ratio(cards, tickets, 2),
      decidedByPerson: toNumber(r.decided_by_person, 'decided_by_person'),
      medianMinutesToDecision: median === null ? null : round(median, 1),
      p90MinutesToDecision: p90 === null ? null : round(p90, 1),
      expiredUndecided: toNumber(r.expired_undecided, 'expired_undecided'),
      pendingNow: toNumber(r.pending_now, 'pending_now'),
    };
  });
  return truncate(rows);
}

async function executeRows(fragment: SQL): Promise<Record<string, unknown>[]> {
  const rows = (await db.execute(fragment)) as unknown;
  if (!Array.isArray(rows)) {
    throw new Error(`[impactHelpdesk] query returned a non-array result (${typeof rows}) — refusing to report it as "no data"`);
  }
  return rows as Record<string, unknown>[];
}

interface Window { orgIds: readonly string[]; from: string; through: string }

/**
 * `ai_agents` is joined for the display name only, under RLS alone: a
 * partner-level agent read from an org token is invisible and its name comes
 * back NULL (the UI shows a generic label). Applying the org condition there
 * would also blank partner-level agent names for partner callers.
 */
function draftOutcomeQuery(auth: AuthContext, w: Window): SQL {
  return sql`
    SELECT ${ticketDrafts.orgId} AS org_id,
           ${aiAgentRuns.agentId} AS agent_id,
           ${aiAgents.name} AS agent_name,
           ${ticketDrafts.replyClass} AS reply_class,
           count(*) FILTER (WHERE ${ticketDrafts.outcome} = 'sent_unedited') AS sent_unedited,
           count(*) FILTER (WHERE ${ticketDrafts.outcome} = 'sent_edited') AS sent_edited,
           count(*) FILTER (WHERE ${ticketDrafts.outcome} = 'discarded') AS discarded,
           count(*) FILTER (WHERE ${ticketDrafts.outcome} = 'superseded') AS superseded,
           count(*) FILTER (WHERE ${ticketDrafts.outcome} IS NULL) AS pending,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY ${ticketDrafts.editSimilarity})
             FILTER (WHERE ${ticketDrafts.outcome} = 'sent_edited') AS median_edit_similarity
      FROM ${ticketDrafts}
      LEFT JOIN ${aiAgentRuns}
        ON ${aiAgentRuns.id} = ${ticketDrafts.runId}
       AND ${aiAgentRuns.orgId} = ${ticketDrafts.orgId}
      LEFT JOIN ${aiAgents} ON ${aiAgents.id} = ${aiAgentRuns.agentId}
     WHERE ${inArray(ticketDrafts.orgId, [...w.orgIds])}
       ${andOrg(auth.orgCondition(ticketDrafts.orgId))}
       AND ${ticketDrafts.kind} = 'reply'
       AND ${ticketDrafts.replyClass} IS NOT NULL
       AND ${ticketDrafts.createdAt} >= ${dayStart(w.from)}
       AND ${ticketDrafts.createdAt} < ${dayEndExclusive(w.through)}
     GROUP BY ${ticketDrafts.orgId}, ${aiAgentRuns.agentId}, ${aiAgents.name}, ${ticketDrafts.replyClass}
     ORDER BY count(*) DESC, ${ticketDrafts.orgId}, ${aiAgentRuns.agentId} NULLS LAST, ${ticketDrafts.replyClass}
     LIMIT ${AI_AGENT_HELPDESK_IMPACT_ROW_LIMIT + 1}
  `;
}

function approvalQuery(auth: AuthContext, w: Window): SQL {
  const automated = sql.join(AUTOMATED_DECIDED_VIA.map((v) => sql`${v}`), sql`, `);
  const intentOrg = auth.orgCondition(actionIntents.orgId);
  const personDecided = sql`${actionIntents.decidedByUserId} IS NOT NULL`;
  const timed = sql`${personDecided} AND ${actionIntents.decidedVia} IS DISTINCT FROM 'plan_approval' AND ${actionIntents.decidedAt} IS NOT NULL`;
  const minutes = sql`(extract(epoch FROM (${actionIntents.decidedAt} - ${actionIntents.createdAt})) / 60.0)`;
  return sql`
    SELECT ${aiAgentRuns.orgId} AS org_id,
           ${aiAgentRuns.agentId} AS agent_id,
           ${aiAgents.name} AS agent_name,
           ${aiAgentRuns.profile} AS profile,
           count(DISTINCT ${aiAgentRuns.id}) AS ticket_linked_runs,
           count(DISTINCT ${aiAgentRuns.ticketId}) AS tickets_with_runs,
           count(${actionIntents.id}) AS cards,
           count(${actionIntents.id}) FILTER (WHERE ${personDecided}) AS decided_by_person,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY ${minutes}) FILTER (WHERE ${timed}) AS median_minutes_to_decision,
           percentile_cont(0.9) WITHIN GROUP (ORDER BY ${minutes}) FILTER (WHERE ${timed}) AS p90_minutes_to_decision,
           count(${actionIntents.id}) FILTER (
             WHERE ${actionIntents.status} = 'expired' AND ${actionIntents.decidedAt} IS NULL
           ) AS expired_undecided,
           count(${actionIntents.id}) FILTER (WHERE ${actionIntents.status} = 'pending_approval') AS pending_now
      FROM ${aiAgentRuns}
      LEFT JOIN ${aiAgents} ON ${aiAgents.id} = ${aiAgentRuns.agentId}
      LEFT JOIN ${actionIntents}
        ON ${actionIntents.requestingAgentRunId} = ${aiAgentRuns.id}
       AND ${actionIntents.orgId} = ${aiAgentRuns.orgId}
       AND ${actionIntents.policyDecisionState} = 'human_required'
       AND COALESCE(${actionIntents.decidedVia}, '') NOT IN (${automated})
       ${andOrg(intentOrg)}
     WHERE ${inArray(aiAgentRuns.orgId, [...w.orgIds])}
       ${andOrg(auth.orgCondition(aiAgentRuns.orgId))}
       AND ${aiAgentRuns.triggerKind} = 'ticket'
       AND ${aiAgentRuns.queuedAt} >= ${dayStart(w.from)}
       AND ${aiAgentRuns.queuedAt} < ${dayEndExclusive(w.through)}
     GROUP BY ${aiAgentRuns.orgId}, ${aiAgentRuns.agentId}, ${aiAgents.name}, ${aiAgentRuns.profile}
     ORDER BY count(DISTINCT ${aiAgentRuns.id}) DESC, ${aiAgentRuns.orgId}, ${aiAgentRuns.agentId}, ${aiAgentRuns.profile}
     LIMIT ${AI_AGENT_HELPDESK_IMPACT_ROW_LIMIT + 1}
  `;
}

export async function loadHelpdeskImpact(
  auth: AuthContext,
  input: HelpdeskImpactInput,
): Promise<AiAgentImpactHelpdeskDto> {
  if (!AI_AGENT_IMPACT_WINDOWS.includes(input.window)) {
    // The route's Zod schema is the primary gate; this keeps a non-route
    // caller from widening past the 90-day cap.
    throw new Error(`loadHelpdeskImpact: unsupported window ${String(input.window)}`);
  }
  if (input.orgId !== undefined) {
    if (!auth.canAccessOrg(input.orgId)) throw new HelpdeskImpactOrgAccessDeniedError();
  } else if (auth.scope === 'system') {
    throw new Error('loadHelpdeskImpact: a system-scoped query requires input.orgId (the route enforces this as a 400)');
  }

  const through = lastCompleteUtcDay();
  const from = shiftUtcDay(through, -(input.window - 1));
  const empty: AiAgentImpactHelpdeskDto = {
    schemaVersion: 1,
    window: input.window,
    from,
    through,
    omitted: null,
    draftOutcomes: [],
    draftOutcomesTruncated: false,
    approvals: [],
    approvalsTruncated: false,
  };

  // Whole band, like the measured band: every row aggregates across an org,
  // and a caller limited to some sites may only see part of it.
  if (auth.allowedSiteIds !== undefined) return { ...empty, omitted: 'site_restricted' };

  const orgIds: readonly string[] = input.orgId !== undefined ? [input.orgId] : (auth.accessibleOrgIds ?? []);
  if (orgIds.length === 0) return empty;

  const w: Window = { orgIds, from, through };
  // Sequential, not Promise.all: both share the request's one connection.
  const drafts = foldDraftOutcomeRows(await executeRows(draftOutcomeQuery(auth, w)));
  const approvals = foldApprovalRows(await executeRows(approvalQuery(auth, w)));

  return {
    ...empty,
    draftOutcomes: drafts.rows,
    draftOutcomesTruncated: drafts.truncated,
    approvals: approvals.rows,
    approvalsTruncated: approvals.truncated,
  };
}
