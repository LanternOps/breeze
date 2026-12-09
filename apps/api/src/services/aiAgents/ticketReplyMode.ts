/**
 * AI-run helpdesk loop W07 (#4176, W00 C7) — the EFFECTIVE customer-reply mode
 * for an org.
 *
 * `review` only when all of these hold: the org's own helpdesk agent row sets
 * `triggers.ticketReplyMode = 'review'` (the partner baseline is never read,
 * `mergeAgentPolicies`), the agent is enabled and not `off`, its circuit is
 * closed, and the AI kill switch is off. Everything else, including any read
 * error, is `draft` (spec §6): a tripped safety control must turn the AI send
 * back into an ordinary technician draft, never into a throw that a caller
 * could mistake for "carry on".
 *
 * Joins a held system context, or opens one, the shape `graduationService`
 * and `agentCircuit` use: the partner baseline row is visible only to a
 * system or partner-axis reader.
 */
import { getCurrentDbAccessContext, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { readAiKillState } from '../aiKillState';
import { captureException } from '../sentry';
import { isCircuitOpen } from './agentCircuit';
import { resolveEffectiveAgentSystem } from './effectivePolicy';

export type TicketReplyMode = 'draft' | 'review';
export type TicketReplyModeReason = 'ok' | 'mode_draft' | 'agent_off' | 'circuit_open' | 'kill_switch' | 'no_agent' | 'error';

export interface ResolvedTicketReplyMode {
  mode: TicketReplyMode;
  /** The helpdesk agent's id (the partner baseline row), or null when none resolves. */
  agentId: string | null;
  reason: TicketReplyModeReason;
}

/**
 * Joins a held system context inside a savepoint, so the catch below cannot
 * leave the caller's transaction aborted (the release gate calls this inside
 * its publishing transaction); otherwise opens a system context of its own.
 */
async function inSystemDbContext<T>(fn: () => Promise<T>): Promise<T> {
  if (getCurrentDbAccessContext()?.scope === 'system') return withDbTransaction(fn);
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, 'ticketReply.mode'));
}

export async function resolveTicketReplyMode(orgId: string): Promise<ResolvedTicketReplyMode> {
  let agentId: string | null = null;
  try {
    return await inSystemDbContext(async () => {
      const agent = await resolveEffectiveAgentSystem(orgId, 'helpdesk');
      if (!agent) return { mode: 'draft' as const, agentId: null, reason: 'no_agent' as const };
      agentId = agent.agentId;
      const draft = (reason: TicketReplyModeReason): ResolvedTicketReplyMode => ({ mode: 'draft', agentId: agent.agentId, reason });

      if (!agent.effective.enabled || agent.effective.mode === 'off') return draft('agent_off');
      if (agent.effective.triggers.ticketReplyMode !== 'review') return draft('mode_draft');
      if ((await readAiKillState()).killed) return draft('kill_switch');
      if (await isCircuitOpen(orgId, agent.agentId)) return draft('circuit_open');
      return { mode: 'review' as const, agentId: agent.agentId, reason: 'ok' as const };
    });
  } catch (err) {
    // Fail closed (draft), but loudly: a persistent fault here silently turns
    // every review-mode org back into draft mode.
    console.error('[ticketReplyMode] resolution failed; falling back to draft', { orgId, err });
    captureException(err instanceof Error ? err : new Error(String(err)));
    return { mode: 'draft', agentId, reason: 'error' };
  }
}
