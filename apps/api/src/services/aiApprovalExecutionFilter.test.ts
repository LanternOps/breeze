import { describe, expect, it } from 'vitest';
import { listTier3Calls } from './aiApprovalExecutionFilter';
import { checkGuardrails, isInputAwareTier3, TIER1_ACTIONS, TIER2_ACTIONS, TIER3_ACTIONS, TOOL_ACTION_INPUT_KEYS } from './aiGuardrails';
import { aiTools } from './aiTools';

const CHAT_READS = ['execute_command:event_logs_query', 'browse_device_event_log:query', 'browse_device_event_log:get_event'];

describe('listTier3Calls', () => {
  const calls = listTier3Calls();
  const matches = (tool: string, action?: string) => {
    const pair = `${tool}:${action ?? ''}`;
    return (calls.tools.includes(tool) && !calls.exceptPairs.includes(pair)) || calls.pairs.includes(pair);
  };

  it('agrees with checkGuardrails for every action of every tier table, both ways', () => {
    const wrong: string[] = [];
    for (const table of [TIER1_ACTIONS, TIER2_ACTIONS, TIER3_ACTIONS]) {
      for (const [tool, actions] of Object.entries(table)) {
        for (const action of actions) {
          const pair = `${tool}:${action}`;
          const tier = checkGuardrails(tool, { [TOOL_ACTION_INPUT_KEYS[tool] ?? 'action']: action }).tier;
          if (matches(tool, action) !== (tier === 3 && !CHAT_READS.includes(pair))) wrong.push(pair);
        }
      }
    }
    expect(wrong).toEqual([]);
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
