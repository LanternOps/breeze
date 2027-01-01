import { describeGroupSaveImpact } from './deviceGroupRuleText';
import { describeWindowDeploymentImpact, type DeploymentWindowFacts } from './actionIntents/deploymentWindowImpact';
import { describeSoftwareRemovalImpact, describeTitleInOrgImpact, isTitleInOrgAction } from './actionIntents/softwareRemovalImpact';

/**
 * Text the assistant's chat approval card shows after the headline, for a
 * call whose headline leaves its detail to the approval's impact text: a
 * device group create or update, whose rule is shown in full there, an
 * assistant software removal (#14795), stopping removals or turning keep
 * removing off for one title (#14640), or a software deployment into the
 * maintenance window of each device (#15461). Null for every other call.
 */
export function buildApprovalCardDetail(
  toolName: string,
  action: string | undefined,
  input: Record<string, unknown>,
  ctx: { orgName?: string | null; deploymentWindows?: DeploymentWindowFacts | null } = {},
): string | null {
  if (toolName === 'manage_groups' && (action === 'create' || action === 'update')) {
    return describeGroupSaveImpact(action, input);
  }
  // #14795: an assistant removal's headline names only the tool; the line says how many devices and what Keep
  // removing does, and stays on the card when the device names (`deviceList`) cannot be loaded.
  if (toolName === 'manage_software_inventory' && action === 'remove') return describeSoftwareRemovalImpact(input);
  if (toolName === 'manage_software_inventory' && isTitleInOrgAction(action)) return describeTitleInOrgImpact(action, input, ctx.orgName);
  if (toolName === 'manage_software_deployments') return describeWindowDeploymentImpact(input, ctx.deploymentWindows);
  return null;
}
