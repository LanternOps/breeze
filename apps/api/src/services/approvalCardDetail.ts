import type { RemediatePreview } from '@breeze/shared';
import { describeRemediationImpact } from './actionIntents/remediationImpact';
import { describeGroupSaveImpact } from './deviceGroupRuleText';
import {
  describeDenyImpact, describeSoftwareRemovalImpact, describeTitleInOrgImpact, isTitleInOrgAction, type DenialForApproval,
} from './actionIntents/softwareRemovalImpact';

/**
 * Text the assistant's chat approval card shows after the headline, for a
 * call whose headline leaves its detail to the approval's impact text: a
 * device group create or update, whose rule is shown in full there, an
 * assistant software removal (#14795), stopping removals or turning keep
 * removing off for one title (#14640), a Deny (#15430), or a vulnerability
 * remediation (#14577). Null for every other call.
 */
export function buildApprovalCardDetail(
  toolName: string,
  action: string | undefined,
  input: Record<string, unknown>,
  ctx: { orgName?: string | null; denial?: DenialForApproval; remediation?: RemediatePreview | null } = {},
): string | null {
  if (toolName === 'manage_groups' && (action === 'create' || action === 'update')) {
    return describeGroupSaveImpact(action, input);
  }
  // #14577: how many devices get an install, and what is skipped.
  if (toolName === 'remediate_vulnerability') return describeRemediationImpact(ctx.remediation);
  // #14795: an assistant removal's headline names only the tool; the line says how many devices and what Keep
  // removing does, and stays on the card when the device names (`deviceList`) cannot be loaded.
  if (toolName === 'manage_software_inventory' && action === 'remove') return describeSoftwareRemovalImpact(input, ctx.denial);
  if (toolName === 'manage_software_inventory' && action === 'deny') return describeDenyImpact(input, ctx.orgName, ctx.denial);
  if (toolName === 'manage_software_inventory' && isTitleInOrgAction(action)) return describeTitleInOrgImpact(action, input, ctx.orgName);
  return null;
}
