/**
 * #12951 — when a write to an agent row switches it off. Pure, with no
 * imports, so `agentService.ts` (whose unit suite mocks the query builder) and
 * `runStop.ts` share one rule.
 */

export interface SwitchableAgent {
  enabled: boolean;
  mode: string;
  disabledAt: Date | null;
}

/** Live = not archived, enabled, and not in mode `off`: the run loop's start gate (`isStoppedBeforeStart`) refuses the other three. */
export function isAgentLive(agent: SwitchableAgent): boolean {
  return !agent.disabledAt && agent.enabled && agent.mode !== 'off';
}

/**
 * True when a write takes an agent row from live to not live: `enabled` set
 * false, `mode` set to `off`, or the row archived (`DELETE /ai/agents/:id`).
 */
export function agentWasSwitchedOff(before: SwitchableAgent, after: SwitchableAgent): boolean {
  return isAgentLive(before) && !isAgentLive(after);
}
