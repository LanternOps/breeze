import { describe, expect, it } from 'vitest';
import { listTier3Calls } from './aiApprovalExecutionFilter';
import { checkGuardrails, isInputAwareTier3, TIER3_ACTIONS, TOOL_ACTION_INPUT_KEYS } from './aiGuardrails';
import { aiTools } from './aiTools';

const CHAT_READS = ['execute_command:event_logs_query', 'browse_device_event_log:query', 'browse_device_event_log:get_event'];

describe('listTier3Calls', () => {
  const calls = listTier3Calls();
  const matches = (tool: string, action?: string) => {
    const pair = `${tool}:${action ?? ''}`;
    return (calls.tools.includes(tool) && !calls.exceptPairs.includes(pair)) || calls.pairs.includes(pair);
  };

  it('agrees with checkGuardrails for every action of the Tier 3 table', () => {
    const missing: string[] = [];
    for (const [tool, actions] of Object.entries(TIER3_ACTIONS)) {
      for (const action of actions) {
        const tier = checkGuardrails(tool, { [TOOL_ACTION_INPUT_KEYS[tool] ?? 'action']: action }).tier;
        if (tier === 3 && !matches(tool, action) && !CHAT_READS.includes(`${tool}:${action}`)) missing.push(`${tool}:${action}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('agrees with checkGuardrails for every registered tool called without an action', () => {
    const wrong = [...aiTools.keys()].filter(
      (tool) => (checkGuardrails(tool, {}).tier === 3) !== matches(tool) && !isInputAwareTier3(tool, undefined, {}),
    );
    expect(wrong).toEqual([]);
  });

  it('leaves out the read actions of a Tier 3 tool and the reads a chat runs unasked', () => {
    expect(matches('manage_services', 'restart')).toBe(true);
    expect(matches('manage_services', 'list')).toBe(false);
    for (const pair of CHAT_READS) expect(matches(...(pair.split(':') as [string, string]))).toBe(false);
  });
});
