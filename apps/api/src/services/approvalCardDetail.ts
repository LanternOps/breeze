import { describeGroupSaveImpact } from './deviceGroupRuleText';

/**
 * Text the assistant's chat approval card shows after the headline, for a
 * call whose headline leaves its detail to the approval's impact text: a
 * device group create or update, whose rule is shown in full there. Null for
 * every other call.
 */
export function buildApprovalCardDetail(toolName: string, action: string | undefined, input: Record<string, unknown>): string | null {
  if (toolName === 'manage_groups' && (action === 'create' || action === 'update')) {
    return describeGroupSaveImpact(action, input);
  }
  return null;
}
