/**
 * Which `ai_tool_executions` rows are actions that need approval, as SQL, so a
 * list of them is filtered before its LIMIT.
 *
 * The answer per tool and action comes from `checkGuardrails` itself (Tier 3),
 * never from a second list. A row counts when:
 *  - it went to approval: a durable intent, a recorded decision, or a status
 *    that only the approval flow writes; or
 *  - it is a ledger row of a released call (MCP, AI Operator), which records
 *    the tier the call ran at; or
 *  - the guardrail table rates its tool and action at Tier 3.
 *
 * Calls whose tier depends on more than the action (`isInputAwareTier3`) are
 * covered by the first rule once they went to approval. One that was refused
 * before anybody was asked is among the denials, not here. The event log reads
 * that a chat may run without asking are covered the same way, so a read that
 * nobody was asked about is not listed as an approval.
 */
import { inArray, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import { aiToolExecutions } from '../db/schema';
import { extensionContributionRegistry } from '../extensions/contributionRegistry';
import {
  checkGuardrails,
  TIER1_ACTIONS,
  TIER2_ACTIONS,
  TIER3_ACTIONS,
  TOOL_ACTION_INPUT_KEYS,
} from './aiGuardrails';
import { aiTools, getToolTier } from './aiTools';
import { googleToolTiers } from './aiToolsGoogle';
import { m365ToolTiers } from './aiToolsM365';

/** Tier 3 reads that a chat may run without approval (`checkGuardrails` with a chat context). */
const CHAT_MAY_RUN_UNASKED: ReadonlySet<string> = new Set([
  'execute_command:event_logs_query',
  'browse_device_event_log:query',
  'browse_device_event_log:get_event',
]);

export interface Tier3Calls {
  /** Tools whose own tier is 3: every action counts, except those in `exceptPairs`. */
  tools: string[];
  /** `tool:action` pairs of `tools` that need no approval. */
  exceptPairs: string[];
  /** `tool:action` pairs at Tier 3 on tools whose own tier is lower. */
  pairs: string[];
}

export function listTier3Calls(): Tier3Calls {
  const names = new Set([
    ...aiTools.keys(),
    ...Object.keys(m365ToolTiers),
    ...Object.keys(googleToolTiers),
    ...extensionContributionRegistry.listAiTools().map((tool) => tool.definition.name),
  ]);
  const result: Tier3Calls = { tools: [], exceptPairs: [], pairs: [] };
  for (const tool of [...names].sort()) {
    // The tool's own tier, not a probe with an empty input: for an input-aware
    // tool an empty input is not the plain call.
    const wholeTool = getToolTier(tool) === 3 && checkGuardrails(tool, {}).tier === 3;
    if (wholeTool) result.tools.push(tool);
    const key = TOOL_ACTION_INPUT_KEYS[tool] ?? 'action';
    const actions = new Set([
      ...(TIER1_ACTIONS[tool] ?? []),
      ...(TIER2_ACTIONS[tool] ?? []),
      ...(TIER3_ACTIONS[tool] ?? []),
      ...[...CHAT_MAY_RUN_UNASKED].filter((pair) => pair.startsWith(`${tool}:`)).map((pair) => pair.slice(tool.length + 1)),
    ]);
    for (const action of actions) {
      const pair = `${tool}:${action}`;
      const needsApproval = checkGuardrails(tool, { [key]: action }).tier === 3 && !CHAT_MAY_RUN_UNASKED.has(pair);
      if (wholeTool && !needsApproval) result.exceptPairs.push(pair);
      if (!wholeTool && needsApproval) result.pairs.push(pair);
    }
  }
  return result;
}

/** A bound `text[]`, whatever its length. */
const textArray = (values: string[]): SQL => sql`ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;

export function needsApprovalCondition(): SQL {
  const { tools, exceptPairs, pairs } = listTier3Calls();
  const input = aiToolExecutions.toolInput;
  const tool = aiToolExecutions.toolName;
  const byKey = Object.entries(TOOL_ACTION_INPUT_KEYS).map(([name, key]) => sql`WHEN ${name}::text THEN ${input}->>${key}::text`);
  const action = sql`CASE ${tool} ${sql.join(byKey, sql` `)} ELSE ${input}->>'action' END`;
  const pair = sql`(${tool} || ':' || COALESCE(${action}, ''))`;
  const released = sql`${input}->>'source' IN ('mcp', 'ai_operator') AND ${input}->>'toolName' = ${tool} AND jsonb_typeof(${input}->'target') IS NOT NULL`;
  return or(
    isNotNull(aiToolExecutions.intentId),
    isNotNull(aiToolExecutions.approvedAt),
    inArray(aiToolExecutions.status, ['pending', 'approved', 'rejected']),
    sql`CASE WHEN ${released} THEN ${input}->>'tier' = '3'
      ELSE (${tool} = ANY(${textArray(tools)}) AND NOT ${pair} = ANY(${textArray(exceptPairs)}))
        OR ${pair} = ANY(${textArray(pairs)}) END`,
  )!;
}
