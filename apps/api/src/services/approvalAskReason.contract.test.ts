/**
 * #11990 W01: the ask-reason table names tools and actions by hand, so it can
 * drift from the tier tables without a type error. A dead name is a card that
 * silently lost its reason; a read under a "changes ..." code is a false claim.
 *
 * NOTE: no vi.mock. Like aiGuardrails.readonly.contract.test.ts, this suite
 * needs the REAL registry and tier tables.
 */
import { describe, expect, it } from 'vitest';
import { ACTION_CLASSES } from './approvalAskReason';
import { TOOL_TIERS } from './aiAgentSdkTools';
import { checkGuardrails, resolveActionForTool, TIER1_ACTIONS, TIER2_ACTIONS, TIER2_READONLY_TOOLS, TIER3_ACTIONS, TOOL_ACTION_INPUT_KEYS } from './aiGuardrails';
import { toolActionEnum } from './aiToolActions';
import { getToolTier } from './aiTools';

const perAction = Object.entries(ACTION_CLASSES).flatMap(([tool, entry]) =>
  typeof entry === 'string' ? [] : Object.keys(entry).map((action) => ({ tool, action })));
const wholeTools = Object.entries(ACTION_CLASSES).filter(([, entry]) => typeof entry === 'string').map(([tool]) => tool);

describe('approval ask reasons name real tools and actions', () => {
  it('every tool is registered', () => {
    const unknown = Object.keys(ACTION_CLASSES).filter((tool) =>
      getToolTier(tool) === undefined && (TOOL_TIERS as Record<string, number>)[tool] === undefined);
    expect(unknown).toEqual([]);
  });

  it('every listed action exists and asks (Tier 2 or 3, not a read)', () => {
    const wrong = perAction.filter(({ tool, action }) => {
      const input = { [TOOL_ACTION_INPUT_KEYS[tool] ?? 'action']: action };
      expect(resolveActionForTool(tool, input)).toBe(action);
      const known = (toolActionEnum(tool) ?? []).includes(action)
        || [TIER1_ACTIONS, TIER2_ACTIONS, TIER3_ACTIONS].some((table) => table[tool]?.includes(action));
      const check = checkGuardrails(tool, input);
      return !known || check.readOnly === true || (check.tier !== 2 && check.tier !== 3);
    });
    expect(wrong).toEqual([]);
  });

  it('a tool listed as a whole is never a read-only tool', () => {
    expect(wholeTools.filter((tool) => TIER2_READONLY_TOOLS.has(tool))).toEqual([]);
  });
});
