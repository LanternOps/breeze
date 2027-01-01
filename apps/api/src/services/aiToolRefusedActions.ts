/**
 * Actions that no caller can use through a tool. `checkGuardrails` refuses them
 * before anybody is asked for an approval, and the handler has the same rule.
 */
const REFUSED_TOOL_ACTIONS: Readonly<Record<string, string>> = {
  // Only the page starts a run.
  'manage_automations:run':
    'This tool cannot start an automation, and nothing was started. A person can start it with "Run now" on the Jobs page.',
};

/** Why the action is refused, or null. */
export function refusedToolAction(toolName: string, action: string | undefined): string | null {
  return action === undefined ? null : REFUSED_TOOL_ACTIONS[`${toolName}:${action}`] ?? null;
}
