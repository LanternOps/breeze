import { describeGroupSaveImpact } from './deviceGroupRuleText';
import {
  describeApproveImpact, describeDenyImpact, describeSoftwareRemovalImpact, describeTitleInOrgImpact, isTitleInOrgAction, type DenialForApproval,
} from './actionIntents/softwareRemovalImpact';

/**
 * Text the assistant's chat approval card shows after the headline, for a
 * call whose headline leaves its detail to the approval's impact text: a
 * device group create or update, whose rule is shown in full there, an
 * assistant software removal (#14795), or stopping removals or turning keep
 * removing off for one title (#14640), or a Deny (#15430). Null for every other
 * call.
 */
export function buildApprovalCardDetail(
  toolName: string,
  action: string | undefined,
  input: Record<string, unknown>,
  ctx: { orgName?: string | null; denial?: DenialForApproval } = {},
): string | null {
  if (toolName === 'manage_groups' && (action === 'create' || action === 'update')) {
    return describeGroupSaveImpact(action, input);
  }
  // #14795: an assistant removal's headline names only the tool; the line says how many devices and what Keep
  // removing does, and stays on the card when the device names (`deviceList`) cannot be loaded.
  if (toolName === 'manage_software_inventory' && action === 'remove') return describeSoftwareRemovalImpact(input, ctx.denial);
  if (toolName === 'manage_software_inventory' && action === 'deny') return describeDenyImpact(input, ctx.orgName, ctx.denial);
  if (toolName === 'manage_software_inventory' && action === 'approve') return describeApproveImpact(input, ctx.orgName);
  if (toolName === 'manage_software_inventory' && isTitleInOrgAction(action)) return describeTitleInOrgImpact(action, input, ctx.orgName);
  return null;
}
