import { isNull, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { configPolicyAutomations, monitorConversions } from '../db/schema';

/**
 * A `config_policy_automations` row still in effect: live, or retired with a
 * live monitor conversion that carries its workflow (policyWorkflowApplies
 * keys on them, and runs the same actions on the devices the policy wins).
 * A row retired with no such conversion runs nowhere.
 *
 * Shared by the device resolver (resolveAutomationAssignmentForDevice) and the
 * code-in-effect check (configPolicyCodeAuthoring.ts), so the check counts
 * exactly the rows the runtime can run.
 */
export function automationRowInEffect(): SQL {
  return or(isNull(configPolicyAutomations.retiredAt), sql`EXISTS (SELECT 1 FROM ${monitorConversions}
    WHERE ${monitorConversions.sourceTable} = 'config_policy_automations'
      AND ${monitorConversions.sourceId} = ${configPolicyAutomations.id}
      AND ${monitorConversions.revertedAt} IS NULL
      AND ${monitorConversions.sourceState}->>'workflowId' IS NOT NULL)`)!;
}

/**
 * An automation feature link (`linkId`, a column naming its id) the device
 * resolver can pick: one with no automation rows at all (saved with an empty
 * list, it wins with nothing to run), or with at least one row in effect
 * ({@link automationRowInEffect}). A link whose rows are all retired with no
 * live conversion is passed over, and the next policy in line wins.
 *
 * Shared by the resolver (resolveAutomationAssignmentForDevice) and the
 * handoff check (configPolicyCodeAuthoring.ts), so the check hands a type to
 * a parent's link exactly when the resolver would.
 */
export function automationLinkIsCandidate(linkId: AnyColumn | SQL): SQL {
  const linkRows = sql`${configPolicyAutomations.featureLinkId} = ${linkId}`;
  return sql`(NOT EXISTS (SELECT 1 FROM ${configPolicyAutomations} WHERE ${linkRows})
    OR EXISTS (SELECT 1 FROM ${configPolicyAutomations} WHERE ${linkRows} AND ${automationRowInEffect()}))`;
}
