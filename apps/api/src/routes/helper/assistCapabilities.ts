import { ASSIST_FIRST_TABS, type AssistFirstTab } from '@breeze/shared';

import { checkBudgetDetailed } from '../../services/aiCostTracker';
import { chooseSessionModel } from '../../services/aiModels/sessionModel';
import type { HelperSettings } from '../../services/helperSettings';
import { LlmNotConfiguredError } from '../../services/llm/llmAvailability';
import { LlmUnavailableError } from '../../services/llm/llmConfigResolver';

/**
 * What Breeze Assist may offer on this device (#13240 W02, spec §3.1), for
 * `GET /helper/config`. Assist hides what is off and keeps a paused
 * assistant's tab with a plain line. No reason text reaches the device.
 */
export interface AssistCapabilitiesWire {
  /**
   * `off`: the policy switched the assistant off, or AI is not set up or is
   * switched off for the partner or org. `paused`: the org's AI allowance is
   * used up for now.
   */
  assistant: { state: 'on' | 'off' | 'paused' };
  /** Requests arrive in #13240 W05; until then always `off`. */
  requests: { state: 'on' | 'off' };
  firstTab: AssistFirstTab;
}

/** Denials no wait clears: the assistant is off, not paused. */
const OFF_REASONS = new Set(['ai_disabled', 'plan_gate']);

export function assistFirstTab(settings: Pick<HelperSettings, 'firstTab'> | undefined): AssistFirstTab {
  const tab = settings?.firstTab;
  return (ASSIST_FIRST_TABS as readonly unknown[]).includes(tab) ? (tab as AssistFirstTab) : 'home';
}

/**
 * The assistant's state for the device's org. Uses the helper surface's model
 * choice and the same budget check every helper turn runs
 * (`runHelperPreFlight`). A failure of the check itself throws: the caller
 * reports it and keeps the assistant `on`, so a blip never hides the tab.
 */
export async function resolveAssistantState(input: {
  settings: Pick<HelperSettings, 'assistantEnabled'> | undefined;
  partnerId: string | null | undefined;
  orgId: string;
  /**
   * Runs the model choice under the device's own short DB context. The
   * budget check runs outside it: it opens its own system reads and may call
   * the billing service, which must never hold a transaction open.
   */
  inDeviceContext: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<AssistCapabilitiesWire['assistant']['state']> {
  if (input.settings?.assistantEnabled === false) return 'off';
  if (!input.partnerId) return 'off';
  const partnerId = input.partnerId;

  let billingSource;
  try {
    ({ billingSource } = await input.inDeviceContext(() =>
      chooseSessionModel({ partnerId, orgId: input.orgId, userId: null, surface: 'helper' }),
    ));
  } catch (err) {
    if (err instanceof LlmNotConfiguredError) return 'off';
    const reason = err instanceof LlmUnavailableError ? (err as { reason?: string | null }).reason : null;
    // A cutover in progress is transient (thrown: the tab stays); a lost
    // provider connection is the MSP's to fix and keeps the tab with the
    // unavailable line; any other resolver refusal means the helper surface
    // has no usable model for this partner.
    if (!reason || reason === 'registry_unavailable') throw err;
    return reason === 'connection_unavailable' ? 'paused' : 'off';
  }

  const denial = await checkBudgetDetailed(input.orgId, billingSource);
  if (!denial) return 'on';
  return OFF_REASONS.has(denial.reason) ? 'off' : 'paused';
}
