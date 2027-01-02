import { entriesToSelection } from '@breeze/shared';
import { RECIPES } from '../aiOperator/recipes';
import { isFlowToolName } from '../flows/toolNames';
import { buildAgentToolCatalog } from './agentToolCatalog';

/**
 * Tools an operator recipe asks an agent to allow (the Recipe Library's "allow
 * tools" action). The Google and Microsoft 365 ones run through the recipe, not
 * through an agent run, so the agent tool catalog does not list them.
 */
const RECIPE_AGENT_TOOLS: ReadonlySet<string> = new Set(
  Object.values(RECIPES).flatMap((recipe) =>
    recipe.requires.filter((c) => c.kind === 'agent_tool').flatMap((c) => c.toolNames ?? [])),
);

/**
 * The entries that would grant nothing (#13197): no tool or operation an agent
 * can reach has that name, or it only reads, which needs no grant.
 *
 * A bare entry of a tool with several operations is a grant. A `flow__` name is
 * accepted before its flow exists; the save answers with a warning instead.
 */
export function entriesGrantingNothing(entries: readonly string[]): string[] {
  const checked = entries.filter((e) => !isFlowToolName(e) && !RECIPE_AGENT_TOOLS.has(e));
  return entriesToSelection(checked, buildAgentToolCatalog()).unrecognised
    .filter((u) => u.reason !== 'bare_multi_op')
    .map((u) => u.entry);
}
